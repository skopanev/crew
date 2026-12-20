import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {sha} from '../host-pressure.mjs';
import {comparable} from '../pressure-inspect.mjs';
import {requeuePolicy} from '../pressure-policy.mjs';
import {stageRequeue, verifyRequeueTarget} from '../pressure-requeue.mjs';
import {pressureDirectory, pressureInput, taskIdentity} from '../pressure-input.mjs';
import {contractDigest} from '../joppa-common.mjs';
import {defaultWorkflow} from '../workflow-config.mjs';
import {defaultHooks} from '../hooks-config.mjs';

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'queue-')));
  t.after(() => fs.rmSync(root, {force: true, recursive: true}));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
    '-c', 'core.hooksPath=/dev/null', ...args], {cwd: root, encoding: 'utf8'}).trim();
  const origin = path.join(root, 'remote.git');
  git('init', '-q', '-b', 'main');
  git('init', '-q', '--bare', origin);
  git('remote', 'add', 'origin', origin);
  const write = (name, value) => fs.writeFileSync(path.join(root, name), value);
  write('item', 'one\n');
  git('add', 'item');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD'), first = git('rev-parse', 'HEAD^{tree}');
  write('item', 'two\n');
  git('commit', '-qam', 'work');
  const head = git('rev-parse', 'HEAD'), held = git('rev-parse', 'HEAD^{tree}');
  const patch = git('diff', '--binary', base, head) + '\n';
  git('switch', '-qc', 'target', base);
  write('other', 'three\n');
  git('add', 'other');
  git('commit', '-qm', 'advance');
  const target = git('rev-parse', 'HEAD'), tree = git('merge-tree', '--write-tree', target, head);
  git('push', '-q', 'origin', 'HEAD:main');
  const area = path.join(root, 'archive');
  for (const dir of ['archive', 'runs', 'lock']) fs.mkdirSync(path.join(root, dir), {mode: 0o700});
  const file = path.join(area, 'recovery.patch');
  fs.writeFileSync(file, patch);
  write('archive/original.json', '{}');
  const repository = {path: root, id: 'demo', targetBranch: 'main', paths: ['item']};
  const config = {workspace: 'sample', joppa: {url: 'sample', workers: [{}]}, sourceRoot: root, stateDir: root,
    worktreeRoot: root, sharedLockDir: path.join(root, 'lock'), workflow: defaultWorkflow, laneRuntime: 'host',
    lanes: 'headless', launchLanes: true, discardFailedWorktree: true, delivery: 'branch', repositories: [repository]};
  const run = {config, workspace: config.workspace, repositoryId: 'demo', repository, deliveryBranch: 'work',
    workflow: {source: defaultWorkflow}, joppaWorker: {}, pressureHold: {snapshot: {patch: file}},
    claim: {contexts: [], ticket: {paths: ['item']}}};
  const pins = {task: 'task:sample', revision: 3, run: randomUUID(), launch: sha('{}'), sha256: sha(patch),
    target, tree, base, head, held};
  return {run, config, area, git, first, pins, proof: {size: patch.length, origin: sha(origin)}};
}

test('requeue validates an empty source against both commits and refuses an existing delivery', async t => {
  const {config, run, git, first, pins, proof} = fixture(t);
  proof.size = 0;
  Object.assign(pins, {head: pins.base, held: first, tree: git('rev-parse', 'HEAD^{tree}')});
  const check = () => verifyRequeueTarget(config, run, pins, proof);
  assert.equal(await check(), 0);
  await assert.rejects(verifyRequeueTarget(config, run, {...pins, tree: first}, proof), /exact base/);
  git('push', '-q', 'origin', 'HEAD:work');
  await assert.rejects(check(), /delivery branch/);
});

test('a saved patch must reproduce both trees within the writable paths', async t => {
  const {config, run, pins, proof} = fixture(t);
  assert.equal(await verifyRequeueTarget(config, run, pins, proof), 1);
  await assert.rejects(verifyRequeueTarget(config, run, {...pins, tree: pins.held}, proof), /merged tree/);
  await assert.rejects(verifyRequeueTarget(config, run, {...pins, held: pins.tree}, proof), /saved tree/);
  run.claim.ticket.paths = ['other'];
  await assert.rejects(verifyRequeueTarget(config, run, pins, proof), /writable paths/);
});

