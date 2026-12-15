import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {packageFixture} from '../test-support/launcher-joppa.fixture.mjs';
import {fakeDocker, stoppedPgid, laneCheckout, git} from '../test-support/retained-checkout.fixture.mjs';
import {claimTask} from '../joppa-claims.mjs';
import {contractDigest} from '../joppa-common.mjs';
import {overtimeContexts} from '../overtime-policy.mjs';
import {overtimeRecoveryInput} from '../overtime-recovery.mjs';
import {save} from '../runtime.mjs';
import {recoverOutcome} from '../outcome-recovery.mjs';
import {preserveOutcomeWork} from '../outcome-recovery-backup.mjs';
import {retryFixture} from '../test-support/claim-retry.fixture.mjs';
import {requeueRecoveryConflict} from '../recovery-conflict.mjs';

async function fixture(t, make = packageFixture) {
  const f = await make(t);
  t.after(fakeDocker(f.root));
  Object.assign(f.run.config, {stateDir: f.root, sourceRoot: f.root, delivery: 'branch',
    worktreeRoot: path.join(f.root, 'worktrees'), discardFailedWorktree: true,
    overtimeRequeue: {stage: 'ready', limit: 2}});
  fs.mkdirSync(f.run.config.worktreeRoot);
  f.run.tasks = [f.run.tasks[0]];
  f.run.repository = {...f.run.config.repositories[0], targetBranch: 'main'};
  Object.assign(f.run.config.repositories[0], f.run.repository);
  const dir = path.join(f.root, 'runs', f.runId), stateFile = path.join(dir, 'launch.json');
  fs.mkdirSync(dir, {recursive: true});
  f.run.runFolder = path.join(dir, 'lane');
  const persist = () => save(stateFile, f.run);
  await claimTask(f.run, persist, f.runId);
  const task = f.objects.get('task:t1'), checkout = path.join(f.run.config.worktreeRoot, f.run.executionId);
  const patchDir = path.join(f.root, 'overtime-recovery', f.run.executionId, 'saved');
  fs.mkdirSync(patchDir, {recursive: true});
  const patch = path.join(patchDir, 'recovery.patch'), bytes = Buffer.from('preserved source changes\n');
  fs.writeFileSync(patch, bytes);
  const proof = {patch, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length,
    base: 'a'.repeat(40), task: task.address, contract: contractDigest(task),
    contexts: overtimeContexts(f.run.claim.contexts),
    identity: JSON.stringify([f.run.workspace, f.run.config.joppa.url, f.run.repository.id, f.run.repository.path, 'main'])};
  fs.writeFileSync(path.join(patchDir, 'recovery.json'), JSON.stringify(proof));
  task.document.data.crew_overtime = {count: 1, requeued: true, recovery: proof};
  f.run.claim.ticket.overtimeRecovery = overtimeRecoveryInput(f.run.config, task, f.run.claim.contexts, f.run.repository);
  f.run.recoveryBase = 'b'.repeat(40);
  f.run.discardCheckout = {path: checkout, dev: 1, ino: 2};
  f.run.launchPgid = stoppedPgid();
  f.run.worker = {pid: f.run.launchPgid, startedAt: new Date(Date.now() - 60000).toISOString()};
  f.run.result = {status: 'failed', code: 2, held: true, reasonCode: 'OUTCOME_UNCONFIRMED', finishedAt: new Date().toISOString()};
  const native = path.join(f.run.runFolder, 'native-run'), artifacts = path.join(native, 'artifacts');
  fs.mkdirSync(artifacts, {recursive: true});
  save(path.join(native, 'outcome.json'), {outcome: 'failed', exit_code: 2, run_id: 'native-run'});
  const report = {task: task.address, base: proof.base, sha256: proof.sha256, head: f.run.recoveryBase,
    status: 'error', error: 'The saved source exceeds the current Task paths.'};
  save(path.join(artifacts, 'overtime-restored.json'), report);
  save(path.join(artifacts, 'origin.json'), {node: 'create_worktree', signal: '__failed__'});
  fs.writeFileSync(path.join(artifacts, 'failure.txt'), 'Recovery preparation failed.\n');
  fs.writeFileSync(path.join(native, 'journal.jsonl'), JSON.stringify({node: 'create_worktree', harness: null}) + '\n');
  fs.writeFileSync(path.join(dir, 'output.log'), 'run.sh: removed unchanged worktree: ' + checkout + '\r\n');
  persist();
  return {...f, stateFile, persist, task, checkout, artifacts, native, patch, bytes, report};
}

