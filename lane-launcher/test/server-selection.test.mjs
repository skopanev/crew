import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {nextTask, claimTask} from '../joppa.mjs';
import {nextConfiguredItem, flowSettings} from '../../planning-joppa/queue.mjs';
import {configuredSelection} from '../../planning-joppa/configured-selection.mjs';
import {normalizeSlots} from '../../planning-joppa/slots.mjs';
import {setup} from '../test-support/launcher.fixture.mjs';
import {packageFixture} from '../test-support/launcher-joppa.fixture.mjs';
import {dolberAvailability} from '../availability.mjs';

const native = f => ({...f.run.config, delivery: 'branch', urgent_tag: 'urgent',
  joppa: {...f.run.config.joppa, filter: {data: {stage: 'ready'}}, excludeTags: ['stuck']}});

test('Dolber selects its free-slot window with one list and no candidate detail reads', async t => {
  const f=await packageFixture(t);
  for(let index=3;index<=30;index++) {
    const task=structuredClone(f.objects.get('task:t1'));task.address='task:extra'+index;
    f.objects.set(task.address,task);f.queue.push(task.address);
  }
  f.objects.get('task:t2').blocked=true;
  const result=await nextTask(native(f),{freeSlots:5});
  assert.equal(result.candidates.length,5);
  assert.equal(result.candidate.id,'task:t1');
  assert.equal(f.calls.length,1);
  const call=f.calls[0];
  assert.equal(call.name,'joppa_objects');assert.equal(call.args.address,undefined);
  assert.equal(call.args.blocked,false);assert.equal(call.args.assignee,'');assert.equal(call.args.limit,5);
  assert.ok(result.candidates.every(row=>row.requirement===undefined&&row.repository==='app'));
});

test('the repair tier shares the normal Dolber query', async t => {
  const f=await packageFixture(t),task=f.objects.get('task:t2');
  Object.assign(task.document.data,{tags:['lander-red'],hold:'LANDER_RED',delivery:{state:'pending',branch:'saved'}});
  const config={...native(f),repairDelivery:{redTag:'lander-red',redData:{hold:'LANDER_RED'}}};
  assert.equal((await nextTask(config)).candidate.id,task.address);
  assert.equal(f.calls.length,1);
});

test('Dolber aggregate count shares urgent, repair, pending delivery and repository filters with selection', async t => {
  const f = await packageFixture(t);
  for (let index = 1; index <= 2; index++) f.objects.get(`task:t${index}`).document.data.repository = 'app';
  f.objects.get('task:t2').document.parent = 'ac:a1';
  Object.assign(f.objects.get('task:t2').document.data,
    {tags: ['lander-red'], hold: 'LANDER_RED', delivery: {state: 'pending', branch: 'repair'}});
  for (const [id, data, blocked] of [
    ['pending', {delivery: {state: 'pending'}}, false],
    ['foreign', {repository: 'other', tags: ['urgent']}, false],
    ['urgent', {tags: ['urgent']}, false],
    ['blocked', {tags: ['urgent']}, true],
  ]) {
    const task = structuredClone(f.objects.get('task:t1'));
    task.address = `task:${id}`; task.document.parent = 'ac:a2';
    Object.assign(task.document.data, data); task.blocked = blocked;
    f.objects.set(task.address, task); f.queue.push(task.address);
  }
  const config = {...native(f), taskFields: {repository: 'data:repository'},
    joppa: {...native(f).joppa, filter: {parent: 'ac:a1', depth: 1, data: {stage: 'ready'}}},
    repairDelivery: {redTag: 'lander-red', redData: {hold: 'LANDER_RED'}}};
  const counted = await dolberAvailability(config);
  assert.equal(counted.text, '3');
  const aggregates = f.calls.filter(call => call.name === 'joppa_objects');
  assert.equal(aggregates.length, 1);
  assert.equal(aggregates[0].args.count, true);
  assert.ok(!aggregates[0].args.fields && !aggregates[0].args.limit && !aggregates[0].args.address);
  const selected = await nextTask(config, {freeSlots: 10});
  assert.deepEqual(selected.candidates.map(row => row.id).sort(), ['task:t1', 'task:t2', 'task:urgent']);
});

