import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {packageFixture} from '../test-support/launcher-joppa.fixture.mjs';
import {claimTask, finishTask, nextTask} from '../joppa.mjs';
import {contractDigest} from '../joppa-common.mjs';
import {overtimeRecoveryInput} from '../overtime-recovery.mjs';
import {overtimeContexts, OVERTIME_CONTEXT_CHANGED} from '../overtime-policy.mjs';
import {startupFailure} from '../worker-outcome.mjs';

async function recoveryFixture(t, committed = false) {
  const f = await packageFixture(t), task = f.objects.get('task:t1');
  f.run.tasks = [{address: task.address, revision: task.current_revision}];
  f.queue.splice(0, f.queue.length, task.address);
  Object.assign(f.run.config, {discardFailedWorktree: true, worktreeRoot: path.join(f.root, 'worktrees'),
    overtimeRequeue: {limit: 2, stage: 'ready'}});
  const repo = f.run.config.repositories[0];
  repo.targetBranch = 'main';
  task.document.data.infra_failures = 1;
  if (committed) task.document.data.commit = 'b'.repeat(40);
  const ac = f.objects.get('ac:a1');
  ac.document.data.lane_no_commit = 2;
  const contexts = [ac, f.objects.get('req:r')].map(object =>
    ({address: object.address, digest: contractDigest(object)}));
  const directory = path.join(f.root, 'overtime-recovery', f.run.executionId, 'saved');
  fs.mkdirSync(directory, {recursive: true});
  const patch = path.join(directory, 'recovery.patch'), bytes = Buffer.from('saved source changes\n');
  fs.writeFileSync(patch, bytes);
  const proof = {patch, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length,
    base: 'a'.repeat(40), task: task.address, contract: contractDigest(task), contexts: overtimeContexts(contexts),
    identity: JSON.stringify([f.run.workspace, f.run.config.joppa.url, repo.id, repo.path, repo.targetBranch])};
  const manifest = path.join(directory, 'recovery.json');
  fs.writeFileSync(manifest, JSON.stringify(proof));
  task.document.data.crew_overtime = {count: 1, requeued: true, recovery: proof};
  return {...f, task, ac, repo, contexts, proof, manifest, bytes};
}

for (const committed of [false, true]) {
  test(`changed acceptance returns recovery to planning without retry (commit=${committed})`, async t => {
    const f = await recoveryFixture(t, committed), manifest = fs.readFileSync(f.manifest);
    f.ac.document.data.body = 'The acceptance now requires a different result.';
    f.ac.current_revision++;
    let failure;
    await assert.rejects(claimTask(f.run, f.persist, f.runId), error => {
      failure = error;
      return error.code === OVERTIME_CONTEXT_CHANGED;
    });
    assert.equal(f.run.claim.claimed, true);
    assert.equal(f.run.claim.ticket, undefined);
    assert.equal(f.run.launchPgid, undefined);
    const result = startupFailure(f.run, failure, null, false);
    assert.equal(result.reasonCode, OVERTIME_CONTEXT_CHANGED);
    await finishTask(f.run, f.stateFile, result, null);
    const task = f.objects.get(f.task.address), ac = f.objects.get(f.ac.address);
    assert.equal(result.infrastructureFailure, undefined);
    assert.equal(result.requeued, undefined);
    assert.equal(result.blockConfirmed, true);
    assert.equal(task.document.data.stage, 'failed');
    assert(!task.document.data.assignee);
    assert.equal(task.document.data.infra_failures, 1);
    assert.equal(task.document.data.commit, committed ? 'b'.repeat(40) : undefined);
    assert.equal(task.document.data.crew_overtime.count, 0);
    assert.equal(task.document.data.crew_overtime.requeued, false);
    assert.deepEqual(task.document.data.crew_overtime.recovery, f.proof);
    assert.equal(ac.document.data.stage, 'to_decide');
    assert.equal(ac.document.data.lane_no_commit, 2);
    assert(!f.run.blockRequest.operations.some(({command}) => command.op === 'note'));
    assert.deepEqual(fs.readFileSync(f.proof.patch), f.bytes);
    assert.deepEqual(fs.readFileSync(f.manifest), manifest);
    assert.equal((await nextTask(f.run.config, {})).candidate, null);
  });
}

test('matching recovery still restores its patch and rejects changed bytes', async t => {
  const f = await recoveryFixture(t);
  const input = () => overtimeRecoveryInput(f.run.config, f.task, f.contexts, f.repo);
  assert.equal(input().sourcePatch, f.proof.patch);
  fs.appendFileSync(f.proof.patch, 'changed');
  assert.throws(input, error => /Recovery patch hash changed/.test(error.message) &&
    error.code !== OVERTIME_CONTEXT_CHANGED);
});
