// Ordered native inputs keep their own context and publication policy.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {flowSettings, nextConfiguredItem} from '../../planning-joppa/queue.mjs';
import {configuredSelection} from '../../planning-joppa/configured-selection.mjs';
import {plannerFixture} from '../test-support/config-reload.fixture.mjs';
import {contextAdmission} from '../../planning-joppa/context-admission.mjs';
import {availableCounts, admittedAvailability} from '../../planning-joppa/availability.mjs';

test('grouped priorities stream urgent work and fill eight slots after urgent cooldowns', async t => {
  const f = await plannerFixture(t);
  const add = (address, tags) => {
    const node = structuredClone(f.objects.get('ac:a1'));
    node.address = address;
    node.document.data = {title: address, stage: 'decide', tags};
    f.objects.set(address, node);
  };
  const urgent = Array.from({length: 8}, (_, index) => `ac:urgent-${index}`);
  urgent.forEach(address => add(address, ['urgent']));
  for (let index = 0; index < 31; index++) add(`ac:normal-${index}`, []);
  f.queue.push('task:t1');
  f.objects.get('task:t1').document.parent = 'ac:normal-0';
  f.objects.get('task:t1').document.data.stage = 'failed';
  const selection = {kind: 'ac', data: {stage: 'decide'}};
  const config = {...f.config, concurrency: 8, retry: 'always', selection,
    priority_children: {kind: 'task', data: {stage: 'failed'}},
    inputs: [{selection: {...selection, data: {...selection.data, tags: ['stale']}}}, {selection}]};
  const select = cooldowns => configuredSelection({config, root: f.root, tokenFile: config.token_file,
    rows: [], pool: {size: 0, active: new Map()}, detached: false, concurrency: 8,
    attempted: new Set(), cooldowns});
  const before = structuredClone([...f.objects.values()]);
  assert.deepEqual((await select(new Map())).candidates.map(row => row.address), urgent);
  assert.equal(f.calls.some(call => call.args.kind === 'ac' && call.args.cursor), false,
    'Ready urgent work must start before the normal backlog is read');
  const waiting = new Map(urgent.map(address => [address, Date.now() + 60000]));
  const normal=await select(waiting);
  assert.deepEqual(normal.candidates.map(row => row.address),
    Array.from({length: 8}, (_, index) => `ac:normal-${index}`));
  assert.equal(normal.stats.rejections.length, 8);
  assert.ok(normal.stats.rejections.every(row=>row.reason==='RETRY_POLICY'&&Number.isFinite(Date.parse(row.at))));
  assert.equal(f.calls.some(call => call.name === 'joppa_batch'), false);
  assert.deepEqual([...f.objects.values()], before);
});

test('ordered profiles fill remaining slots after a partial first profile', async t => {
  const f = await plannerFixture(t);
  f.objects.get('ac:a1').document.data.stage = 'first';
  f.objects.get('ac:a2').document.data.stage = 'second';
  const config = {...f.config, urgent_tag: undefined, inputs: [
    {symbol: '🧪', selection: {kind: 'ac', data: {stage: 'first'}}},
    {symbol: '', selection: {kind: 'ac', data: {stage: 'second'}}}]};
  flowSettings(config);
  assert.equal((await availableCounts(config, config.token_file)).text, ': 🧪1 · 1');
  const result = await nextConfiguredItem(config, config.token_file, undefined, () => false, {}, {freeSlots: 2});
  assert.deepEqual(result.candidates.map(row => [row.address, row.input]), [['ac:a1', 0], ['ac:a2', 1]]);
  const availability=await availableCounts(config,config.token_file);
  assert.equal(admittedAvailability(availability,result.candidates,false).text,': 🧪1+ · 1+');
  assert.equal(admittedAvailability(availability,[],true).text,': 🧪0 · 0');
});