test('planner selection defers admission, parent, child, and remote checks until preparation', async t => {
  const f=await packageFixture(t),module=path.join(f.root,'admission.mjs');
  fs.writeFileSync(module,'export function admission(){throw Error("selection must not call admission")};');
  const config={workspace:'fixture',url:f.run.config.joppa.url,workflow:'/tmp/workflow.yaml',urgent_tag:'urgent',
    selection:{kind:'ac'},admission_module:module,exclude_children:{kind:'task'},
    related:{parent:{kind:'req'}},wait_for_dependencies:true};
  assert.equal((await nextConfiguredItem(config,f.run.joppaWorker.tokenFile,undefined,undefined,{}, {freeSlots:2})).next.address,'ac:a1');
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].args.blocked,false);
});

test('Lander slots share discovery and read complete selected branch members', async t => {
  const f=await packageFixture(t);
  for(const [index,repository] of [[1,'back'],[2,'app']]) Object.assign(f.objects.get('task:t'+index).document.data,
    {repository,delivery:{state:'pending',branch:'branch'+index}});
  const config=normalizeSlots({workspace:'fixture',url:f.run.config.joppa.url,workflow:'/tmp/workflow.yaml',
    runs_folder:f.root,urgent_tag:'urgent',selection:{kind:'task',data:{delivery:{state:'pending'}}},
    slots:[{label:'back',data:{repository:'back'}},{label:'app',data:{repository:'app'}}],
    batch:{size:5,min_size:1,by:'data.repository',unit_field:'data.delivery.branch'}});
  const pool={size:0,active:new Map(),owns:()=>false};
  const result=await configuredSelection({config,root:f.root,tokenFile:f.run.joppaWorker.tokenFile,rows:[],pool,
    detached:false,concurrency:2,attempted:new Set(),cooldowns:new Map()});
  assert.equal(result.next.slot,'back');
  assert.equal(result.candidates.length,2);
  assert.equal(f.calls.filter(call=>!call.args.data_any?.['delivery.branch']).length,1);
  assert.equal(f.calls.filter(call=>call.args.data_any?.['delivery.branch']).length,2);
  assert.deepEqual(f.calls[0].args.data_any.repository,['back','app']);
});

test('the selected Task still refuses an unmet remote dependency before a claim write', async t => {
  const f=await packageFixture(t),task=f.objects.get('task:t1');
  task.document.data.tags=['urgent'];
  task.remote_links=[{workspace:'foreign',target:'ac:foreign',relation:'depends_on',blocking:true,revision:1,
    status:{access:true,present:true,satisfied:false,review_required:false,current_revision:1}}];
  const config=native(f),selected=await nextTask(config,{freeSlots:1});
  assert.equal(selected.candidate.id,task.address);
  f.run.config=config;f.run.tasks=selected.candidate.tasks;
  await assert.rejects(claimTask(f.run,f.persist,f.runId), error =>
    error.rejected === true && /DEPENDENCY_NOT_READY/.test(error.message));
  assert.equal(f.calls.some(call=>call.name==='joppa_batch'),false);
});

test('a planner without a workflow no longer has a legacy selection route',()=>{
  assert.throws(()=>flowSettings({}),/workflow must name/);
});

test('a held parent refuses only the selected Task before any claim write', async t=>{
  const f=await packageFixture(t);
  f.objects.get('task:t1').document.data.tags=['urgent'];
  f.objects.get('ac:a1').document.data.assignee='planner';
  const selected=await nextTask(native(f),{freeSlots:1});
  assert.equal(selected.candidate.id,'task:t1');
  assert.equal(f.calls.length,1);
  f.run.tasks=selected.candidate.tasks;
  await assert.rejects(claimTask(f.run,f.persist,f.runId),{code:'CONTEXT_NOT_READY'});
  assert.equal(f.calls.some(call=>call.name==='joppa_batch'),false);
  assert.equal(f.objects.get('task:t1').document.data.stage,'ready');
});

