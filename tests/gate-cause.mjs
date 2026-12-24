import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fullGate, gateHold, guardedCandidate} from '../lander/interrupted-gate.mjs';
import {matchContinuation, saveContinuation, finishRemaining} from '../lander/batch-continuation.mjs';
import {beforeClaim, conflictSelection} from '../planning-joppa/refused-batch.mjs';
import {nextConfiguredItem} from '../planning-joppa/queue.mjs';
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
const imageId = 'sha256:' + hash('tool'), runnerRoot = path.join(root, 'runner');
let base, version;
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
  git(checkout, 'remote', 'add', 'origin', checkout);
  fs.mkdirSync(runnerRoot);
  git(runnerRoot, 'init', '-qb', 'main');
  save(path.join(runnerRoot, 'image'), hash('key') + ' ' + imageId);
  git(runnerRoot, 'add', 'image');
  git(runnerRoot, 'commit', '-qm', 'Snapshot');
  version = git(runnerRoot, 'rev-parse', 'HEAD');
  save(runner, version);
  save(image, imageId);
  save(path.join(checkout, spec), 'example');
  save(path.join(checkout, imported), 'helper');
  const first = snapshot();
  state.base = base = first.commit;
  for (const [i, pin] of [...heads, ...independent].entries()) {
    pin.head = git(checkout, 'commit-tree', first.tree, '-p', base, '-m', 'Example ' + i);
    pin.branch = 'topic-' + i;
    git(checkout, 'branch', pin.branch, pin.head);
    if (i < items.length) Object.assign(items[i].document.data,
      {commit: pin.head, delivery: {branch: pin.branch, head: pin.head, target: 'main'}});
  }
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
  repo.interruptedGateGuard.cause.runnerRoot = runnerRoot;
  const config = {workflow: 'example', selection: {kind: 'task'}, repositories: [repo],
    batch: {size: 10, min_size: 8, by: 'data.repository', unit_field: 'data.delivery.branch'}};
  const rows = [...heads, ...independent].map(({branch, head}, i) => ({address: 'task:' + i, revision: 1,
    'data.repository': repo.id, 'data.delivery': {head, branch, target: 'main'}}));
  const held = rows.slice(0, 10), free = rows.slice(10), mixed = [...free.slice(0, 9), held[0]];
  const claim = (list, continuation) => beforeClaim(config, list, list[0], new Set(), [], continuation);
  const queue = list => nextConfiguredItem(config, null, undefined, undefined, {}, {read: async (_, q) => {
    const branch = q.data_any?.['delivery.branch']?.[0];
    return {items: list.filter(row => !branch || row['data.delivery'].branch === branch)};
  }});
  const initial = fs.readdirSync(folder);
  save(path.join(runnerRoot, 'image'), 'uncommitted edit');
  assert.match((await claim(held)).pending, /^GATE_IMAGE_MISMATCH /);
  assert.match((await claim([free[0], ...held.slice(1)])).pending, /^GATE_IMAGE_MISMATCH /);
  assert.deepEqual(await claim(mixed), free.slice(0, 9));
  assert.deepEqual(await claim(free), free);
  assert.ok((await claim(mixed, {items: mixed})).pending);
  assert.ok((await claim([...free.slice(0, 7), held[0]])).pending);
  assert.equal((await queue(held)).next, null);
  assert.equal((await queue([...held, ...free.slice(0, 7)])).next, null);
  assert.equal((await queue([held[0], ...free.slice(0, 9)])).next.address, free[0].address);
  assert.equal((await queue([...held, ...free])).next.address, free[0].address);
  assert.deepEqual(fs.readdirSync(folder), initial);
  const revised = {...held[0], revision: 2, 'data.delivery': {...held[0]['data.delivery'], head: free[9]['data.delivery'].head}};
  assert.deepEqual(await claim([revised, ...free.slice(0, 9)]), [revised, ...free.slice(0, 9)]);
  assert.equal(await conflictSelection(config, [held[0], {...revised, address: 'task:peer'}], {}), false);
  assert.ok((await claim([{...held[0], revision: 2}, ...held.slice(1)])).pending);
  const live = {};
  assert.equal(await conflictSelection(config, free.slice(0, 1), live), true);
  assert.match(await conflictSelection(config, held, live, undefined, true), /^GATE_IMAGE_MISMATCH /);
  assert.equal(await conflictSelection(config, free, live, undefined, true), undefined);
  // A budget stop after a paid failure preserves the exact remainder and its required cases.
  const resume = {...config, workspace: 'example', runs_folder: root};
  const pins = free.map(item => ({address: item.address, branch: item['data.delivery'].branch, head: item['data.delivery'].head}));
  const record = {schema: 1, workspace: resume.workspace, repository: repo.id, base, target: repo.targetBranch,
    source_run: 'sample', original: pins, excluded: [pins[0].address], items: pins.slice(1),
    required: [{test: 'example case', file: spec, marker: 'case'}]};
  saveContinuation(resume, record);
  const low = {base, checkout, repository: repo.id, fullCheckCount: 1, continuation: record};
  const stopped = candidatePolicy(low, repo, record.items, () => ({accepted: [], deferred: [], failed: {},
    pending: 'GATE_BUDGET_LOW', checked: {passed: false, infrastructure: 'GATE_BUDGET_LOW'}}));
  assert.equal(stopped.pending, 'GATE_BUDGET_LOW');
  finishRemaining(resume, low, new Set());
  const rest = matchContinuation(resume, repo.id, [held[0], ...free]);
  assert.deepEqual(rest.record, record);
  assert.deepEqual(await beforeClaim(resume, rest.items, rest.items[0], new Set(), [], record), free.slice(1));
  assert.equal(matchContinuation(resume, repo.id, free.slice(1, 8)).items.length, 0);
  finishRemaining(resume, low, new Set(record.items.map(pin => pin.address)));
  assert.equal(matchContinuation(resume, repo.id, free), null);

  const legacyConfig = {...config, repositories: [legacy]};
  assert.equal((await beforeClaim(legacyConfig, held, held[0], new Set())).pending, 'GATE_INTERRUPTED batch-1');
  save(file, {});
  assert.deepEqual(await claim(held), held);
  save(file, job);
  repo.interruptedGateGuard.cause.runnerRoot = path.join(root, 'absent');
  assert.deepEqual(await claim(held), held);
  fs.mkdirSync(path.join(runnerRoot, 'nested'));
  repo.interruptedGateGuard.cause.runnerRoot = path.join(runnerRoot, 'nested');
  assert.deepEqual(await claim(held), held);
  repo.interruptedGateGuard.cause.runnerRoot = runnerRoot;
  git(runnerRoot, 'commit', '--allow-empty', '-qm', 'Runner fix');
  assert.deepEqual(await claim(held), held);
  git(runnerRoot, 'switch', '-q', '--detach', version);
  assert.ok((await claim(held)).pending);
  save(path.join(checkout, 'other'), 'unrelated');
  const second = snapshot(), count = state.fullCheckCount;
  assert.deepEqual(await claim(held), held);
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