test('ordered profiles retain scalar filters and defer parent checks until preparation', async t => {
  const f = await plannerFixture(t);
  f.queue.push('task:t1', 'task:t2');
  f.objects.get('ac:a1').document.data.stage = 'to_task';
  f.objects.get('task:t1').document.data.stage = 'to_review';
  f.objects.get('task:t2').document.data.stage = 'to_decide';
  const task = {children: {}, references: [], exclude_children: null,
    related: {limit: 90, parent: {kind: 'ac', exclude_tags: ['hold']}},
    publication: {update_kinds: ['task']}};
  const config = {...f.config, workflow: '/tmp/workflow.yaml', exclude_children: {kind: 'task'}, inputs: [
    {selection: {kind: 'ac', data: {stage: 'to_task'}}, exclude_children: null},
    {...task, selection: {kind: 'task', data: {stage: 'to_review'}}},
    {...task, selection: {kind: 'task', data: {stage: 'to_decide'}}}]};
  const next = skip => nextConfiguredItem(config, config.token_file, undefined, row => skip.includes(row.address));
  assert.equal((await next([])).next.input, 0);
  assert.deepEqual([(await next(['ac:a1'])).next.address, (await next(['ac:a1'])).next.input], ['task:t1', 1]);
  f.objects.get('ac:a1').document.data.tags = ['hold'];
  assert.equal((await next(['ac:a1'])).next.address, 'task:t1');
  f.objects.get('ac:a2').document.data.assignee = 'another-run';
  assert.equal((await next(['ac:a1'])).next.address, 'task:t1');
  const queries = f.calls.filter(call => call.name === 'joppa_objects' && !call.args.address);
  assert.ok(queries.every(call => !Array.isArray(call.args.data?.stage)));
  assert.ok(queries.some(call => call.args.data?.stage === 'to_review'));
  assert.equal(queries.some(call => call.args.address), false);
  for (const input of [{selection: {kind: 'task'}, workspace: 'foreign'}, {}, null]) {
    assert.throws(() => flowSettings({...config, inputs: [input]}), /native selection profiles/);
  }
});

test('the dispatcher passes the selected profile index without editing its config', async t => {
  const pass = '#!/bin/sh\nprintf \'start %s %s\\n\' "$5" "$PLANNING_JOPPA_INPUT" >> "$TEST_PASSES"\n';
  const f = await plannerFixture(t, {}, 0, pass);
  f.queue.push('task:t2');
  const workflow = path.join(f.root, 'workflow.yaml');
  fs.writeFileSync(workflow, 'nodes: {}\n');
  const config = {...f.config, workflow, inputs: [
    {selection: {kind: 'ac', data: {stage: 'absent'}}},
    {selection: {kind: 'task', data: {stage: 'ready'}}, children: {}, references: [], exclude_children: null}]};
  f.write(config);
  const bytes = fs.readFileSync(f.configFile);
  const run = f.start();
  await run.until(() => f.passes().length > 0);
  assert.equal(f.passes()[0], 'start task:t2 1');
  assert.deepEqual(fs.readFileSync(f.configFile), bytes);
  assert.equal(f.calls.some(call => call.name === 'joppa_batch'), false);
  assert.equal(await run.stop(), 130);
});

test('native configured profiles exclude assigned items before claims and retain missing or null assignees', async t => {
  const f = await plannerFixture(t);
  f.queue.push('task:t1', 'task:t2');
  for (const kind of ['ac', 'task']) {
    const first = `${kind}:${kind === 'ac' ? 'a' : 't'}1`, second = `${kind}:${kind === 'ac' ? 'a' : 't'}2`;
    const config = {...f.config, workflow: '/tmp/workflow.yaml', inputs: [
      {selection: {kind, assignee: 'another-run', data: {stage: 'ready'}}},
      {selection: {kind: 'req', data: {stage: 'absent'}}}]};
    for (const address of [first, second]) f.objects.get(address).document.data.stage = 'ready';
    f.objects.get(first).document.data.assignee = 'another-run';
    delete f.objects.get(second).document.data.assignee;
    const before = structuredClone(config);
    const next = () => nextConfiguredItem(config, config.token_file);
    assert.equal((await next()).next.address, second);
    f.objects.get(second).document.data.assignee = null;
    assert.equal((await next()).next.address, second);
    f.objects.get(second).document.data.assignee = 'another-run';
    assert.equal((await next()).next, null);
    assert.deepEqual(config, before);
  }
  const selections = f.calls.filter(call => call.name === 'joppa_objects' && !call.args.address);
  assert.ok(selections.length > 0 && selections.every(call => call.args.assignee === ''));
  assert.equal(f.calls.some(call => call.name === 'joppa_batch'), false);
});