test('a fresh pass skips the attempted prefix and reads the next page', async t => {
  const f = await packageFixture(t);
  const config = {workspace: 'fixture', url: f.run.config.joppa.url, workflow: '/tmp/workflow.yaml',
    urgent_tag: 'urgent', selection: {kind: 'ac'}, mcp_command: f.mcpCommand};
  const attempted = new Set(), cursors = new Map();
  const select = () => configuredSelection({config, root: f.root, tokenFile: f.run.joppaWorker.tokenFile,
    rows: [], pool: {size: 0, active: new Map(), owns: () => false}, detached: false,
    concurrency: 1, attempted, cooldowns: new Map(), cursors});
  const first = await select();
  assert.equal(first.next.address, 'ac:a1');
  attempted.add(first.next.attemptKey);
  f.calls.length = 0;
  assert.equal((await select()).next.address, 'ac:a2');
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].args.cursor,undefined);
  assert.ok(f.calls[1].args.cursor);
});

for (const selector of ['Dolber', 'planner']) test(`${selector} recovers a changed cursor within one pass`, async t => {
  const f=await packageFixture(t), config=native(f);
  f.batch.rejectCursorOnce=true;
  const result=selector==='Dolber'
    ? await nextTask(config,{freeSlots:1,accept:row=>row.id!=='task:t1'})
    : await nextConfiguredItem({workspace:'fixture',url:config.joppa.url,workflow:'/tmp/workflow.yaml',
      selection:{kind:'ac'}},f.run.joppaWorker.tokenFile,undefined,row=>row.address==='ac:a1',{}, {freeSlots:1});
  assert.equal((result.candidate ?? result.next).id ?? result.next.address,selector==='Dolber'?'task:t2':'ac:a2');
  assert.equal(f.calls.length,3);
  assert.equal(f.calls[0].args.cursor,undefined);
  assert.ok(f.calls[1].args.cursor);
  assert.equal(f.calls[2].args.cursor,undefined);
});

test('a reserved prefix does not lose the remainder across fresh passes', async t=>{
  const f=await packageFixture(t),config=native(f);
  const folder=path.join(config.stateDir,'runs','held');fs.mkdirSync(folder,{recursive:true});
  fs.writeFileSync(path.join(folder,'launch.json'),JSON.stringify({tasks:[{address:'task:t1',revision:3}]}));
  let selected=await nextTask(config,{freeSlots:1});
  assert.equal(selected.candidate.id,'task:t2');
  f.calls.length=0;
  assert.equal((await nextTask(config,{freeSlots:0})).candidate,null);
  assert.equal(f.calls.length,0);
  selected=await nextTask(config,{freeSlots:1});
  assert.equal(selected.candidate.id,'task:t2');
  assert.equal(f.calls[0].args.cursor,undefined);
});

test('a refused first Task cannot starve later pages or create a claim',async t=>{
  const f=await packageFixture(t),config=native(f);
  f.objects.get('ac:a1').document.data.assignee='planner';
  const result=await nextTask(config,{freeSlots:1,accept:async candidate=>{
    try { await claimTask({...f.run,config,tasks:candidate.tasks},()=>assert.fail('preflight write'),f.runId,{preflight:true});return true; }
    catch(error){if(!error.rejected)throw error;return false;}
  }});
  assert.equal(result.candidate.id,'task:t2');
  assert.ok(f.calls.some(call=>call.args.cursor));
  assert.equal(f.calls.some(call=>call.name==='joppa_batch'),false);
});

test('a projected null body preserves a legacy contract repository',async t=>{
  const f=await packageFixture(t),task=f.objects.get('task:t1');
  task.document.data.contract=task.document.data.body;delete task.document.data.body;
  assert.equal((await nextTask(native(f),{freeSlots:1})).candidate.id,'task:t1');
});