test('preview is read-only and apply uses the normal recovery requeue with its original patch intact', async t => {
  const f = await fixture(t), before = fs.readFileSync(f.stateFile), calls = f.calls.length;
  const preview = await recoverOutcome(f.stateFile);
  assert.equal(preview.apply, false); assert.equal(preview.owner, f.run.claim.assignee);
  assert.equal(preview.expected.stage, 'ready');
  assert.deepEqual(fs.readFileSync(f.stateFile), before);
  assert(!f.calls.slice(calls).some(call => call.name === 'joppa_batch'));
  const result = await recoverOutcome(f.stateFile, {apply: true, announce: () => {}});
  assert.equal(result.confirmed, true);
  assert.equal(f.task.document.data.stage, 'ready');
  assert(!f.task.document.data.assignee);
  assert.equal(f.task.document.data.crew_overtime.recovery, null);
  assert.deepEqual(f.task.document.data.crew_overtime.skippedRecovery.sha256, f.report.sha256);
  assert.deepEqual(fs.readFileSync(f.patch), f.bytes);
  assert.equal(fs.existsSync(path.join(path.dirname(f.stateFile), 'worker.lock')), false);
});

test('recovery refuses a different live owner, active worker or existing worker lock', async t => {
  const f = await fixture(t), owner = f.task.document.data.assignee;
  f.task.document.data.assignee = 'crew-lane:other';
  await assert.rejects(recoverOutcome(f.stateFile), /holder or contract/);
  f.task.document.data.assignee = owner;
  f.run.worker.pid = process.pid; f.persist();
  await assert.rejects(recoverOutcome(f.stateFile), /still active/);
  f.run.worker.pid = stoppedPgid(); f.persist();
  const lock = path.join(path.dirname(f.stateFile), 'worker.lock'); fs.mkdirSync(lock);
  await assert.rejects(recoverOutcome(f.stateFile), /still active/);
  assert(fs.existsSync(lock));
});

test('a missing checkout needs the real report, intact patch and unchanged-removal evidence', async t => {
  const f = await fixture(t), reportFile = path.join(f.artifacts, 'overtime-restored.json');
  fs.unlinkSync(reportFile);
  await assert.rejects(recoverOutcome(f.stateFile), /ENOENT/);
  save(reportFile, f.report);
  fs.appendFileSync(f.patch, 'tampered');
  await assert.rejects(recoverOutcome(f.stateFile), /hash changed/);
  fs.writeFileSync(f.patch, f.bytes);
  fs.writeFileSync(path.join(path.dirname(f.stateFile), 'output.log'), 'No removal proof.\n');
  await assert.rejects(recoverOutcome(f.stateFile), /did not confirm/);
});

test('a committed outcome with a lost reply replays its saved request without a second mutation', async t => {
  const f = await fixture(t, retryFixture);
  f.control.after = 1; f.control.refuseReplay = true;
  await assert.rejects(recoverOutcome(f.stateFile, {apply: true, announce: () => {}}));
  const saved = JSON.parse(fs.readFileSync(f.stateFile)), count = f.control.mutations;
  assert.equal(saved.outcomeRecovery.state, 'pending');
  assert(!f.task.document.data.assignee);
  assert.equal(f.task.document.data.crew_overtime.recovery, null);
  const request = saved.recoveryConflictRequest.request_id;
  f.control.refuseReplay = false;
  const result = await recoverOutcome(f.stateFile, {apply: true, announce: () => {}});
  assert.equal(result.confirmed, true);
  assert.equal(f.control.mutations, count);
  assert.equal(JSON.parse(fs.readFileSync(f.stateFile)).recoveryConflictRequest.request_id, request);
  assert.deepEqual(fs.readFileSync(f.patch), f.bytes);
});

test('a missing failure report is refused before recovery writes state', async t => {
  const f = await fixture(t), before = fs.readFileSync(f.stateFile);
  fs.unlinkSync(path.join(f.artifacts, 'failure.txt'));
  await assert.rejects(recoverOutcome(f.stateFile, {apply: true}), /ENOENT/);
  assert.deepEqual(fs.readFileSync(f.stateFile), before);
});

