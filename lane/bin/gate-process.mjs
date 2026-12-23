import {queueIntervals} from './queue-intervals.mjs';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {spawn} from 'node:child_process';
import {constants} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {candidateCommand} from './candidate-command.mjs';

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

function resourceMarker(file, start, now, prior) {
  if (!prior && !fs.existsSync(file)) return null;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 4096) throw new Error('Invalid resource marker file');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const {acquired_at_ms: grant, started_at_ms: tests, receipt_sha256: hash} = data;
  if (data.reused === true && typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash) &&
      grant === undefined && tests === undefined && (!prior || prior.receipt_sha256 === hash))
    return {reused: true, receipt_sha256: hash};
  if (data.reused !== undefined || hash !== undefined || !Number.isSafeInteger(grant) || grant < start ||
      grant > now || prior && prior.acquired_at_ms !== grant ||
      prior?.started_at_ms !== undefined && prior.started_at_ms !== tests ||
      tests !== undefined && (!Number.isSafeInteger(tests) || tests < grant || tests > now))
    throw new Error('Invalid or changed resource timestamps');
  return {acquired_at_ms: grant, wait_ms: grant - start, ...(tests === undefined ? {execution_ms: now - grant} :
    {started_at_ms: tests, prepare_ms: tests - grant, execution_ms: now - tests})};
}

function oomKills() {
  try {
    if (process.env.LANE_RUNTIME === 'host') return NaN;
    if (fs.readFileSync('/proc/self/cgroup', 'utf8').trim() !== '0::/') return NaN;
    const counters = fs.readFileSync('/sys/fs/cgroup/memory.events', 'utf8');
    return Number(/^oom_kill (\d+)$/m.exec(counters)?.[1]);
  } catch { return NaN; }
}

