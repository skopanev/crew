import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {executionId} from '../lane-launcher/joppa-common.mjs';
import {sha} from '../lane-launcher/host-pressure.mjs';
import {verifiedStop} from '../lane-launcher/verified-stop.mjs';
import {pressureSource} from '../lane-launcher/pressure-source.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stop-')));
const folder = (...parts) => {
  const name = path.join(...parts);
  fs.mkdirSync(name, {recursive: true, mode: 0o700});
  return name;
};
const write = (file, value) => {
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), {mode: 0o600});
  return sha(fs.readFileSync(file));
};
const identity = file => {
  const {dev, ino} = fs.statSync(file);
  return {dev, ino};
};
const originalPath = process.env.PATH;
const env = {PATH: originalPath, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'};
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Sample', '-c', 'user.email=sample@example.invalid',
  '-c', 'core.hooksPath=/dev/null', ...args], {cwd, env, encoding: 'utf8'}).trim();

try {
  const task = 'task:sample', id = executionId(task), workspace = 'sample', runId = randomUUID();
  const stateDir = folder(root, 'state'), dir = folder(stateDir, 'runs', runId);
  const control = folder(dir, 'host-control-sample'), native = folder(control, 'runs', 'run-sample');
  const artifacts = folder(native, 'artifacts'), source = folder(root, 'source'), worktreeRoot = folder(root, 'work');
  const checkout = path.join(worktreeRoot, id), workflow = path.join(root, 'workflow.yaml');
  write(workflow, 'vars:\n  OVERTIME_RECOVERY_PROTOCOL: 1\n# lane/bin/overtime-restore.mjs\n');
  folder(control, 'hold');
  const policy = {schema: 1, launch: runId};
  write(path.join(control, 'host-hold.json'), policy);
  git(source, 'init', '-q', '--template=', '-b', 'main');
  git(source, 'remote', 'add', 'origin', source);
  write(path.join(source, '.gitignore'), 'ignored\n');
  git(source, 'add', '.gitignore');
  git(source, 'commit', '-qm', 'Initial tree');
  git(root, 'clone', '--no-local', '-q', source, checkout);
  git(checkout, 'switch', '-qc', 'ticket-' + id);
  const base = git(source, 'rev-parse', 'HEAD'), tree = git(source, 'rev-parse', 'HEAD^{tree}');
  write(path.join(checkout, '.git/lane-base'), base + '\n');
  const file = path.join(dir, 'host-checkout.json');
  const sha256 = write(file, {schema: 1, executionId: id, checkout, source, head: base,
    git: identity(path.join(checkout, '.git')), origin: sha(source), ...identity(checkout)});
  const patch = path.join(artifacts, 'recovery.patch');
  const snapshot = {base, tree, patch, sha256: write(patch, '')};
  const run = {task, recoveryBase: base, executionId: id, workspace, repositoryId: 'sample', repository: {id: 'sample', path: source},
    claim: {id, runId, workspace, address: task, claimed: true, tasks: [{revision: 2}], ticket: {paths: ['change']}},
    config: {workflow, worktreeRoot, stateDir, laneRuntime: 'host', discardFailedWorktree: true},
    worker: {pid: 2147483647}, launchPgid: 2147483647, hostStartup: {control}, runFolder: path.dirname(native),
    hostCheckout: {file, checkout, sha256}, discardCheckout: {path: checkout, ...identity(checkout)},
    pressureHold: {snapshot, receipt: 'confirmed'}, result: {reasonCode: 'HOST_PRESSURE', finishedAt: new Date(9000).toISOString()}};
  const inspect = gate => pressureSource(run, dir, artifacts, base, gate);
  // Model both host responses without depending on the test machine's mount permissions.
  const bin = folder(root, 'bin'), lsof = path.join(bin, 'lsof');
  write(lsof, '#!/bin/sh\necho "partial output" >&2\nexit 1\n');
  fs.chmodSync(lsof, 0o700);
  process.env.PATH = bin + path.delimiter + originalPath;
  assert.throws(() => inspect(), /uncertain access/);
  write(lsof, '#!/bin/sh\nexit 1\n');
  assert.deepEqual(inspect().changed, []);
  for (const name of ['ignored', 'untracked']) {
    write(path.join(checkout, name), 'keep');
    assert.throws(() => inspect(), /ignored files|local changes/);
    fs.unlinkSync(path.join(checkout, name));
  }
  write(patch, 'different');
  assert.throws(() => inspect(), /patch changed/);
  write(patch, '');
  delete run.pressureHold.receipt;
  assert.throws(() => inspect(), /no lane commit/);
  run.result.reasonCode = 'HOLD_UNCONFIRMED';
  write(path.join(dir, 'launch.json'), run);
  const proof = {native, artifacts, journal: sha('journal'), outcome: sha('outcome'), exchange: sha('exchange')};
  const exchange = {tasks: [{address: task, revision: 2}], round: 1, rework: false,
    gate_repairs: 0, commit_repairs: 0, git_repairs: 0};
  const route = (steps) => steps.map(([node, signal, rc], i) => ({step: i + 1, node, signal, rc,
    next: steps[i + 1]?.[0] ?? '__exit_fail__', attempts: 1, fallback: false, timed_out: false}));
  const start = [['prepare', 'READY', 0], ['create_worktree', 'READY', 0]];
  const end = ['notify_failure', '__default__', 0];
  const invoke = (step, node, started, stop) => {
    const uuid = randomUUID(), name = step === 3 ? 'codex' : 'crew-host-exec';
    const binding = {...policy, uuid, node, name, step, started, attempt: '00' + step + '.p1',
      folder: native, run: 'sample', seat: null};
    const receipt = path.join(control, name + '-guard-' + uuid + '.json');
    const guard = {schema: 1, mode: 'prefix', root: {uid: process.getuid()}, fail_closed: false,
      observed_at: new Date(started + 10).toISOString(), stop_confirmed: true, survivors: [],
      reason: stop ? 'HOST_PRESSURE:host-pressure' : 'ROOT_EXITED_CLEAN', outcome: stop ? 'limit_stopped' : 'clean_exit'};
    const attempt = path.join(control, 'attempt-' + uuid + '.json'), record = path.join(control, 'invocation-' + uuid + '.json');
    write(attempt, binding);
    write(record, {schema: 1, binding, state: 'finished', verified: true, receipt, sha256: write(receipt, guard),
      code: stop ? 10 : 0, signal: null, ...(stop ? {pressure: {uncertain: true}} : {})});
    return [record, attempt, receipt];
  };
  invoke(2, 'create_worktree', 1000, false);
  const old = invoke(3, 'implement_code', 2000, true);
  const origin = path.join(artifacts, 'origin.json');
  write(origin, {node: 'implement_code', signal: 'HOLD'});
  const first = route([...start, ['implement_code', 'HOLD', 10], end]);
  assert.equal(verifiedStop(run, dir, proof, first, 'sample', exchange).gate, undefined);
  for (const name of old) fs.unlinkSync(name);

  write(path.join(checkout, 'change'), 'new\n');
  git(checkout, 'add', 'change');
  git(checkout, 'commit', '-qm', 'Add change');
  const head = git(checkout, 'rev-parse', 'HEAD');
  run.result.reasonCode = 'HOST_PRESSURE';
  run.pressureHold.receipt = 'confirmed';
  assert.throws(() => inspect(), /unchanged lane/);
  delete run.pressureHold.receipt;
  run.result.reasonCode = 'HOLD_UNCONFIRMED';
  snapshot.tree = git(checkout, 'rev-parse', 'HEAD^{tree}');
  snapshot.sha256 = write(patch, git(checkout, 'diff', '--binary', '--full-index', base, head) + '\n');
  assert.throws(() => verifiedStop(run, dir, proof, first, 'sample', exchange));
  write(path.join(dir, 'launch.json'), run);
  const candidate = git(checkout, 'commit-tree', snapshot.tree, '-p', head, '-m', 'Check');
  const rows = route([...start, ['implement_code', 'OK', 0], ['prepare_review', 'HOLD', 0], end]);
  const step = rows[3];
  step.message = 'Host pressure hold at prepare_review (HOLD). Preserve the source.';
  step.log_dir = 'steps/004-prepare_review';
  write(origin, {node: step.node, signal: 'HOLD'});
  exchange.implement_code = {signal: 'OK', report: 'Done'};
  invoke(3, 'implement_code', 2000, false);
  invoke(4, step.node, 3100, false);
  const [record, , guard] = invoke(4, step.node, 4100, true);
  const gates = folder(artifacts, 'gates', 'a'.repeat(32)), receipt = path.join(gates, 'receipt.json');
  const commands = ['first', 'second', 'third'];
  write(path.join(artifacts, 'fast-gate-plan.json'), commands);
  write(path.join(artifacts, 'commit.txt'), '[ticket-' + id + ' ' + head.slice(0, 7) + '] Add change\n');
  const checks = [0, 10].map((exit_code, i) => {
    const log = path.join(gates, (i + 1) + '.log');
    const sha256 = write(log, i ? 'dolber-tree-guard: limit_stopped HOST_PRESSURE:host-pressure\n' : 'pass\n');
    return {log, sha256, command: commands[i], cwd: checkout, exit_code, stdout_matches: true,
      timed_out: false, started_at: 3 + i, finished_at: 3.5 + i};
  });
  const gate = {schema: 1, workflow_step: 4, task: id, run: native, repository: source, cwd: checkout,
    base: head, tree: snapshot.tree, candidate_sha: candidate, passed: false, unchanged: true,
    execution_finished: true, checks, commands};
  write(receipt, gate);
  const logs = folder(native, step.log_dir);
  write(path.join(logs, 'attempt-1-shell.txt'), ['[err] gate 2: rc=10 stdout_matches=True log=' + checks[1].log,
    '[err] ' + receipt, '[err] gate refused: checks failed or changed the candidate; receipt: ' + receipt,
    '[out] <signal:HOLD>' + step.message + '</signal:HOLD>'].join('\n'));
  const verify = () => verifiedStop(run, dir, proof, rows, 'sample', exchange);
  const stop = verify();
  assert.equal(stop.gate.head, head);
  assert.equal(stop.patch, snapshot.sha256);
  assert.deepEqual(inspect(stop.gate).changed, ['change']);
  assert.throws(() => inspect({...stop.gate, candidate: head}), /gate candidate/);
  for (const change of [{exit_code: 1}, {timed_out: true}, {started_at: 3.2}, {sha256: sha('bad')}]) {
    write(receipt, {...gate, checks: [{...checks[0], ...change}, checks[1]]});
    assert.throws(verify, /gate check|log differs/);
  }
  write(receipt, gate);
  const saved = JSON.parse(fs.readFileSync(record));
  saved.sha256 = write(guard, {...JSON.parse(fs.readFileSync(guard)), survivors: [123]});
  write(record, saved);
  assert.throws(verify, /writers unconfirmed/);
  console.log('Verified stopped checks and unchanged pressure checkout');
} finally {
  process.env.PATH = originalPath;
  fs.rmSync(root, {recursive: true, force: true});
}
