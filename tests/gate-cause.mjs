import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fullGate, gateHold, guardedCandidate} from '../lander/interrupted-gate.mjs';
import {candidatePolicy, priorBuildRefusal} from '../lander/candidate-policy.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-cause-')));
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Example',
  '-c', 'user.email=example@users.noreply.github.com', ...args], {cwd, env, encoding: 'utf8'}).trim();
const hash = data => createHash('sha256').update(data).digest('hex');
const oid = n => String(n).padStart(40, '0');
const save = (file, value) => {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
};
const heads = Array.from({length: 10}, (_, i) => ({head: oid(i + 1), address: String(i)}));
const nine = [...heads.slice(1), {head: oid(11)}];
const independent = heads.map((_, i) => ({head: oid(i + 20)}));
const checkout = path.join(root, 'repo'), folder = path.join(root, 'holds');
const runner = path.join(checkout, '.git/frozen/version'), image = path.join(checkout, '.git/frozen/image');
const versionFile = 'frozen/version', imageFile = 'frozen/image', stopFile = 'start/stop.json';
const spec = 'suite/sample.spec.ts', imported = 'lib/setup.ts';
const suite = {versionFile, stopFile, testInputs: ['suite', imported]};
const repo = {path: checkout, id: 'example', targetBranch: 'main', gateCommands: ['run', 'finish'],
  interruptedGateGuard: {folder, version: '2', cause: {versionFile, imageFile}}, redCandidateCache: path.join(root, 'red')};
const items = heads.map(({head}) => ({document: {data: {commit: head, repository: repo.id, delivery: {head, target: 'main'}}}}));
const base = oid(50), version = oid(51), imageId = 'sha256:' + hash('tool');
const run = path.join(root, 'batch-1'), attempt = path.join(run, 'artifacts/checks/check-one');
const gate = path.join(attempt, 'artifacts/gates/one'), receipt = path.join(gate, 'receipt.json');
const report = path.join(gate, 'test-report'), log = path.join(gate, '1.log');
const interrupted = {passed: false, infrastructure: 'GATE_INTERRUPTED', receipt, retainCheckout: true};
process.env.MEDULLA_RUN_DIR = run;
process.env.MEDULLA_RUN_ID = '1';
const snapshot = () => {
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-qm', 'Example change');
  return {commit: git(checkout, 'rev-parse', 'HEAD'), tree: git(checkout, 'rev-parse', 'HEAD^{tree}'), attempt};
};
function proof(candidate, exit_code, message) {
  save(log, message);
  save(receipt, {schema: 1, passed: false, execution_finished: false, unchanged: true, run: attempt, task: 'lander-1',
    cwd: checkout, repository: repo.path, base: candidate.commit, tree: candidate.tree, commands: repo.gateCommands,
    checks: [{command: 'run', exit_code, cwd: checkout, log, sha256: hash(message), timed_out: false, stdout_matches: true}]});
}
const state = {base, checkout};
const check = (list, candidate, result = {passed: true}, config = repo) =>
  fullGate(state, config, list, candidate, git, () => result);
function policy(config, candidate, outcome) {
  const local = {base, checkout};
  return guardedCandidate(local, config, items, 'batch-1', () =>
    candidatePolicy(local, config, heads, selected => {
      const result = fullGate(local, config, selected, candidate, git, () => outcome);
      const checked = {...result, ...candidate};
      local.fullCheckHistory = [checked];
      return {accepted: [], deferred: [], failed: {}, pending: result.infrastructure, checked};
    }, git));
}