export async function execute(argv, log, seconds, {structured = false, sample = false, signal, resourceFile, build, compiler} = {}) {
  signal?.throwIfAborted();
  argv = candidateCommand(argv);
  const cap = Number(process.env.GATE_DEADLINE_MS || Infinity), start = Date.now();
  if (!(cap > start)) throw Object.assign(new Error('Gate budget exhausted'), {code: 124, deadlineExceeded: true});
  const env = {...process.env};
  const separate = resourceFile && env.LANDER_GATE_METADATA && env.GATE_RESOURCE_WAIT_MS;
  const wait = separate ? Number(env.GATE_RESOURCE_WAIT_MS) : Infinity;
  const grace = separate ? Number(env.GATE_MARKER_GRACE_MS) : 0;
  delete env.GATE_RESOURCE_WAIT_MS;
  delete env.GATE_MARKER_GRACE_MS;
  if (separate) {
    if (!Number.isSafeInteger(wait) || wait <= 0 || !Number.isSafeInteger(grace) || grace < 0 || !Number.isFinite(cap))
      throw new Error('Invalid resource wait budget');
    env.gate_timeout_seconds = String(Math.ceil((cap - start) / 1000));
  }
  delete env.CREW_GATE_TIMELINE_FILE;
  const timeline = env.LANDER_GATE_METADATA && env.CREW_GATE_TIMING === '1' && !sample
    ? log + '.' + randomUUID() + '.timeline.json' : null;
  delete env.CREW_GATE_TIMING;
  if (timeline) env.CREW_GATE_TIMELINE_FILE = timeline;
  const host = env.LANE_RUNTIME === 'host';
  delete env.CREW_HOST_BUILD_ID;
  if (build) env.CREW_HOST_BUILD_ID = build.id;
  delete env.GATE_ADMISSION_INDEX;
  delete env.GATE_ADMISSION_KIND;
  delete env.GATE_ADMISSION_DEADLINE_MS;
  delete env.CREW_GATE_RESOURCE_FILE;
  delete env.CREW_COMPILER_FAILURE_FILE;
  if (compiler) Object.assign(env, compiler);
  if (resourceFile) env.CREW_GATE_RESOURCE_FILE = resourceFile;
  if (structured) env.GIT_LITERAL_PATHSPECS = '1';
  const fd = fs.openSync(log, 'wx');
  let errorFd, timer, abort;
  try {
    if (structured) errorFd = fs.openSync(log + '.stderr', 'wx+', 0o600);
    // Export only to this command. GATE_DEADLINE_MS also selects the controlled gate protocol.
    if (env.LANDER_GATE_METADATA) {
      const end = Math.min(cap, Date.now() + seconds * 1000 + (timeline && separate ? wait : 0));
      env.GATE_COMMAND_DEADLINE_MS = seconds > 0 && Number.isFinite(end) ? String(Math.floor(end)) : '';
    }
    const before = oomKills();
    signal?.throwIfAborted();
    if (build && Date.now() >= build.deadline) throw Object.assign(new Error('Host grant expired before spawn'), {code: 125});
    const child = spawn(argv[0], argv.slice(1), {detached: !host, stdio: ['inherit', fd, errorFd ?? fd],
      env});
    const pid = child.pid;
    if (build && pid) build.wrapper = pid;
    let childExited = false, refuse;
    const exited = new Promise((resolve, reject) => {
      refuse = reject;
      child.once('error', reject);
      child.once('exit', (code, name) => {
        childExited = true;
        if (build) build.exit = code ?? -constants.signals[name];
        resolve(code ?? -constants.signals[name]);
      });
    });
    let stopping, timedOut = false;
    const stopHost = async () => {
      if (!childExited) child.kill('SIGTERM');
      const deadline = performance.now() + 10000;
      while (!childExited && performance.now() < deadline) await delay(50);
      if (build && !childExited) {
        // Keep the reservation. Recovery checks the wrapper, process group and supervisor receipt.
        child.unref();
        refuse(Object.assign(new Error('Host build stop unconfirmed'), {code: 125}));
      }
      return childExited;
    };
    abort = () => { stopping ??= host ? stopHost() : stopGroup(pid); };
    signal?.addEventListener('abort', abort, {once: true});
    if (signal?.aborted) abort();
    const deadline = performance.now() + seconds * 1000;
    let resource, invalid = false, deadlineExceeded = false;
    const remainingTime = () => {
      const now = Date.now();
      if (!resourceFile) {
        const left = deadline - performance.now();
        return {remaining: Math.min(cap - now, left), byCap: cap - now <= 0 && cap - now <= left};
      }
      const waitEnd = start + wait + grace;
      if (!resource && now > waitEnd) return {remaining: 0, byCap: cap <= waitEnd};
      try { resource = resourceMarker(resourceFile, start, now, resource); }
      catch (error) { invalid = true; console.error('Resource marker refused:', error.message); }
      // A phased runner can publish its allocation time after some work. Only the marker gets the grace period.
      // Allow one second of rounding inside that period for runners that report whole seconds.
      if (resource?.wait_ms > wait + Math.min(grace, 1000)) return {remaining: 0, byCap: false};
      const end = resource?.acquired_at_ms === undefined ? waitEnd : resource.acquired_at_ms + seconds * 1000;
      return {remaining: Math.min(cap, end) - now, byCap: cap <= now && cap <= end};
    };
    const schedule = () => {
      const {remaining, byCap} = remainingTime();
      if (invalid) abort();
      else if (remaining > 0) timer = setTimeout(schedule, Math.min(remaining, resourceFile ? 500 : 2147483647));
      else { timedOut = true; deadlineExceeded = byCap; abort(); }
    };
    schedule();
    const status = await exited;
    const killed = status === -9 && oomKills() > before;
    clearTimeout(timer);
    if (Number.isFinite(cap) && !invalid && ![125, 126, 127, 130, 137, 143].includes(status) && remainingTime().remaining <= 0) timedOut = true;
    if (Number.isFinite(cap) && (host ? !childExited : send(pid, 0))) invalid = true;
    // Keep the child status as evidence. A missing resource still fails the gate with 125.
    const early = resourceFile && !invalid && !resource && !timedOut && !sample && Number.isFinite(cap) &&
      (status > 1 && status < 124 && String(status) === env.GATE_PREPUSH_EXIT || compiler && [1, 2].includes(status)) &&
      !fs.lstatSync(resourceFile, {throwIfNoEntry: false});
    if (resourceFile && (!resource || resource.reused && status !== 0)) invalid = true;
    if (sample || invalid || timedOut) abort();
    const stopped = stopping ? await stopping : null;
    if (signal?.aborted) {
      signal.reason.confirmed = resourceFile ? false : stopped;
      throw signal.reason;
    }
    const code = timedOut ? 124 : invalid || sample && !stopped ? 125 : status;
    let stdoutMatches = true;
    if (structured) {
      if ('stdout' in structured) stdoutMatches = fs.readFileSync(log).equals(Buffer.from(structured.stdout));
      fs.appendFileSync(log, fs.readFileSync(log + '.stderr'));
    }
    let spans;
    if (timeline && !resource?.reused && (code === 0 || code === 1)) {
      try {
        const stat = fs.lstatSync(timeline);
        if (stat.isFile() && stat.nlink === 1 && stat.size <= 262144)
          spans = queueIntervals(JSON.parse(fs.readFileSync(timeline, 'utf8')), start, Date.now());
      } catch { /* Optional timing evidence cannot change a verdict. */ }
    }
    return {...(spans?.length ? {queue_wait: spans} : {}), exit_code: code, timed_out: timedOut,
      ...(deadlineExceeded ? {deadline_exceeded: true} : {}), ...(resource ? {resource} : {}),
      ...(early && stopped ? {exit_before_resource: status} : {}),
      ...(killed && code === -9 ? {oom_kill: true} : {}),
      termination_confirmed: resourceFile && timedOut ? false : stopped && ![125, -9].includes(status),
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
