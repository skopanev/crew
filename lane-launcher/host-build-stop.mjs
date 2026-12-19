// Publish evidence for CPU accounting only. Never change a failed build or its hold.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {isDeepStrictEqual as equal} from 'node:util';
import {bytes, directory, exists, json, need, once, policyFor, sha} from './host-pressure.mjs';
import {workflowTreeDigest} from './workflow-config.mjs';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const reason = 'FD_PROBE_FAILED';

// Refuse even a recycled PID. A missing leader alone cannot prove that a group exited.
function absent(index, launch, guard) {
  const identities = [index.wrapper, index.owner, index.group, launch];
  need(identities.every(pid => Number.isSafeInteger(index.starts[pid]) && index.starts[pid] > 0),
    'missing process identity');
  const ids = new Set([...identities, guard.root.pid, ...guard.stopped_pids.map(p => p.pid)]);
  for (const pid of ids) {
    need(Number.isSafeInteger(pid) && pid > 1 && pid <= 0x7fffffff, 'invalid process');
    for (const target of [pid, -pid]) {
      try { process.kill(target, 0); }
      catch (error) { if (error.code === 'ESRCH') continue; throw error; }
      throw Error('process or group still present');
    }
  }
  const rows = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,pgid='], {encoding: 'utf8', timeout: 5000});
  const table = rows.trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
  need(table.some(row => row[0] === process.pid) && table.every(row => row.length === 3 &&
    row.every(value => Number.isSafeInteger(value) && !ids.has(value))), 'process snapshot did not confirm exit');
}

function inspect(state, id) {
  const index = json(path.join(directory(path.join(directory(state), 'host-build-recovery')), id + '.json'));
  const control = directory(index.control), folder = directory(path.dirname(control));
  need(index.id === id && index.schema === 1 && uuid.test(path.basename(folder)) &&
    path.dirname(folder) === path.join(state, 'runs') && path.basename(control).startsWith('host-control-') &&
    !(fs.statSync(control).mode & 0o077), 'invalid recovery index');
  const run = json(path.join(folder, 'launch.json')), host = run.hostStartup;
  need(run.config.laneRuntime === 'host' && run.config.stateDir === state && host.control === control &&
    run.runFolder === path.join(control, 'runs') && run.claim.runId === path.basename(folder) &&
    run.result.held === true && run.result.status === 'held' && run.result.reasonCode === 'HOLD_UNCONFIRMED' &&
    directory(path.join(control, 'hold')) && !exists(path.join(control, 'build-prepared-' + id + '.json')),
  'expected a held launch');
  const invocation = bytes(path.join(control, 'invocation-' + id + '.json')), entry = JSON.parse(invocation);
  const binding = json(path.join(control, 'attempt-' + id + '.json'));
  const receipt = path.join(control, 'crew-host-exec-guard-' + id + '.json');
  const initial = {schema: 1, state: 'running', receipt, binding: entry.binding, build: id};
  need(entry.schema === 1 && entry.state === 'finished' && entry.build === id && entry.receipt === receipt &&
    entry.verified === true && entry.code === 20 && entry.signal === null && entry.pressure?.uncertain === true &&
    sha(JSON.stringify(initial)) === index.initial && equal(binding, entry.binding) &&
    binding.uuid === id && binding.name === 'crew-host-exec' && path.dirname(directory(binding.folder)) === run.runFolder &&
    Object.entries(policyFor(run)).every(([key, value]) => binding[key] === value), 'attempt differs');
  const raw = bytes(receipt), guard = JSON.parse(raw);
  need(sha(raw) === entry.sha256 && guard.schema === 1 && guard.mode === 'prefix' &&
    guard.fail_closed === true && guard.outcome === 'fail_closed' && guard.reason === reason &&
    guard.stop_confirmed === true && [undefined, false].includes(guard.survivors_unknown) &&
    equal(guard.survivors, []) && equal(guard.members, []) && equal(guard.pid_reuse_events, []) &&
    (guard.invocation_uuid === undefined || guard.invocation_uuid === id) &&
    guard.child_signal === 'SIGTERM' && guard.child_exit_code === null && guard.root.uid === process.getuid() &&
    guard.stopped_pids.some(p => p.pid === guard.root.pid && p.lstart === guard.root.lstart) &&
    guard.stopped_pids.every(p => p.signal === 'SIGTERM' && Number.isFinite(Date.parse(p.lstart))) &&
    binding.started <= Date.parse(guard.observed_at) && Date.parse(guard.observed_at) <= Date.parse(run.result.finishedAt),
  'guard does not prove a stop after a descriptor probe failure');
  const descriptor = bytes(path.join(control, 'crew-host-exec.json')), config = JSON.parse(descriptor);
  const checkout = directory(path.join(run.config.worktreeRoot, run.executionId)), st = fs.statSync(checkout);
  const [binary, ...args] = config.verify;
  need(sha(descriptor) === host.buildDescriptor && config.name === 'crew-host-exec' && config.runs === run.runFolder &&
    st.dev === host.buildCheckout.dev && st.ino === host.buildCheckout.ino &&
    config.workflowDirectory === path.dirname(run.workflow.file) && config.env.WORKFLOW_ROOT === run.workflow.root &&
    binary.startsWith(run.workflow.root + '/') && fs.realpathSync(binary) === binary &&
    equal(args, ['--verify-clone', checkout]) && workflowTreeDigest(directory(run.workflow.root)) === run.workflow.treeDigest,
  'pinned verifier or checkout changed');
  absent(index, run.launchPgid, guard);
  const proof = {schema: 1, id, control, invocation_sha256: sha(invocation), guard_sha256: sha(raw),
    descriptor_sha256: sha(descriptor), stop_confirmed: true, checkout_verified: true, reason, cpu_only: true};
  return {proof, binary, args, checkout, index, launchGroup: run.launchPgid, tree: run.workflow.treeDigest};
}

try {
  const [, , state, id, mode, approval] = process.argv;
  need(path.isAbsolute(state) && uuid.test(id) && (mode === '--dry-run' && process.argv.length === 5 ||
    mode === '--publish' && process.argv.length === 6 && /^[a-f0-9]{64}$/.test(approval)),
  'use STATE UUID --dry-run or STATE UUID --publish DIGEST');
  const before = inspect(state, id);
  const {binary, args, checkout, proof} = before;
  execFileSync(binary, args, {cwd: checkout, timeout: 5000, killSignal: 'SIGKILL', stdio: 'ignore',
    env: {PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0'}});
  need(equal(before, inspect(state, id)), 'evidence changed during verification');
  const digest = sha(JSON.stringify(before));
  const file = path.join(proof.control, 'build-stop-' + id + '.json');
  need(!exists(file) || equal(json(file), proof), 'conflicting proof');
  if (mode === '--publish') {
    need(approval === digest, 'review the latest evidence');
    once(file, proof);
  }
  console.log(JSON.stringify({proof, digest, published: mode === '--publish'}));
} catch (error) { console.error(error.message); process.exitCode = 2; }