try {
  fs.mkdirSync(folder);
  fs.mkdirSync(checkout);
  git(checkout, 'init', '-qb', 'main');
  save(runner, version);
  save(image, imageId);
  save(path.join(checkout, spec), 'example');
  save(path.join(checkout, imported), 'helper');
  const first = snapshot();
  const legacy = {...repo, interruptedGateGuard: {version: '1', folder}};
  assert.equal(policy(legacy, first, interrupted).pending, 'GATE_INTERRUPTED');
  const hashes = heads.map(item => item.head);
  assert.equal(gateHold(legacy, hashes), 'GATE_INTERRUPTED batch-1');
  assert.equal(gateHold(legacy, nine.map(item => item.head)), undefined);
  assert.ok(!await priorBuildRefusal(repo, null, async () => base)(hashes));

  const reason = 'shard 2 image mismatch', all_files_sha256 = hash('list');
  const plan = {base, candidate: first.commit, tree: first.tree, image: 'example@' + imageId, all_files_sha256, shards: [{shard: 2}]};
  const verdict = {mode: 'list-full', rc: 2, complete: false, failures: [], reasons: [reason], builds: ['job'], all_files_sha256};
  const build = {tree: first.tree, crew: version, selection: {shard: 2, listShard: true}};
  const manifest = {...build, candidate: first.commit, base, crewSourceKind: 'frozen'};
  const job = {id: 'job', identity: {...build, runner: hash('runner')}, manifest};
  const file = path.join(report, 'cloud/cloud-builds-one/build.json');
  proof(first, 2, 'incomplete: ' + reason + '\n');
  save(path.join(report, 'cloud/list-plan.json'), plan);
  save(path.join(report, 'verdict.json'), verdict);
  save(file, {...job, manifest: {...manifest, crew: oid(61)}});
  assert.equal(check(heads, first, interrupted).infrastructure, 'GATE_INTERRUPTED');
  save(file, job);
  const original = policy(repo, first, interrupted);
  assert.equal(original.pending, 'GATE_IMAGE_MISMATCH');
  assert.deepEqual(original.failed, {});
  assert.equal(original.checked.retainCheckout, true);
  assert.equal(gateHold(repo, hashes), undefined);
  assert.ok(!await priorBuildRefusal(repo, null, async () => base)(hashes));
  save(path.join(checkout, 'other'), 'unrelated');
  const second = snapshot(), count = state.fullCheckCount;
  assert.equal(check(nine, second).skipped, 'GATE_IMAGE_MISMATCH batch-1');
  assert.equal(state.fullCheckCount, count);
  assert.ok(check(independent, second).passed);
  assert.ok(check(nine, second, undefined, {...repo, targetBranch: 'other'}).passed);
  assert.ok(check(nine, second, undefined, {...repo, gateCommands: ['another']}).passed);
  state.base = oid(60);
  assert.ok(check(nine, second).passed);
  state.base = base;
  save(runner, oid(52));
  assert.ok(policy(repo, first, {passed: true}).checked.passed);
  save(runner, version);
  save(image, 'sha256:' + hash('replacement'));
  assert.ok(check(heads, first).passed);
  save(image, imageId);
  save(file, {});
  assert.ok(check(nine, second).passed);
  save(file, job);
  save(log, 'changed');
  assert.ok(check(nine, second).passed);
  assert.equal(check(heads, first, interrupted).infrastructure, 'GATE_INTERRUPTED');

  repo.interruptedGateGuard.cause = suite;
  const detail = 'Cloud build job ended with gate code 125: spec=' + spec +
    ' reports=0 (status=failed duration_ms=4 stage=before-dev-build class=AssertionError in_spec=false)';
  const stop = reason => {
    proof(first, 125, reason);
    save(path.join(report, stopFile), {code: 125, reason, builds: {liveIds: ['job']}});
  };
  stop(detail.replace('AssertionError', 'TimeoutError'));
  assert.equal(check(heads, first, interrupted).infrastructure, 'GATE_INTERRUPTED');
  stop(detail.replace(spec, 'suite/missing.spec.ts'));
  assert.equal(check(heads, first, interrupted).infrastructure, 'GATE_INTERRUPTED');
  stop(detail);
  assert.equal(check(heads, first, {...interrupted, preflight: true}).infrastructure, 'GATE_INTERRUPTED');
  const started = policy(repo, first, interrupted);
  assert.equal(started.pending, 'TEST_START_FAILED');
  assert.deepEqual(started.failed, {});
  assert.equal(check(nine, second).skipped, 'TEST_START_FAILED batch-1');
  assert.ok(check(independent, first).passed);
  save(path.join(checkout, imported), 'fixed helper');
  assert.ok(check(heads, snapshot()).passed);
  save(path.join(checkout, imported), 'helper');
  save(path.join(checkout, 'suite/helper.ts'), 'fix');
  assert.ok(check(nine, snapshot()).passed);
  save(path.join(report, stopFile), {});
  assert.ok(check(nine, second).passed);
  console.log('PASS confirmed causes, changed inputs, independent batches and legacy migration');
} finally { fs.rmSync(root, {recursive: true, force: true}); }