test('the normal importer consumes the reserved patch once at the exact next revision', async t => {
  const {config, run, area, pins} = fixture(t), tag = 'infra-hold';
  const task = {address: pins.task, current_revision: 4, document: {data: {stage: 'to_implement'}, links: []}};
  const plan = {pins, tag, contexts: sha(''), contract: contractDigest(task), identity: taskIdentity(task, tag)};
  const state = {config, run, area, plan, digest: sha(JSON.stringify(plan))};
  stageRequeue(state);
  assert.throws(() => stageRequeue(state), /duplicate/);
  const id = randomUUID(), dir = pressureDirectory(config, pins.task);
  const bind = claim => pressureInput(run, [task], run.repository, id, claim, () => {});
  await bind();
  assert.ok(!fs.existsSync(path.join(dir, 'adopted.json')));
  task.current_revision++;
  await assert.rejects(bind(), /revision/);
  task.document.data.assignee = 'current';
  const claim = {assignee: 'current', runId: id, ticket: {address: pins.task, paths: ['item']}, contexts: [], tasks: [{}]};
  await bind(claim);
  assert.equal(claim.ticket.overtimeRecovery.adoption.run, id);
  assert.equal(claim.ticket.overtimeRecovery.pressure.tree, pins.tree);
  await assert.rejects(bind(), /already reserved/);
});

test('changed filters do not authorize a new repository, hook file or delivery mode', t => {
  const {config, run} = fixture(t);
  config.engine = path.dirname(path.dirname(defaultWorkflow));
  config.hooks = defaultHooks;
  run.engine = {root: config.engine, commit: execFileSync('git', ['-C', config.engine, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim()};
  const next = {...config, herdrWorkspace: 'another', joppa: {...config.joppa, filter: {parent: ['group:demo']}, excludeTags: ['hold']}};
  assert.deepEqual(comparable(config), comparable(next));
  assert.equal(requeuePolicy(next, run).hooks, sha(fs.readFileSync(defaultHooks)));
  assert.throws(() => requeuePolicy({...next, delivery: 'direct'}, run), /authority/);
  assert.throws(() => requeuePolicy({...next, hooks: defaultWorkflow}, run), /untrusted/);
  assert.throws(() => requeuePolicy({...next, repositories: [{...run.repository, targetBranch: 'elsewhere'}]}, run), /delivery policy/);
});

test('a prior rejection needs its exact journal, a correction and a new claim', async t => {
  const {pressureHistoryProof} = await import('../pressure-proof.mjs');
  const control = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stop-')));
  t.after(() => fs.rmSync(control, {recursive: true, force: true}));
  const root = path.join(control, 'runs'), folder = path.join(root, 'sample');
  const run = {runFolder: root, hostStartup: {control}, claim: {}, config: {joppa: {url: 'sample'}}, result: {code: 2}};
  const save = (name, value) => fs.writeFileSync(path.join(folder, name), JSON.stringify(value));
  fs.mkdirSync(path.join(folder, 'artifacts'), {recursive: true, mode: 0o700});
  const route = [['prepare','READY'], ['create_worktree','READY'], ['implement_code','OK'], ['prepare_review','SNAPSHOT'],
    ['expert_review','__done__'], ['expert_review_synthesis','REJECT'], ['reject_gate','PANEL_REJECTED'],
    ['implement_code','OK'], ['prepare_review','HOLD'], ['notify_failure','__default__']];
  const journal = route.map(([node, signal], i) => {
    const dir = 'steps/' + String(i + 1).padStart(3, '0') + '-' + node;
    fs.mkdirSync(path.join(folder, dir), {recursive: true, mode: 0o700});
    return JSON.stringify({node, signal, step: i + 1, log_dir: dir, next: route[i + 1]?.[0] ?? '__exit_fail__',
      ...(i === 4 ? {kind: 'pool', inputs_total: 2, inputs_ok: 2, min_success: 2}
        : {kind: 'decision', attempts: 1, fallback: false, rc: 0})});
  }).join('\n');
  fs.writeFileSync(path.join(folder, 'journal.jsonl'), journal);
  fs.writeFileSync(path.join(folder, 'artifacts/reviewed-tree.txt'), 'a'.repeat(40));
  save('outcome.json', {outcome: 'failed', exit_code: 2, error: {code: 'SIGNAL_FAIL', node: 'notify_failure'}});
  save('artifacts/origin.json', {node: 'prepare_review', signal: 'HOLD'});
  save('artifacts/claim.json', {run_dir: folder, joppa_url: 'sample', excluded_tags: []});
  const record = {stops: [{binding: {node: 'prepare_review', step: 9, folder, attempt: '009.p1'}}],
    snapshot: {tree: 'b'.repeat(40), patch: path.join(folder, 'artifacts/recovery.patch')}};
  const check = pins => pressureHistoryProof(run, record, false, pins);
  const pins = {rejectedJournal: sha(journal)};
  assert.throws(() => check(false), /ambiguous/);
  assert.throws(() => check({}), /pin its journal/);
  assert.equal(check(pins).journal, sha(journal));
  record.snapshot.tree = 'a'.repeat(40);
  assert.throws(() => check(pins), /pin its journal/);
  save('artifacts/tester-offer.json', {});
  assert.throws(() => check(pins), /ambiguous/);
});