test('native recovery accepts an unchanged checkout without optional ownership metadata', async t => {
  const f = await fixture(t); laneCheckout(f.checkout, f.run.executionId);
  delete f.run.discardCheckout;
  f.report.head = f.run.recoveryBase = git(f.checkout, 'rev-parse', 'HEAD');
  save(path.join(f.artifacts, 'overtime-restored.json'), f.report);
  const result = {status: 'failed', code: 2};
  assert.equal(await requeueRecoveryConflict(f.run, f.stateFile, result, f.artifacts, [f.task]), true);
  assert.equal(result.requeued, true); assert(fs.existsSync(f.checkout));
});

test('source from an EOF failure is backed up and its clean checkout remains after the native outcome', async t => {
  const f = await fixture(t);
  delete f.run.claim.ticket.overtimeRecovery; delete f.task.document.data.crew_overtime;
  laneCheckout(f.checkout, f.run.executionId);
  f.run.recoveryBase = git(f.checkout, 'rev-parse', 'HEAD^');
  const stat = fs.lstatSync(f.checkout); f.run.discardCheckout = {path: f.checkout, dev: stat.dev, ino: stat.ino};
  save(path.join(f.artifacts, 'origin.json'), {node: 'expert_review_synthesis', signal: '__failed__'});
  fs.writeFileSync(path.join(f.native, 'journal.jsonl'), JSON.stringify({node: 'expert_review_synthesis', harness: null}) + '\n');
  fs.writeFileSync(path.join(f.artifacts, 'failure.txt'), 'REVIEW_INCOMPLETE\n');
  f.persist();
  const head = git(f.checkout, 'rev-parse', 'HEAD'), index = fs.readFileSync(path.join(f.checkout, '.git/index'));
  const result = await recoverOutcome(f.stateFile, {apply: true, announce: () => {}});
  assert.equal(result.confirmed, true); assert(fs.statSync(result.backup).size > 0);
  assert.equal(git(f.checkout, 'rev-parse', 'HEAD'), head);
  assert.deepEqual(fs.readFileSync(path.join(f.checkout, '.git/index')), index);
  assert(!f.task.document.data.assignee);
  assert(result.backup.startsWith(path.join(f.root, 'outcome-recovery') + path.sep));
  const manifest = path.join(path.dirname(result.backup), 'recovery.json');
  const proof = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  assert.deepEqual(preserveOutcomeWork(f.run, f.stateFile, f.checkout, f.artifacts), proof);
  const bytes = fs.readFileSync(result.backup);
  fs.appendFileSync(result.backup, 'changed');
  assert.throws(() => preserveOutcomeWork(f.run, f.stateFile, f.checkout, f.artifacts), /source evidence differs/);
  fs.writeFileSync(result.backup, bytes);
  fs.rmSync(path.dirname(f.stateFile), {recursive: true});
  assert.deepEqual(fs.readFileSync(result.backup), bytes);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), proof.sha256);
  assert.equal(proof.kind, 'source-copy-only-not-an-owner-claim');
});

test('publication and handoff evidence cannot enter terminal failure recovery', async t => {
  const f = await fixture(t), before = fs.readFileSync(f.stateFile), count = f.calls.length;
  for (const name of ['landing.txt', 'verification.txt', 'tester-offer.json']) {
    const file = path.join(f.artifacts, name); fs.writeFileSync(file, 'Existing evidence.\n');
    await assert.rejects(recoverOutcome(f.stateFile, {apply: true}), /publication or handoff/);
    fs.unlinkSync(file);
  }
  fs.appendFileSync(path.join(f.native, 'journal.jsonl'), JSON.stringify({node: 'git_landing'}) + '\n');
  await assert.rejects(recoverOutcome(f.stateFile, {apply: true}), /publication may have started/);
  assert.deepEqual(fs.readFileSync(f.stateFile), before);
  assert(!f.calls.slice(count).some(call => call.name === 'joppa_batch'));
});

test('failed overtime cleanup retains even an unchanged checkout until the host confirms its outcome', async t => {
  const f = await fixture(t); laneCheckout(f.checkout, f.run.executionId);
  const base = git(f.checkout, 'rev-parse', 'HEAD'); fs.writeFileSync(path.join(f.checkout, '.git/lane-base'), base);
  const script = new URL('../../lane/startup/cleanup.sh', import.meta.url).pathname;
  const result = spawnSync('bash', ['-c', 'source "$1"; say(){ :; }; false; cleanup', '_', script],
    {encoding: 'utf8', env: {...process.env, worktree: f.checkout, worktree_created: 'true', RUNS_FOLDER: f.run.runFolder,
      LANE_OVERTIME_RECOVERY: '1'}});
  assert.equal(result.status, 1, result.stderr); assert(fs.existsSync(f.checkout));
});