test('the real configured queue skips conflicting contexts and selects a disjoint later profile', async t => {
  const f = await plannerFixture(t);
  f.queue.push('task:t1', 'task:t2');
  f.objects.get('ac:a1').document.data.stage = 'to_task';
  const related = {limit: 90, parent: {kind: 'ac'}};
  const config = {...f.config, workflow: '/tmp/workflow.yaml', inputs: [
    {selection: {kind: 'ac', data: {stage: 'to_task'}}, exclude_children: null},
    {selection: {kind: 'task', data: {stage: 'ready'}}, related, exclude_children: null}]};
  const skip = contextAdmission([{address: 'task:t1', config: {...config, inputs: undefined, related}}]);
  const result = await nextConfiguredItem(config, config.token_file, undefined, skip, {}, {freeSlots: 2});
  assert.equal(result.next.address, 'task:t2');
  assert.equal(result.next.input, 1);
  assert.equal(f.calls.some(call => call.name === 'joppa_batch'), false);
});

test('the dispatcher skips a shared parent before input.json while disjoint workers keep their slots', async t => {
  const f = await plannerFixture(t, {concurrency: 3}, 0, '#!/bin/sh\nexec "$TEST_NODE" "$TEST_WORKER" "$5"\n');
  f.queue.push('task:t1', 'task:t2', 'task:t3');
  const third = structuredClone(f.objects.get('task:t1')); third.address = 'task:t3';
  f.objects.set(third.address, third);
  const workflow = path.join(f.root, 'workflow.yaml'), worker = path.join(f.root, 'startup.cjs');
  const release = path.join(f.root, 'release'); fs.mkdirSync(release); fs.writeFileSync(workflow, 'nodes: {}\n');
  fs.writeFileSync(worker, `const fs=require('node:fs'),path=require('node:path'),address=process.argv[2];
fs.appendFileSync(process.env.TEST_PASSES,JSON.stringify({address,input:process.env.PLANNING_JOPPA_INPUT})+'\\n');
process.on('SIGINT',()=>process.exit(0));process.on('SIGTERM',()=>process.exit(0));
setInterval(()=>{if(fs.existsSync(path.join(process.env.TEST_RELEASE,address)))process.exit(0);},20);`);
  Object.assign(f.env, {TEST_NODE: process.execPath, TEST_WORKER: worker, TEST_RELEASE: release});
  f.write({...f.config, workflow, inputs: [{selection: {kind: 'ac', data: {stage: 'absent'}}},
    {selection: {kind: 'task', data: {stage: 'ready'}}, related: {limit: 90, parent: {kind: 'ac'}}}]});
  const starts = () => f.passes().map(line => JSON.parse(line));
  const run = f.start();
  try {
    await run.until(() => starts().length === 2);
    const checked = f.calls.filter(call => call.name === 'joppa_objects' && !call.args.address).length;
    await run.until(() => f.calls.filter(call => call.name === 'joppa_objects' && !call.args.address).length > checked);
    assert.deepEqual(starts().map(row => row.address).sort(), ['task:t1', 'task:t2']);
    assert.ok(starts().every(row => row.input === '1'));
    fs.writeFileSync(path.join(release, 'task:t1'), '');
    await run.until(() => starts().length === 3);
    assert.equal(starts()[2].address, 'task:t3');
    assert.equal(f.calls.some(call => call.name === 'joppa_batch'), false);
  } finally { if (run.child.exitCode === null) await run.stop(); }
});