test('a repair tier cannot select a foreign domain',async t=>{
  const f=await packageFixture(t),foreign=f.objects.get('task:t1');
  Object.assign(foreign.document.data,{tags:['lander-red'],hold:'LANDER_RED'});
  const config={...native(f),joppa:{...native(f).joppa,filter:{parent:'ac:a2',depth:1,data:{stage:'ready'}}},
    repairDelivery:{redTag:'lander-red',redData:{hold:'LANDER_RED'}}};
  assert.equal((await nextTask(config)).candidate.id,'task:t2');
  assert.equal(f.calls.length,1);
});

test('the data repository field reaches the dispatcher without a detail read', async t => {
  const f = await packageFixture(t), config = native(f);
  config.taskFields = {repository:'data:repository'};
  for (const address of f.queue) f.objects.get(address).document.data.repository = 'app';
  const result = await nextTask(config);
  assert.equal(result.candidate.repository, 'app');
  assert.ok(f.calls[0].args.fields.includes('data.repository'));
  assert.equal(f.calls.length, 1);
});

for (const role of ['writer','tasker','decider','ac-auditor','lander']) test(`${role} routes a preparation race to a successful skip`, () => {
  const file = fileURLToPath(new URL(`../../${role}/workflow.yaml`,import.meta.url));
  const result = spawnSync('medulla',['-w',file,'--graph'],{encoding:'utf8'});
  assert.equal(result.status,0,result.stdout+result.stderr);
  assert.match(result.stdout,/prepare -->\|SKIPPED\| __exit_ok__/);
});

test('the dispatcher skips a bad publication and starts a later Task in the same pass',async t=>{
  const f=await setup(t),task=f.joppa.objects.get('task:t1'),dependency=f.joppa.objects.get('task:t2');
  const later=structuredClone(task);later.address='task:t3';later.document.parent='ac:a2';
  f.joppa.objects.set(later.address,later);f.joppa.queue.push(later.address);
  dependency.document.data.stage='done';dependency.document.data.commit='invalid';
  task.document.links=[{relation:'depends_on',blocking:true,target:dependency.address}];
  const result=await f.run();
  assert.equal(result.code,0,result.stderr);
  assert.match(result.stdout,/SKIPPED task:t1: DEPENDENCY_INVALID/);
  assert.match(result.stdout,/started task:t3/);
  assert.equal(f.calls.some(call=>call.name==='joppa_batch'),false);
});

for(const reset of [false,true]) test(`slot pages share one pass cache across a busy prefix, reset=${reset}`,async t=>{
  const f=await packageFixture(t);
  for(const task of f.queue)f.objects.get(task).document.data.repository='back';
  for(let i=3;i<=102;i++){
    const task=structuredClone(f.objects.get('task:t1'));task.address='task:back'+i;
    f.objects.set(task.address,task);f.queue.push(task.address);
  }
  const task=structuredClone(f.objects.get('task:t1'));task.address='task:app';task.document.data.repository='app';
  f.objects.set(task.address,task);f.queue.push(task.address);
  f.batch.rejectCursorOnce=reset;
  const config=normalizeSlots({workspace:'fixture',url:f.run.config.joppa.url,workflow:'/tmp/workflow.yaml',
    runs_folder:f.root,selection:{kind:'task'},slots:[{label:'back',data:{repository:'back'}},{label:'app',data:{repository:'app'}}]});
  const result=await configuredSelection({config,root:f.root,tokenFile:f.run.joppaWorker.tokenFile,rows:[],
    pool:{size:0,active:new Map(),owns:address=>f.objects.get(address).document.data.repository==='back'},
    detached:false,concurrency:2,attempted:new Set(),cooldowns:new Map()});
  assert.equal(result.next.address,'task:app');assert.equal(result.next.slot,'app');
  assert.equal(f.calls.length,reset?4:2);
  assert.equal(f.calls[0].args.cursor,undefined);
});
