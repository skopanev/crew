import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline';
import {execFile} from 'node:child_process';
import {equal, hash, read, require, within} from './gate-files.mjs';

const env = process.env;
const stop = error => Object.assign(new Error('Host admission refused: ' + error.message), {code: 125});

export function admissionPlan(commands) {
  const {GATE_ADMISSION_KIND: kind, GATE_ADMISSION_INDEX: index, GATE_ADMISSION_DEADLINE_MS: deadline} = env;
  const marked = new Map();
  if ([kind, index, deadline].every(value => value === undefined)) return marked;
  const indices = index?.split(',') ?? [], times = deadline?.split(',') ?? [];
  if (env.LANE_RUNTIME !== 'host' || env.VERIFY_ONLY === 'true' || !['fast', 'full'].includes(kind) ||
      !indices.length || indices.length !== times.length || indices.length > commands.length)
    throw stop(new Error('invalid build plan'));
  for (const [i, field] of indices.entries()) {
    const position = Number(field), end = Number(times[i]);
    if (!/^(0|[1-9]\d*)$/.test(field) || position >= commands.length ||
        !/^[1-9]\d*$/.test(times[i]) || !Number.isSafeInteger(end) ||
        i && (position <= Number(indices[i - 1]) || end <= Number(times[i - 1])))
      throw stop(new Error('invalid build index or deadline'));
    marked.set(position, end);
  }
  return marked;
}

// The launcher owns the descriptor and the frozen workflow. Never execute a checkout handler.
function trustedHost({run, cwd}) {
  const control = path.dirname(path.dirname(run)), file = path.join(control, 'crew-host-exec.json');
  const scratch = fs.realpathSync(env.LANE_TMP);
  const trusted = name => fs.realpathSync(name) === name && !within(cwd, name) && !within(scratch, name);
  const stat = fs.lstatSync(file);
  require(trusted(file) && stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077) &&
    equal(JSON.parse(env.HOST_CANDIDATE_PREFIX), [path.join(control, 'bin/crew-host-exec')]),
  'invalid host descriptor');
  const host = read(file), directory = host.workflowDirectory, handler = path.join(directory, 'scripts/gate-admission.mjs');
  require(host.name === 'crew-host-exec' && host.runs === path.join(control, 'runs') &&
    path.dirname(run) === host.runs && fs.realpathSync(env.MEDULLA_WORKFLOW_DIR) === directory &&
    within(host.env.WORKFLOW_ROOT, directory) && trusted(handler) && fs.statSync(handler).isFile(),
  'workflow does not match the host run');
  const childEnv = {PATH: host.env.LANE_PATH, LANE_RUNTIME: 'host', MEDULLA_RUN_DIR: run};
  if (env.LANE_SHARED_LOCK_DIR) {
    require(trusted(env.LANE_SHARED_LOCK_DIR), 'untrusted lock directory');
    childEnv.LANE_SHARED_LOCK_DIR = env.LANE_SHARED_LOCK_DIR;
  }
  return {handler, cwd: directory, env: childEnv};
}

// Wait for the acquire process to exit before sending an idempotent release.
// An interrupted response can hide a committed reservation.
function invoke(host, input, timeout, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile('node', [host.handler], {cwd: host.cwd, env: host.env, timeout, killSignal: 'SIGKILL',
      maxBuffer: 16384, encoding: 'utf8'}, (error, output) => {
      signal?.removeEventListener('abort', abort);
      if (error || inputError) reject(new Error(input.operation + ' failed (' + (error?.code ?? error?.signal ?? 'stdin') + ')'));
      else resolve(output);
    });
    if (input.operation === 'acquire' && child.stderr) {
      // Preserve a held-reservation alert even when the deadline interrupts the handler.
      const id = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
      createInterface({input: child.stderr}).on('line', line => {
        const [tag, ...ids] = line.split(' ');
        if (tag === 'HOST_BUILD_HELD' && ids.length && ids.every(value => id.test(value))) console.error(line);
      });
    }
    let inputError = false;
    const abort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', abort, {once: true});
    child.stdin.on('error', () => { inputError = true; });
    child.stdin.end(JSON.stringify(input));
  });
}

