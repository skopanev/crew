import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {repairEvidence, validateRepairTask} from '../lane-launcher/repair-delivery.mjs';

for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'repair-check-')));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Sample', '-c', 'user.email=sample@example.invalid',
  ...args], {cwd, encoding: 'utf8'}).trim();
const save = (f, value) => fs.writeFileSync(f, JSON.stringify(value));
const change = (cwd, file, value) => {
  fs.writeFileSync(path.join(cwd, file), value);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-qm', value);
  return git(cwd, 'rev-parse', 'HEAD');
};

try {
  const checkout = root + '/candidate', source = root + '/repo', local = root + '/local';
  git(root, 'init', '-q', '--template=', '-b', 'main', source);
  const base = change(source, 'file', 'base');
  git(root, 'clone', '-q', '--no-hardlinks', source, checkout);
  git(root, 'clone', '-q', '--no-hardlinks', source, local);
  const commit = change(checkout, 'file', 'landing'), tree = git(checkout, 'rev-parse', 'HEAD^{tree}');
  const {dev, ino} = fs.statSync(checkout);
  const head = change(local, 'file', 'repair'), run = 'tester-sample', branch = 'ticket-' + run;
  const target = 'main', workspace = 'sample', repository = 'sample', address = 'task:sample';
  const delivery = {source: 'tester', state: 'repair', target, head, branch, run};
  const task = {kind: 'task', address, historical: false, document: {present: true, parent: 'ac:sample',
    data: {title: 'Sample', body: 'Test the sample.', stage: 'open', repository, commit: head, delivery}}};
  const runsFolder = root + '/runs', active = runsFolder + '/active', evidence = root + '/evidence';
  const artifacts = evidence + '/' + run + '/artifacts', bundle = artifacts + '/source.bundle';
  fs.mkdirSync(artifacts, {recursive: true});
  fs.mkdirSync(active + '/artifacts', {recursive: true});
  fs.writeFileSync(active + '/.lock', String(process.pid));
  save(active + '/artifacts/claim.json', {status: 'confirmed'});
  save(active + '/artifacts/input.json', {workspace});
  const candidate = {repository, target, checkout, base, dev, ino, checked: {commit, tree}};
  save(active + '/artifacts/lander.json', candidate);
  save(artifacts + '/input.json', {source: 'tester', items: [task]});
  const snapshot = {source: 'tester', repository, target, pins: [{address, head, branch}], failed: {[address]: 'MERGE_CONFLICT'}};
  save(artifacts + '/lander.json', snapshot);
  const config = {workspace, sourceRoot: root, delivery: 'branch', taskFields: {repository: 'data.repository'},
    repositories: [{id: repository, targetBranch: target, path: source}], joppa: {excludeTags: ['held']},
    repairDelivery: {runsFolder, evidenceFolders: [evidence], redData: {}, redTag: 'red', attemptField: 'attempt',
      exhaustedTag: 'held', parentStage: 'open', returnStage: 'plan', defectTaskStage: 'failed', maxAttempts: 2}};
  const parent = async () => ({address: task.document.parent, historical: false, document: {present: true, data: {stage: 'open'}}});
  const verify = expected => validateRepairTask(config, task, parent, expected);
  const unknown = {code: 'REPAIR_CHECK_UNAVAILABLE', rejected: true};
  const conflict = {code: 'REPAIR_CONFLICT_PENDING', rejected: true};

  await assert.rejects(verify(), unknown);
  git(checkout, 'bundle', 'create', bundle, 'HEAD');
  await assert.rejects(verify(), unknown);
  fs.renameSync(bundle, root + '/wrong.bundle');
  fs.writeFileSync(bundle, 'broken');
  await assert.rejects(verify(), unknown);
  fs.renameSync(bundle, root + '/broken.bundle');
  git(local, 'bundle', 'create', root + '/original.bundle', 'HEAD');
  fs.symlinkSync(root + '/original.bundle', bundle);
  await assert.rejects(verify(), unknown);
  fs.renameSync(bundle, root + '/redirected.bundle');
  fs.linkSync(root + '/original.bundle', bundle);
  for (const laneRuntime of ['host', 'container']) {
    config.laneRuntime = laneRuntime;
    const evidence = laneRuntime === 'host' ? artifacts : '/workspace/' + path.basename(root) + artifacts.slice(root.length);
    const repair = repairEvidence(config, task);
    assert.deepEqual(repair, {branch, head, target, run, evidence, reason: 'MERGE_CONFLICT'});
    await assert.rejects(verify(), conflict);
    await verify(repair);
  }
  await assert.rejects(validateRepairTask(config, {...task, address: 'task:other'}, parent), {code: 'CANDIDATE_INVALID'});
  save(artifacts + '/lander.json', {...snapshot, failed: {[address]: 'BRANCH_GATE_FAIL'}});
  await verify();
  save(artifacts + '/lander.json', snapshot);
  git(checkout, 'switch', '-q', '--detach', base);
  const clean = change(checkout, 'other', 'independent');
  save(active + '/artifacts/lander.json', {...candidate, checked: {commit: clean, tree: git(checkout, 'rev-parse', 'HEAD^{tree}')}});
  await verify();
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), clean);
  assert.equal(git(source, 'rev-parse', 'HEAD'), base);
  assert.equal(git(source, 'rev-list', '--all'), base);
} finally {
  fs.rmSync(root, {recursive: true, force: true});
}
