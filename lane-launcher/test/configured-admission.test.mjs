import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {plannerFixture, planner, watch, pause} from '../test-support/config-reload.fixture.mjs';
import {admissionAllowed, admissionForItem} from '../../planning-joppa/configured-admission.mjs';
import {configuredSelection} from '../../planning-joppa/configured-selection.mjs';
import {nextConfiguredItem, flowSettings} from '../../planning-joppa/queue.mjs';
import {plannerRows} from '../../planning-joppa/run-rows.mjs';

// Admission loads each module by its content digest.
const loaded = file => import(file + '?sha256=' + createHash('sha256').update(fs.readFileSync(file)).digest('hex'));

async function fixture(t) {
  const f = await plannerFixture(t);
  const workflow = path.join(f.root, 'workflow.yaml'); fs.writeFileSync(workflow, 'nodes: {}\n');
  let count = 0;
  const module = body => {
    const file = path.join(f.root, `admission-${count++}.mjs`);
    fs.writeFileSync(file, body);
    return file;
  };
  const config = {...f.config, workflow, selection: {kind: 'ac'}, publication: {file: 'operations.json'}};
  return {...f, config, module};
}

test('the configured module uses only scoped reads and cannot mutate selection inputs', async t => {
  const f = await fixture(t), row = {address: 'ac:a1', revision: 3};
  const config = {...f.config, admission_module: f.module(`export async function admission(row, profile, read) {
    row.address='changed'; profile.selection.kind='changed';
    return (await read('joppa_objects',{address:'ac:a1',workspace:'foreign'})).allowed;
  }`)};
  const calls = [], read = async (tool, args) => {calls.push({tool, args}); return {allowed: false};};
  assert.equal(await admissionAllowed(row, config, read), false);
  assert.equal(row.address, 'ac:a1'); assert.equal(config.selection.kind, 'ac');
  assert.deepEqual(calls, [{tool: 'joppa_objects', args: {address: 'ac:a1', workspace: 'fixture'}}]);
  for (const [body, error] of [
    ['export const other=1;', /export admission/],
    ['export const admission=()=>"yes";', /boolean/],
    ['export const admission=()=>{throw Error("unavailable")};', /unavailable/],
    ['export const admission=(row,profile,read)=>read("joppa_batch",{});', /does not permit/],
  ]) await assert.rejects(admissionAllowed(row, {...config, admission_module: f.module(body)}, read), error);
  assert.throws(() => flowSettings({...config, admission_module: 'relative.mjs'}), /absolute module/);
  assert.throws(() => flowSettings({...config, admission_module: path.join(f.root, 'missing.mjs')}), /absolute module/);
});

test('effective profiles retain their identity and defer admission until preparation', async t => {
  const f = await fixture(t);
  f.queue.push('task:t1', 'task:t2');
  const config = {...f.config, admission_module: f.module(`export const admission=(row,profile)=>
    profile.selection.kind==='ac' && row.address==='ac:a2';`), inputs: [
    {selection: {kind: 'task'}}, {selection: {kind: 'ac'}}]};
  const stats = {}, result = await nextConfiguredItem(config, config.token_file, undefined, undefined, stats);
  assert.equal(result.next.address, 'task:t1'); assert.equal(result.next.input, 0);
  assert.equal(result.filtered, 0);
  assert.deepEqual(stats, {});
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls.some(call => call.name === 'joppa_batch'), false);
  assert.equal(await admissionForItem(config, config.token_file, 'ac:a2', 1), true);
  assert.equal(await admissionForItem(config, config.token_file, 'task:t1', 0), false);
});

test('batch selection defers member admission to preparation', async t => {
  const f = await fixture(t);
  const config = {...f.config, batch: {size: 2, min_size: 2},
    admission_module: f.module('export const admission=row=>row.address==="ac:a2";')};
  assert.equal((await nextConfiguredItem(config, config.token_file)).next.address, 'ac:a1');
  assert.equal(await admissionForItem(config, config.token_file, 'ac:a1'), false);
  assert.equal(await admissionForItem(config, config.token_file, 'ac:a2'), true);
});