// The wrapper creates the invocation before it starts a body. A process exit alone proves nothing.
function confirmed(control, build) {
  const {id, wrapper} = build;
  const readPrivate = file => {
    const stat = fs.lstatSync(file);
    require(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() &&
      !(stat.mode & 0o022) && fs.realpathSync(file) === file, 'invalid supervisor evidence');
    return fs.readFileSync(file);
  };
  const intent = path.join(control, 'invocation-' + id + '.json');
  const file = path.join(control, 'crew-host-exec-guard-' + id + '.json');
  const absent = name => !fs.lstatSync(name, {throwIfNoEntry: false});
  if (Number.isInteger(build.exit) && absent(intent) && absent(file)) {
    const held = path.join(control, 'build-hold-' + id + '.json');
    const prepared = path.join(control, 'build-prepared-' + id + '.json');
    if (build.exit === 10 && absent(prepared) && equal(JSON.parse(readPrivate(held)),
      {schema: 1, id, wrapper, owner: process.pid, state: 'not-started', reason: 'HOST_HOLD'})) {
      build.held = true;
      return;
    }
    const root = path.dirname(path.dirname(path.dirname(control)));
    const index = path.join(root, 'host-build-recovery', id + '.json');
    const pending = JSON.parse(readPrivate(index));
    const row = JSON.parse(readPrivate(prepared));
    require(absent(held) && pending.schema === 1 && pending.control === control && pending.id === id &&
      pending.wrapper === wrapper && pending.owner === process.pid && pending.initial === hash(JSON.stringify(row)) &&
      row.schema === 1 && row.build === id && row.receipt === file && row.state === 'running',
    'unconfirmed build preparation');
    build.prepared = index;
    return;
  }
  const entry = JSON.parse(readPrivate(intent));
  require(entry.schema === 1 && entry.state === 'finished' && entry.verified === true && entry.receipt === file &&
    (!entry.binding || entry.binding.uuid === id), 'unconfirmed build invocation');
  const bytes = readPrivate(file), guard = JSON.parse(bytes);
  require(hash(bytes) === entry.sha256 && guard.stop_confirmed === true && equal(guard.survivors, []) &&
    guard.survivors_unknown !== true && guard.fail_closed !== true &&
    (guard.invocation_uuid === undefined || guard.invocation_uuid === id), 'unconfirmed build termination');
}

export async function admitBuild(receipt, index, expires, stable, signal) {
  let release, timer, held = false;
  try {
    const host = trustedHost(receipt);
    const deadline = Math.min(expires, Number(env.GATE_DEADLINE_MS ?? Infinity));
    const input = {kind: env.GATE_ADMISSION_KIND, index, id: 'dolber-build', tree: receipt.tree, base: receipt.base,
      plan_digest: hash(JSON.stringify(receipt.commands)), deadline_ms: deadline, runId: path.basename(receipt.run),
      reservation_id: randomUUID(), owner_pid: process.pid};
    require(stable(), 'candidate changed before admission');
    signal.throwIfAborted();
    const root = path.dirname(path.dirname(receipt.run));
    const acquire = new AbortController();
    const watch = fs.lstatSync(path.join(root, 'host-hold.json'), {throwIfNoEntry: false});
    const pressure = watch && await import('../../lane-launcher/host-pressure.mjs');
    const check = () => {
      if (!pressure) return;
      try {
        if (pressure.decision(root, env) === 'CONTINUE') return;
      } catch { /* An unreadable control cannot grant admission. */ }
      held = true;
      acquire.abort();
    };
    check();
    signal.throwIfAborted();
    require(!held, 'host stopped');
    const timeout = deadline - Date.now();
    require(Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 2147483647, 'invalid or expired deadline');
    // Release must work after interruption or expiry. It receives its own bounded cleanup time.
    release = async () => {
      try { await invoke(host, {...input, operation: 'release'}, 10000); }
      catch (error) { throw stop(error); }
    };
    if (watch) timer = setInterval(check, 250);
    const answer = JSON.parse(await invoke(host, {...input, operation: 'acquire'}, timeout,
      AbortSignal.any([signal, acquire.signal])));
    require(answer?.schema === 1 && answer.action === 'local' && answer.admission === 'granted' &&
      answer.reservation_id === input.reservation_id, 'no matching local reservation');
    require(stable(), 'candidate changed during admission');
    signal.throwIfAborted();
    check();
    require(!held, 'host stopped');
    const now = Date.now(), age = now - Date.parse(answer.snapshot_at);
    require(now < deadline && age >= -1000 && age <= 30000, 'expired grant or stale snapshot');
    const build = {id: input.reservation_id, deadline};
    build.release = async () => {
      try {
        if (build.wrapper) confirmed(path.dirname(path.dirname(receipt.run)), build);
        await release();
        if (build.prepared) fs.unlinkSync(build.prepared);
      } catch (error) {
        if (signal.aborted) signal.reason.confirmed = false;
        console.error('Host reservation needs reconciliation', build.id, error.message);
        throw stop(error);
      }
    };
    return build;
  } catch (error) {
    clearInterval(timer);
    await release?.();
    if (held && !signal.aborted) {
      receipt.admission_hold = {schema: 1, index, state: 'not-started'};
      throw stop(new Error('acquire failed (HOST_HOLD)'));
    }
    throw stop(error);
  } finally { clearInterval(timer); }
}
