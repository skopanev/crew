// All acceptance contexts use explicit dependencies.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {claimTask, finishTask, guardTaskClaims, nextTask, executionId} from '../joppa.mjs';
import {packageFixture, packageLanding} from '../test-support/launcher-joppa.fixture.mjs';

async function claimed(t, {legacy = false} = {}) {
  const f = await packageFixture(t);
  f.run.tasks = [{address: 'task:t1', revision: 3}];
  await claimTask(f.run, f.persist, f.runId);
  // A receipt written before the criterion flag existed has no flag on any context.
  if (legacy) for (const context of f.run.claim.contexts) delete context.criterion;
  return f;
}

const finish = f => {
  const artifacts = packageLanding(f);
  assert.match(fs.readFileSync(path.join(artifacts, 'landing.txt'), 'utf8'), /^Landed SHA: /m);
  return finishTask(f.run, f.stateFile, {code: 0, status: 'exited'}, artifacts);
};

test('selection skips a stale acceptance parent and fills the slot without claiming either Task', async t => {
  const f = await packageFixture(t);
  f.run.config.joppa.parentStage = 'implement';
  f.run.config.joppa.order = ['data.priority asc'];
  f.objects.get('task:t1').document.data.priority = 0;
  f.objects.get('task:t2').document.data.priority = 1;
  f.objects.get('ac:a1').document.data.stage = 'decide';
  f.objects.get('ac:a2').document.data.stage = 'implement';
  const before = structuredClone([...f.objects.values()]);
  for (let tick = 0; tick < 2; tick++) {
    const visited = [];
    const selected = await nextTask(f.run.config, {freeSlots: 1, accept: async candidate => {
      visited.push(candidate.id);
      const prepared = {...f.run, task: candidate.id, tasks: candidate.tasks, executionId: executionId(candidate.id)};
      try {
        await claimTask(prepared, () => assert.fail('Selection must not persist a claim'), f.runId, {preflight: true});
        return true;
      } catch (error) {
        assert.equal(error.code, 'CONTEXT_NOT_READY');
        assert.equal(error.rejected, true);
        return false;
      }
    }});
    assert.deepEqual(visited, ['task:t1', 'task:t2']);
    assert.equal(selected.candidate.id, 'task:t2');
  }
  assert.equal(f.calls.some(call => call.name === 'joppa_batch'), false);
  assert.deepEqual([...f.objects.values()], before);
});

test('a Requirement context without dependencies does not stop lane startup', async t => {
  const f = await claimed(t);
  const marks = Object.fromEntries(f.run.claim.contexts.map(context => [context.address, context.criterion]));
  assert.deepEqual(marks, {'ac:a1': true, 'req:r': false});
  await guardTaskClaims(f.run, f.persist);
});

for (const legacy of [false, true]) {
  const kind = legacy ? 'an old receipt without the flag' : 'a flagged receipt';
  test(`startup with ${kind}: a Requirement passes, a criterion that is not ready refuses`, async t => {
    const f = await claimed(t, {legacy});
    await guardTaskClaims(f.run, f.persist);
    f.objects.get('ac:a1').document.links = [{relation: 'depends_on', blocking: true, target: 'ac:a2'}];
    await assert.rejects(guardTaskClaims(f.run, f.persist), /DEPENDENCY_NOT_READY|Acceptance context changed/);
  });

  test(`completion with ${kind}: a Requirement passes, a criterion that is not ready refuses`, async t => {
    const f = await claimed(t, {legacy});
    f.objects.get('ac:a1').document.links = [{relation: 'depends_on', blocking: true, target: 'ac:a2'}];
    await assert.rejects(finish(f), /TASK_REVIEW_REQUIRED|context needs review|acceptance context changed/i);
  });

  test(`completion with ${kind} succeeds with a Requirement without dependencies`, async t => {
    const f = await claimed(t, {legacy});
    await finish(f);
  });
}

test('an old receipt without the flag still refuses a covered criterion that is not ready', async t => {
  const f = await packageFixture(t);
  f.run.config.joppa.coversReference = 'covers';
  f.schema.types.task.references = {covers: {multiple: true, target: 'ac'}};
  f.objects.get('task:t1').document.data.covers = ['ac:a2'];
  f.run.tasks = [{address: 'task:t1', revision: 3}];
  await claimTask(f.run, f.persist, f.runId);
  for (const context of f.run.claim.contexts) delete context.criterion;
  await guardTaskClaims(f.run, f.persist);
  f.objects.get('ac:a2').document.links = [{relation: 'depends_on', blocking: true, target: 'ac:a1'}];
  await assert.rejects(guardTaskClaims(f.run, f.persist), /Acceptance context changed/);
});
