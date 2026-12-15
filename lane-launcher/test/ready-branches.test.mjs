import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync, spawnSync} from 'node:child_process';
import {branchInput, validateReadyBranches, verifyReadyBranch} from '../ready-branches.mjs';
import {defaultWorkflow, supportsReadyBranches} from '../workflow-config.mjs';
import {importReadyBranch, checkReadyBranch} from '../../lane/bin/ready-branch.mjs';
import {taskInput, packageInput} from '../joppa-input.mjs';
import {setup} from '../test-support/launcher.fixture.mjs';
import {packageFixture} from '../test-support/launcher-joppa.fixture.mjs';
import {claimTask} from '../joppa-claims.mjs';

const helper = new URL('../../lane/bin/ready-branch.mjs', import.meta.url);
function fixture(t, {conflict = false, outside = false} = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ready-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const repo = path.join(root, 'canonical'), origin = path.join(root, 'origin.git'), checkout = path.join(root, 'checkout');
  const gitAt = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null',
    '-c', 'commit.gpgsign=false', ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
  execFileSync('git', ['init', '--bare', '--quiet', origin]);
  fs.mkdirSync(repo);
  const git = (...args) => gitAt(repo, ...args);
  git('init', '-b', 'main', '--quiet');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src/value.txt'), 'base\n');
  git('add', '.'); git('commit', '-qm', 'Fixture base');
  git('remote', 'add', 'origin', origin); git('push', '-q', 'origin', 'main');
  git('checkout', '-qb', 'prepared');
  fs.writeFileSync(path.join(repo, outside ? 'outside.txt' : 'src/value.txt'), 'prepared\n');
  git('add', '.'); git('commit', '-qm', 'Fixture prepared work');
  const head = git('rev-parse', 'HEAD');
  git('push', '-q', 'origin', 'prepared');
  git('checkout', '-q', 'main');
  fs.writeFileSync(path.join(repo, conflict ? 'src/value.txt' : 'target.txt'), 'target\n');
  git('add', '.'); git('commit', '-qm', 'Fixture target advance'); git('push', '-q', 'origin', 'main');
  const base = git('rev-parse', 'HEAD');
  execFileSync('git', ['clone', '--quiet', '--no-local', '--no-checkout', repo, checkout]);
  gitAt(checkout, 'remote', 'set-url', 'origin', origin);
  gitAt(checkout, 'config', 'user.name', 'Fixture');
  gitAt(checkout, 'config', 'user.email', 'fixture@example.invalid');
  const run = path.join(root, 'run'), artifacts = path.join(run, 'artifacts'); fs.mkdirSync(artifacts, {recursive: true});
  const readyBranch = {branch: 'prepared', head, target: 'main'};
  const claim = {id: 'task-one', source: 'joppa', workspace: 'fixture', run_dir: run, claimed: true, status: 'in_progress',
    ticket: {id: 'task-one', address: 'task:one', repository: 'app', paths: ['src'], readyBranch}};
  const hostFile = path.join(root, 'host-claim.json'), artifactFile = path.join(artifacts, 'claim.json');
  fs.writeFileSync(hostFile, JSON.stringify(claim)); fs.writeFileSync(artifactFile, JSON.stringify(claim));
  const env = {...process.env, LAUNCH_CLAIM_FILE: hostFile, MEDULLA_RUN_DIR: run, LANE_WORKTREE: checkout,
    TARGET_BRANCH: 'main', ticket_id: claim.id, project_name: 'fixture', project_dir: repo};
  return {root, repo, origin, checkout, artifacts, hostFile, artifactFile, claim, readyBranch, env, base, git,
    lane: (...args) => gitAt(checkout, ...args)};
}

test('ready branch config is optional, validates complete pins and refuses unsupported workflows', async t => {
  assert.equal(supportsReadyBranches(defaultWorkflow), true);
  validateReadyBranches({});
  const input = {branch: 'prepared', head: 'a'.repeat(40)};
  assert.deepEqual(branchInput(input, 'main'), {...input, target: 'main'});
  for (const invalid of [null, [], {}, {...input, extra: true}, {...input, head: 'abcd'},
    {...input, branch: '../escape'}, {...input, branch: 'main'}]) assert.throws(() => branchInput(invalid, 'main'));
  const f = await setup(t, {launchLanes: false}), object = f.joppa.objects.get('task:t1');
  const config = {...f.config, readyBranches: {'task:t1': input}};
  const ticket = taskInput(config, object).ticket;
  assert.deepEqual(ticket.readyBranch, {...input, target: 'main'});
  assert.throws(() => packageInput({executionId: 'bundle'}, [{ticket}, {ticket}]), /one Task/);
  const legacy = path.join(f.root, 'workflow.yaml'); fs.writeFileSync(legacy, 'vars:\n  OTHER: 1\n');
  assert.throws(() => validateReadyBranches({...config, workflow: legacy}), /ready-branch-v1/);
  assert.equal(taskInput(f.config, object).ticket.readyBranch, undefined);
});