test('the reader identity is stable within a pass and fresh across passes or workspaces', async t => {
  const f = await fixture(t);
  const module = f.module('export const seen=[]; export const admission=(row,profile,read)=>{seen.push(read);return row.address==="ac:a2";};');
  const config = {...f.config, admission_module: module};
  const {seen} = await loaded(module);
  const read = async () => ({}), row = {address: 'ac:a2'};
  await admissionAllowed(row, config, read);
  await admissionAllowed(row, config, read);
  await admissionAllowed(row, {...config, workspace: 'other'}, read);
  assert.equal(seen[0], seen[1]);
  assert.notEqual(seen[0], seen[2]);
  await admissionForItem(config, config.token_file, 'ac:a2');
  await admissionForItem(config, config.token_file, 'ac:a2');
  assert.notEqual(seen[3], seen[4], 'Separate direct checks do not share a pass');
});

test('automatic and explicit dispatchers refuse admission before any process starts', async t => {
  for (const explicit of [false, true]) {
    const f = await fixture(t);
    f.write({...f.config, admission_module: f.module('export const admission=()=>false;')});
    const run = watch(t, planner, ['--config', f.configFile, '--once', ...(explicit ? ['--item-id', 'ac:a1'] : [])], f.env);
    assert.equal(await new Promise(resolve => run.child.once('close', resolve)), 0, run.output());
    assert.equal(f.passes().length, 0);
    assert.equal(plannerRows(f.config.runs_folder).length, 0);
    assert.equal(f.calls.some(call => call.name === 'joppa_batch'), false);
  }
});

test('the direct flow launcher refuses admission before Medulla and performs no candidate scan', async t => {
  const f = await fixture(t);
  f.write({...f.config, admission_module: f.module('export const admission=()=>false;')});
  const medulla = path.join(f.root, 'medulla'); fs.writeFileSync(medulla, '#!/bin/sh\nexit 0\n', {mode: 0o755});
  const env = {...f.env, MEDULLA_BIN: medulla}; delete env.PLANNING_JOPPA_HANDOFF_DIGEST;
  const script = fileURLToPath(new URL('../../planning-joppa/launch.py', import.meta.url));
  const child = spawn('python3', [script, '--config', f.configFile, '--item-id', 'ac:a1'], {env});
  let output = ''; child.stdout.on('data', value => output += value); child.stderr.on('data', value => output += value);
  assert.equal(await new Promise(resolve => child.once('close', resolve)), 0, output);
  assert.match(output, /SKIPPED: configured admission refused/);
  assert.ok(f.calls.some(call => call.args.address === 'ac:a1'));
  assert.equal(f.calls.some(call => call.name === 'joppa_objects' && !call.args.address), false);
  assert.equal(fs.existsSync(f.config.runs_folder), false);
  assert.equal(f.calls.some(call => call.name === 'joppa_batch'), false);
});

test('retry always keeps repeated admission refusals inside the dashboard', async t => {
  const f = await fixture(t);
  f.write({...f.config, retry:'always', admission_module:f.module('export const admission=()=>false;')});
  const run = f.start();
  try {
    await run.until(() => f.calls.filter(call => call.name === 'joppa_objects' && !call.args.address && call.args.kind === 'ac').length >= 2);
    await pause(1100);
    assert.equal(f.passes().length,0);
    assert.equal(fs.existsSync(f.config.runs_folder) ? fs.readdirSync(f.config.runs_folder).filter(name => fs.statSync(path.join(f.config.runs_folder,name)).isDirectory()).length : 0,0);
    assert.equal(plannerRows(f.config.runs_folder).length,0);
    assert.equal(f.calls.some(call => call.name === 'joppa_batch'),false);
    assert.equal(f.calls.some(call=>call.args.address),false,'Admission refusal does not fetch full candidate details');
    assert.doesNotMatch(run.output(),/Planning exited|CLAIM_UNCERTAIN/);
  } finally {await run.stop();}
});

test('a refused first profile does not starve a ready second profile', async t => {
  const f = await fixture(t);
  f.queue.push('task:t1');
  const config={...f.config, admission_module:f.module("export const admission=row=>row.address==='ac:a1';"),
    inputs:[{selection:{kind:'task'}},{selection:{kind:'ac'}}]};
  const result=await configuredSelection({config,root:f.config.runs_folder,tokenFile:config.token_file,
    rows:[],pool:{size:0,active:new Map(),owns:()=>false},detached:false,concurrency:1,
    attempted:new Set(),cooldowns:new Map()});
  assert.equal(result.next.address,'ac:a1');
  assert.equal(result.next.input,1);
  assert.equal(result.stats.skipped,1);
  assert.equal(fs.existsSync(f.config.runs_folder),false);
});

