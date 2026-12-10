import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {claimTask, finishTask} from '../joppa.mjs';
import {packageFixture, packageLanding} from '../test-support/launcher-joppa.fixture.mjs';

async function failed(t, split, mode) {
  const f = await packageFixture(t, mode);
  f.schema.types.ac.fields = {stage: {values: ['to_decide']}};
  f.schema.types.task.fields.stage.values.push('failed');
  await claimTask(f.run, f.persist, f.runId);
  const artifacts = path.join(f.run.runFolder, 'attempt', 'artifacts');
  fs.mkdirSync(artifacts, {recursive: true});
  fs.writeFileSync(path.join(artifacts, 'failure.txt'), 'Required check failed\n');
  if (split !== undefined) fs.writeFileSync(path.join(artifacts, 'split.md'), split);
  const result = {code: 2, status: 'failed'};
  return {...f, artifacts, result, finish: () => finishTask(f.run, f.stateFile, result, artifacts)};
}

test('failure and success publish save_object without CREW_* or split notes, and retries keep blockRequest', async t => {
  const f = await failed(t, '1. Deliver the prerequisite.\n2. Add the dependent change.\n');
  await f.finish();
  assert.ok(f.run.blockRequest.operations.every(({command}) => command.op === 'save_object'));
  assert.equal(f.result.blockConfirmed, true);
  const retry = await failed(t, 'Original proposal.', 'outcome-reject');
  await assert.rejects(retry.finish());
  const request = structuredClone(retry.run.blockRequest);
  fs.writeFileSync(path.join(retry.artifacts, 'split.md'), 'Different proposal.');
  await assert.rejects(retry.finish());
  assert.deepEqual(retry.run.blockRequest, request);
  const success = await packageFixture(t);
  await claimTask(success.run, success.persist, success.runId);
  const artifacts = packageLanding(success), result = {code: 0, status: 'exited'};
  fs.writeFileSync(path.join(artifacts, 'split.md'), 'Do not publish on success.');
  await finishTask(success.run, success.stateFile, result, artifacts);
  assert.equal(result.completed, true);
  assert.ok(success.run.completionRequest.operations.every(row => row.command.op !== 'note'));
});
