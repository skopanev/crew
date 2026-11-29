import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {activeCount, dockerLanes, configFrom} from '../launcher.mjs';
import {scopeDirectory, laneRunFolder, validateId} from '../scope.mjs';
import {save, read, laneArgs, runDirectories} from '../runtime.mjs';
import {claimTask, finishTask, nextTask, executionId, runHoldsTasks, contractDigest, guardTaskClaims} from '../joppa.mjs';
import {cleanupBlockedTasks} from '../../planning-joppa/cleanup.mjs';

import {launcher, worker, queueReads, execute, notificationEnv, setup, workerFixture} from './launcher.fixture.mjs';
import {packageFixture, blockedPackage, packageLanding} from './launcher-joppa.fixture.mjs';

test('Joppa selects one executable Task in plan order', async t => {
  const f = await packageFixture(t);
  f.queue.push('task:t1');
  const selected = await nextTask(f.run.config);
  assert.deepEqual(selected.candidate.tasks.map(task => task.address), ['task:t1']);
  assert.equal(selected.candidate.requirement, undefined);
  assert.equal(f.calls.some(call => call.name === 'joppa_batch'), false);
  f.objects.get('task:t1').document.data.stage = 'done';
  assert.equal((await nextTask({...f.run.config})).candidate.id, 'task:t2');
  await assert.rejects(claimTask(f.run, f.persist, f.runId), /TASK_COMPLETED: task:t1/);
  assert.equal(f.calls.some(call => call.name === 'joppa_batch'), false);
});

test('each selection tick reads one native page without detail batches', async t => {
  const f = await packageFixture(t);
  for (let pass = 0; pass < 2; pass++) {
    f.calls.length = 0;
    assert.ok((await nextTask(f.run.config)).candidate);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].name, 'joppa_objects');
    assert.equal(f.calls[0].args.address, undefined);
  }
});

test('Joppa selects structured Tasks and detects their remote repository holders', async t => {
  const f = await packageFixture(t);
  f.run.config.taskFields = {repository: 'data:repository', module: 'data:module'};
  for (const index of [1, 2]) Object.assign(f.objects.get(`task:t${index}`).document.data, {
    body: `Goal: scoped change ${index}`, repository: 'app', module: `m${index}`,
    steps: ['Implement the scoped change.'], checks: [`Exercise the change => exact check ${index}`]});
  const before = contractDigest(f.objects.get('task:t1'));
  const config = f.run.config;
  assert.equal((await nextTask(config)).candidate.id, 'task:t1');
  f.objects.get('task:t2').document.data.assignee = 'manual-worker';
  assert.equal((await nextTask({...config})).candidate.id, 'task:t1');
  assert.equal(contractDigest(f.objects.get('task:t1')), before);
  assert.equal(f.calls.some(call => call.name === 'joppa_batch'), false);
});

test('one logged-in user can select independent work while another lane reserves capacity', async t => {
  const f = await packageFixture(t), config = f.run.config;
  const proxy = path.join(f.root, 'connector.mjs');
  const module = new URL('../joppa-api.mjs', import.meta.url).href;
  fs.writeFileSync(proxy, `import {callJoppa} from ${JSON.stringify(module)};
import {createInterface} from 'node:readline';
for await(const line of createInterface({input:process.stdin})) {
 const r=JSON.parse(line);if(!('id' in r))continue;
 const result=r.method==='initialize'?{protocolVersion:'2025-03-26',capabilities:{tools:{}}}:
  {structuredContent:await callJoppa(process.argv[2],process.argv[3],r.params.name,r.params.arguments)};
 console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,result}));
}`);
  config.joppa.mcpCommand = [process.execPath, proxy, config.joppa.url, config.joppa.workers[0].tokenFile];
  delete config.joppa.workers[0].tokenFile;
  const reserved = path.join(f.root, 'runs', 'active');
  fs.mkdirSync(reserved, {recursive: true});
  save(path.join(reserved, 'launch.json'), {...f.run, task: 'task:other', tasks: [{address: 'task:other'}],
    requirement: 'req:other', repositoryId: 'app'});
  const selected = await nextTask(config);
  assert.equal(selected.candidate.id, 'task:t1');
  assert.equal(f.calls.some(call => call.name === 'joppa_tasks'), false);
  assert.equal(f.calls.some(call => call.name === 'joppa_batch'), false);
});