test('configured selection uses one reader per pass without implicit candidate details',async t=>{
  const f=await fixture(t),module=f.module('export const seen=[];export const admission=(row,profile,read)=>{seen.push(read);return true;};');
  const config={...f.config,admission_module:module,inputs:[
    {slot:'first',selection:{kind:'ac',data:{stage:'first'}}},
    {slot:'second',selection:{kind:'ac',data:{stage:'second'}}}]};
  // The fixture uses explicit stages to give each slot one candidate.
  f.objects.get('ac:a1').document.data.stage='first';f.objects.get('ac:a2').document.data.stage='second';
  const {seen}=await loaded(module);
  const select=()=>configuredSelection({config,root:f.root,tokenFile:config.token_file,rows:[],
    pool:{size:0,active:new Map(),owns:()=>false},detached:false,concurrency:2,
    attempted:new Set(),cooldowns:new Map()});
  assert.equal((await select()).candidates.length,2);
  assert.equal(seen.length,2);assert.equal(seen[0],seen[1]);
  assert.equal(f.calls.length,2);assert.ok(f.calls.every(call=>call.name==='joppa_objects'&&!call.args.address));
  assert.equal((await select()).candidates.length,2);
  assert.equal(seen.length,4);assert.equal(seen[2],seen[3]);assert.notEqual(seen[0],seen[2]);
  assert.equal(f.calls.length,4);
});

test('excluded children prevent repeat selection and become eligible when only the child changes', async t => {
  const f = await fixture(t);
  f.queue.push('task:t1');
  f.objects.get('task:t1').document.data.stage = 'to_implement';
  const config = {...f.config, retry:'always', exclude_children:{kind:'task',data:{stage:'to_implement'}}};
  const select = () => configuredSelection({config,root:f.root,tokenFile:config.token_file,rows:[],
    pool:{size:0,active:new Map(),owns:()=>false},detached:false,concurrency:1,
    attempted:new Set(),cooldowns:new Map()});
  for (let tick = 0; tick < 3; tick++) {
    const result = await select();
    assert.equal(result.next.address,'ac:a2');
    assert.equal(result.filtered,1);
  }
  assert.equal(f.objects.get('ac:a1').current_revision,3);
  assert.equal(f.calls.some(call=>call.args.parent==='ac:a1'),false);
  assert.ok(f.calls.every(call=>call.name==='joppa_objects'&&!call.args.address));
  f.objects.get('task:t1').document.data.stage='done';
  assert.equal((await select()).next.address,'ac:a1','A child change does not need a parent revision change');
});

test('child filters page past pending exceptions and do not inherit a repository slot filter', async t => {
  const f = await fixture(t);
  Object.assign(f.objects.get('ac:a1').document.data,{repository:'alpha'});
  Object.assign(f.objects.get('ac:a2').document.data,{repository:'beta'});
  for(let index=0;index<126;index++){
    const address=`task:child-${index}`,node=structuredClone(f.objects.get('task:t1'));
    node.address=address;
    node.document.data={stage:'to_review',tags:['lander-red'],delivery:{state:'pending'}};
    if(index===125)node.document.data.assignee='working-lane';
    f.objects.set(address,node);f.queue.push(address);
  }
  const config={...f.config,inputs:[{slot:'A',selection:{kind:'ac',data:{repository:'alpha'}}},
    {slot:'B',selection:{kind:'ac',data:{repository:'beta'}}}],exclude_children:[
      {kind:'task',data:{stage:'to_implement'}},
      {kind:'task',data:{stage:'to_review'},except_pending_tag:'lander-red'}]};
  const select=()=>configuredSelection({config,root:f.root,tokenFile:config.token_file,rows:[],
    pool:{size:0,active:new Map(),owns:()=>false},detached:false,concurrency:2,
    attempted:new Set(),cooldowns:new Map()});
  assert.deepEqual((await select()).candidates.map(row=>row.address),['ac:a2']);
  const children=f.calls.filter(call=>call.args.tiers?.some(tier=>tier.kind==='task'));
  assert.equal(children.length,2);
  assert.ok(children.some(call=>call.args.cursor==='100'));
  assert.equal(f.calls.some(call=>call.args.parent==='ac:a1'),false);
  assert.ok(children.every(call=>!call.args.data_any?.repository&&!call.args.data?.repository));
  delete f.objects.get('task:child-125').document.data.assignee;
  assert.deepEqual((await select()).candidates.map(row=>row.address),['ac:a1','ac:a2']);
});