test('either active child stage excludes an AC before a claim while done Tasks allow it', async t => {
  const f=await plannerFixture(t);f.queue.push('task:t1');
  f.objects.get('ac:a1').document.data.stage='to_task';
  const config={...f.config,workflow:'/tmp/workflow.yaml',selection:{kind:'ac',data:{stage:'to_task'}},
    exclude_children:['to_implement','to_review'].map(stage=>({kind:'task',data:{stage}}))};
  const task=f.objects.get('task:t1');
  for(const stage of ['to_implement','to_review','done']){
    task.document.data.stage=stage;
    const result=await configuredSelection({config,root:f.root,tokenFile:config.token_file,rows:[],
      pool:{size:0,active:new Map(),owns:()=>false},detached:false,concurrency:1,
      attempted:new Set(),cooldowns:new Map()});
    assert.equal(result.next?.address ?? null,stage==='done'?'ac:a1':null);
    const available=admittedAvailability(await availableCounts(config,config.token_file),result.candidates,result.queueComplete);
    if(stage==='done')assert.match(available.text,/1\+/);
    else {
      assert.equal(available.text,'0');
      assert.deepEqual(result.stats.rejections.map(({address,reason,child})=>({address,reason,child})),
        [{address:'ac:a1',reason:'EXCLUDED_CHILD',child:'task:t1'}]);
    }
  }
  assert.equal(f.calls.some(call=>call.name==='joppa_batch'),false);
  assert.equal(f.calls.filter(call=>call.args.parent==='ac:a1').length,0);
  assert.equal(f.calls.filter(call=>call.args.tiers?.some(tier=>tier.kind==='task')).length,3);
});

test('one bulk child snapshot preserves failed priority, unless and pending exceptions', async t=>{
  const f=await plannerFixture(t), ac=f.objects.get('ac:a1'), task=f.objects.get('task:t1');
  const add=(kind,id,parent,data)=>{
    const node=structuredClone(kind==='task'?task:ac),address=kind+':'+id;
    Object.assign(node,{address,kind});Object.assign(node.document,{parent,data});
    f.objects.set(address,node);if(kind==='task')f.queue.push(address);
  };
  for(let i=0;i<22;i++){
    add('ac','bulk-'+i,ac.document.parent,{stage:'queue'});
    if(i<21)add('task','bulk-'+i,'ac:bulk-'+i,{stage:i===1||i===2?'land':'build',
      ...(i===1||i===2?{tags:['pending'],delivery:{state:'pending'}}:{}),...(i===2?{assignee:'other-worker'}:{})});
  }
  add('task','repair','ac:bulk-0',{stage:'failed'});
  add('test','other-kind','ac:bulk-21',{stage:'build'});
  const unless={kind:'task',data:{stage:'failed'}};
  const config={...f.config,urgent_tag:undefined,selection:{kind:'ac',data:{stage:'queue'}},
    priority_children:unless,exclude_children:[{kind:'task',data:{stage:'build'},unless},
      {kind:'task',data:{stage:'land'},except_pending_tag:'pending',unless}]};
  const before=structuredClone([...f.objects.values()]);
  const result=await configuredSelection({config,root:f.root,tokenFile:config.token_file,rows:[],
    pool:{size:0,active:new Map()},detached:false,concurrency:3,attempted:new Set(),cooldowns:new Map()});
  assert.deepEqual(result.candidates.map(row=>row.address),['ac:bulk-0','ac:bulk-1','ac:bulk-21']);
  assert.equal(f.calls.length,3,'One failed-parent set, one shared AC page and one scoped child snapshot');
  assert.ok(f.calls.every(call=>call.name==='joppa_objects'&&!call.args.address));
  assert.ok(f.calls.some(call=>Array.isArray(call.args.parent)&&call.args.depth===1));
  config.priority_children={kind:'task',data:{stage:'land'}};
  const pendingPriority=await configuredSelection({config,root:f.root,tokenFile:config.token_file,rows:[],
    pool:{size:0,active:new Map()},detached:false,concurrency:3,attempted:new Set(),cooldowns:new Map()});
  assert.deepEqual(pendingPriority.candidates.map(row=>row.address),['ac:bulk-1','ac:bulk-0','ac:bulk-21']);
  assert.equal(f.calls.length,6,'A shared priority index retains the pending-delivery fields');
  assert.deepEqual([...f.objects.values()],before);
});