test('normal admission checks a pinned source before a Task can enter the lane', async t => {
  const f = fixture(t), input = {repo: {path: f.repo}, ticket: {readyBranch: f.readyBranch}};
  await verifyReadyBranch({}, input, 1);
  await assert.rejects(verifyReadyBranch({}, input, 2), /one Task/);
  await assert.rejects(verifyReadyBranch({}, {...input, ticket: {readyBranch: {...f.readyBranch, head: 'b'.repeat(40)}}}, 1),
    /no longer has/);
  const server = await packageFixture(t);
  server.run.tasks = [server.run.tasks[0]];
  Object.assign(server.run.config.repositories[0], {path: f.repo, targetBranch: 'main'});
  server.run.config.readyBranches = {'task:t1': {branch: 'prepared', head: 'b'.repeat(40)}};
  await assert.rejects(claimTask(server.run, server.persist, server.runId), /no longer has/);
  server.run.config.readyBranches['task:t1'].head = f.readyBranch.head;
  server.run.config.delivery = 'branch'; server.run.deliveryBranch = 'prepared';
  await assert.rejects(claimTask(server.run, server.persist, server.runId), /publication branch/);
  assert.equal(server.calls.some(call => call.name === 'joppa_batch'), false);
});

test('import replays target changes and stages one normal lane commit without publishing source', t => {
  const f = fixture(t), record = importReadyBranch(f.env);
  assert.equal(record.base, f.base);
  assert.equal(f.lane('rev-parse', 'HEAD'), f.base);
  assert.equal(f.lane('write-tree'), record.tree);
  assert.equal(fs.readFileSync(path.join(f.checkout, 'target.txt'), 'utf8'), 'target\n');
  assert.equal(fs.readFileSync(path.join(f.checkout, 'src/value.txt'), 'utf8'), 'prepared\n');
  assert.deepEqual(checkReadyBranch(f.env), record);
  const collision = spawnSync(process.execPath, [helper.pathname, 'check', 'prepared'], {env: f.env, encoding: 'utf8'});
  assert.equal(collision.status, 2); assert.match(collision.stderr, /publication branch/);
  f.lane('commit', '-qm', 'Fixture lane commit\n\nJoppa-Task: task-one');
  assert.match(f.lane('log', '-1', '--format=%B'), /Joppa-Task: task-one/);
  assert.deepEqual(checkReadyBranch(f.env), record);
  assert.equal(f.git('ls-remote', 'origin', 'refs/heads/prepared').split(/\s/)[0], f.readyBranch.head);
  const guard = spawnSync(process.execPath, [helper.pathname, 'guard'], {env: f.env, encoding: 'utf8'});
  assert.equal(guard.status, 2);
  assert.match(guard.stdout, /<signal:READY_BRANCH_STOP>/);
});

test('a moved source and an altered artifact cannot pass the publication check', t => {
  const f = fixture(t); importReadyBranch(f.env);
  const changed = structuredClone(f.claim); changed.ticket.readyBranch.head = 'b'.repeat(40);
  fs.writeFileSync(f.artifactFile, JSON.stringify(changed));
  assert.throws(() => checkReadyBranch(f.env), /differs from the host/);
  fs.writeFileSync(f.artifactFile, JSON.stringify(f.claim));
  f.git('checkout', '-q', 'prepared');
  fs.writeFileSync(path.join(f.repo, 'src/value.txt'), 'moved\n');
  f.git('add', '.'); f.git('commit', '-qm', 'Fixture source moved'); f.git('push', '-q', 'origin', 'prepared');
  const result = spawnSync(process.execPath, [helper.pathname, 'check'], {env: f.env, encoding: 'utf8'});
  assert.equal(result.status, 2); assert.match(result.stderr, /source branch changed/);
});

test('conflicts stop with rc3 and changes outside Task paths stop with rc2', t => {
  const conflict = fixture(t, {conflict: true});
  const result = spawnSync(process.execPath, [helper.pathname, 'import'], {env: conflict.env, encoding: 'utf8'});
  assert.equal(result.status, 3, result.stderr); assert.match(result.stderr, /MERGE_CONFLICT/);
  assert.equal(fs.existsSync(path.join(conflict.artifacts, 'ready-branch.json')), false);
  const index = fs.readFileSync(path.join(conflict.checkout, '.git/index')), head = conflict.lane('rev-parse', 'HEAD');
  const workflow = fs.readFileSync(new URL('../../lane/workflow.yaml', import.meta.url), 'utf8');
  const body = workflow.split('  notify_failure:')[1].split('  notify_success:')[0].split('    shell: |\n')[1];
  const notification = spawnSync('bash', ['-c', body.split('\n').map(line => line.slice(6)).join('\n')],
    {env: {...conflict.env, MEDULLA_LAST_NODE: 'create_worktree', MEDULLA_LAST_SIGNAL: 'MERGE_CONFLICT'}, encoding: 'utf8'});
  assert.equal(notification.status, 1, notification.stderr);
  assert.match(notification.stderr, /preserved without Git writes/);
  assert.deepEqual(fs.readFileSync(path.join(conflict.checkout, '.git/index')), index);
  assert.equal(conflict.lane('rev-parse', 'HEAD'), head);
  const outside = fixture(t, {outside: true});
  assert.throws(() => importReadyBranch(outside.env), /outside the Task paths/);
});
