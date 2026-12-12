import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {packageFixture} from '../lane-launcher/test-support/launcher-joppa.fixture.mjs';
import {nextConfiguredItem} from './queue.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
test('selection defers child checks while prepare retain the red pending exception', async t => {
  const f = await packageFixture(t), task = f.objects.get('task:t2');
  for (const id of ['ac:a1', 'ac:a2']) f.objects.get(id).document.data.stage = 'ready';
  const vars = {TASKER_READY_STAGE: 'ready', TASKER_IMPLEMENT_STAGE: 'build', TASKER_DONE_STAGE: 'done',
    TASK_STAGE: 'ready', TASKER_TASK_REVIEW_STAGE: 'review'};
  const config = {workspace: f.run.workspace, url: f.run.config.joppa.url, workflow: '/workflow.yaml', vars,
    selection: {kind: 'ac', data: {stage: 'ready'}}, exclude_children: [
      {kind: 'task', data: {stage: 'ready'}}, {kind: 'task', data: {stage: 'review'}, except_pending_tag: 'red'}]};
  const normal = structuredClone(task.document.data);
  const input = {schema: f.schema, selected: f.objects.get('ac:a2'), children: [task]};
  const configFile = path.join(f.root, 'config.json'), inputFile = path.join(f.root, 'input.json');
  fs.writeFileSync(configFile, JSON.stringify(config));
  for (const [change, expected] of [[{}, true], [{stage: 'failed', tags: []}, true], [{assignee: 'worker'}, false], [{tags: []}, false],
    [{delivery: {state: 'other'}}, false], [{stage: 'ready'}, false]]) {
    task.document.data = {...normal, stage: 'review', tags: ['red'], delivery: {state: 'pending'}, ...change};
    const selected = await nextConfiguredItem(config, f.run.joppaWorker.tokenFile);
    assert.equal(selected.next.address, 'ac:a1');
    fs.writeFileSync(inputFile, JSON.stringify(input));
    const result = spawnSync(process.execPath, [path.join(root, 'planning-joppa/child-filter.mjs'), 'active', inputFile, configFile], {encoding: 'utf8'});
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), expected ? '' : task.address);
  }
});
