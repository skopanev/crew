import fs from 'node:fs';
import {spawn} from 'node:child_process';
import {constants} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';

function send(pid, signal) {
  try { process.kill(-pid, signal); return true; }
  catch (error) {
    if (signal === 0 && error.code === 'EPERM') return true;
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

// The command starts a new session. Give all its processes ten seconds to stop.
async function stopGroup(pid) {
  if (!send(pid, 'SIGTERM')) return true;
  const deadline = performance.now() + 10000;
  while (performance.now() < deadline) {
    if (!send(pid, 0)) return true;
    await delay(50);
  }
  send(pid, 'SIGKILL');
  return false;
}

export async function execute(argv, log, seconds, {structured = false, sample = false, signal} = {}) {
  signal?.throwIfAborted();
  const fd = fs.openSync(log, 'wx');
  let errorFd, timer, abort;
  try {
    if (structured) errorFd = fs.openSync(log + '.stderr', 'wx+', 0o600);
    const child = spawn(argv[0], argv.slice(1), {detached: true, stdio: ['inherit', fd, errorFd ?? fd],
      env: structured ? {...process.env, GIT_LITERAL_PATHSPECS: '1'} : process.env});
    const pid = child.pid;
    const exited = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, name) => resolve(code ?? -constants.signals[name]));
    });
    let stopping, timedOut = false;
    abort = () => { stopping ??= stopGroup(pid); };
    signal?.addEventListener('abort', abort, {once: true});
    const deadline = performance.now() + seconds * 1000;
    const schedule = () => {
      const remaining = deadline - performance.now();
      if (remaining > 0) timer = setTimeout(schedule, Math.min(remaining, 2147483647));
      else { timedOut = true; abort(); }
    };
    schedule();
    const status = await exited;
    clearTimeout(timer);
    if (sample) abort();
    const stopped = stopping ? await stopping : null;
    if (signal?.aborted) {
      signal.reason.confirmed = stopped;
      throw signal.reason;
    }
    const code = timedOut ? 124 : sample && !stopped ? 125 : status;
    let stdoutMatches = true;
    if (structured) {
      if ('stdout' in structured) stdoutMatches = fs.readFileSync(log).equals(Buffer.from(structured.stdout));
      fs.appendFileSync(log, fs.readFileSync(log + '.stderr'));
    }
    return {exit_code: code, timed_out: timedOut, termination_confirmed: stopped && ![125, -9].includes(status),
      stdout_matches: stdoutMatches};
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
    fs.closeSync(fd);
    if (errorFd != null) {
      fs.closeSync(errorFd);
      fs.rmSync(log + '.stderr', {force: true});
    }
  }
}
