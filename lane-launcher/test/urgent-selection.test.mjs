import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {selectionQuery} from '../../planning-joppa/urgent.mjs';
import {normalizeSlots} from '../../planning-joppa/slots.mjs';
import {nextConfiguredItem} from '../../planning-joppa/queue.mjs';
import {admissionAllowed} from '../../planning-joppa/configured-admission.mjs';
import {nextTask} from '../joppa.mjs';
import {filteredTasks, taskCandidate} from '../task-filter.mjs';
import {packageFixture} from '../test-support/launcher-joppa.fixture.mjs';

const queries = f => f.calls.filter(call => call.name === 'joppa_objects' && !call.args.address);
const selections = f => queries(f).filter(call => call.args.tiers && !call.args.data?.delivery);
const token = f => f.run.config.joppa.workers[0].tokenFile;

for (const [name, stage] of [['Decider', 'to_decide'], ['Auditor', 'to_audit'], ['Writer', 'to_prepare'], ['Tasker', 'to_task'], ['Lander', 'pending']]) {
  test(name + ' uses one tiered call for urgent or normal work and preserves the unconfigured result', async t => {
    const f = await packageFixture(t), kind = name === 'Lander' ? 'task' : 'ac';
    const first = f.objects.get(kind + ':' + (kind === 'task' ? 't1' : 'a1'));
    const second = f.objects.get(kind + ':' + (kind === 'task' ? 't2' : 'a2'));
    first.document.parent = kind === 'task' ? 'ac:outside' : 'req:outside';
    Object.assign(first.document.data, {stage, tags: ['dispatch-now', 'keep']});
    second.document.data.stage = stage;
    const config = {workspace: 'fixture', url: f.run.config.joppa.url, token_file: token(f), workflow: '/tmp/workflow.yaml',
      selection: {kind, parent: second.document.parent, depth: 1, data: {stage}}, exclude_tags: ['stopped', 'gap']};
    assert.equal(normalizeSlots(config), config);
    const normal = await nextConfiguredItem(config, token(f));
    assert.equal(normal.next.address, second.address);
    f.calls.length = 0;
    const enabled = {...config, urgent_tag: 'dispatch-now'};
    assert.equal((await nextConfiguredItem(enabled, token(f))).next.address, first.address);
    assert.equal(queries(f).length, 1);
    const query = queries(f)[0].args;
    assert.equal(query.limit, 1); assert.equal(query.assignee, ''); assert.equal(query.cursor, undefined);
    assert.deepEqual(query.tiers, [{data_any: {tags: ['dispatch-now']}}, {parent: second.document.parent, depth: 1}]);
    assert.deepEqual(query.data_none.tags, config.exclude_tags);
    first.document.data.tags.push('stopped'); f.calls.length = 0;
    assert.equal((await nextConfiguredItem(enabled, token(f))).next.address, second.address);
    assert.equal(queries(f).length, 1, 'the normal fallback is part of the same server call');
    assert.deepEqual(await nextConfiguredItem(config, token(f)), normal);
  });
}

test('Writer takes both stages in one call and urgent selection does not duplicate slots', async t => {
  const f = await packageFixture(t);
  f.objects.get('ac:a1').document.data.stage = 'to_prepare';
  Object.assign(f.objects.get('ac:a2').document.data, {stage: 'to_task', tags: ['dispatch-now']});
  const config = {workspace: 'fixture', url: f.run.config.joppa.url, token_file: token(f), workflow: '/tmp/workflow.yaml',
    urgent_tag: 'dispatch-now', selection: {kind: 'ac'}, inputs: ['to_prepare', 'to_task'].map(stage => ({selection: {kind: 'ac', data: {stage}}}))};
  assert.equal((await nextConfiguredItem(config, token(f))).next.address, 'ac:a2');
  assert.equal(queries(f).length, 1);
  assert.deepEqual(queries(f)[0].args.data.stage, ['to_prepare', 'to_task']);
  const {inputs, ...single} = config;
  const slotted = normalizeSlots({...single, slots: [{label: 'app', data: {repository: 'app'}}, {label: 'back', data: {repository: 'back'}}]});
  assert.equal(slotted.inputs.length, 2);
  const {urgent_tag, ...plain} = config;
  assert.equal(normalizeSlots(plain), plain);
  assert.equal(plain.inputs.length, 2);
});

const dolber = f => ({...f.run.config, delivery: 'branch', urgent_tag: 'dispatch-now',
  joppa: {...f.run.config.joppa, order: ['dependents desc', 'data.priority asc', 'age asc'],
    filter: {parent: 'ac:a1', depth: 1, data: {stage: 'ready'}}, excludeTags: ['stopped', 'red', 'gap']}});

test('Dolber excludes pending and every excluded tag on the server before its limit 1', async t => {
  const f = await packageFixture(t), second = f.objects.get('task:t2');
  Object.assign(second.document.data, {tags: ['dispatch-now'], delivery: {state: 'pending'}});
  const third = structuredClone(second); third.address = 'task:t3'; delete third.document.data.delivery;
  f.objects.set(third.address, third); f.queue.push(third.address);
  assert.equal((await nextTask(dolber(f))).candidate.id, 'task:t3');
  assert.equal(selections(f).length, 1); assert.equal(queries(f).length, 1);
  const query = selections(f)[0].args;
  assert.deepEqual(query.data_none, {'delivery.state': ['pending'], tags: ['stopped', 'red', 'gap']});
  assert.equal(query.limit, 1); assert.equal(query.blocked, undefined);
  third.document.data.tags.push('gap'); f.calls.length = 0;
  assert.equal((await nextTask(dolber(f))).candidate.id, 'task:t1');
  assert.equal(queries(f).length, 1);
  f.calls.length = 0;
  const {urgent_tag, ...plain} = dolber(f);
  assert.equal((await nextTask(plain)).candidate.id, 'task:t1');
  assert.equal(selections(f).length, 0);
});

test('Dolber keeps the per-candidate dependency check and DEPENDENCY_REPLAN without a blocked filter', async t => {
  const f = await packageFixture(t), task = f.objects.get('task:t2'); task.document.data.tags = ['dispatch-now'];
  const gone = structuredClone(task); gone.address = 'task:gone'; gone.document.present = false;
  f.objects.set(gone.address, gone); f.queue.push(gone.address);
  task.document.links = [{relation: 'depends_on', blocking: true, target: gone.address}];
  const result = await nextTask({...dolber(f), launchLanes: false});
  assert.equal(result.candidate, null);
  assert.equal(result.selectionIssues[0]?.code, 'DEPENDENCY_REPLAN');
  assert.equal(selections(f).length, 1);
  assert.equal(selections(f)[0].args.blocked, undefined);
});

test('the claim keeps an urgent revision outside the normal scope without another selection query', async t => {
  const f = await packageFixture(t), task = f.objects.get('task:t2'); task.document.data.tags = ['dispatch-now'];
  const matches = await filteredTasks(dolber(f), () => {throw Error('Unexpected selection read');}, [task.address], [task]);
  assert.equal(matches.get(task.address), task.current_revision);
});

test('the single Task lookup projects covered criteria and repair markers', async () => {
  const calls = [];
  await taskCandidate({urgent_tag: 'dispatch-now', joppa: {filter: {data: {stage: 'ready'}}, coversReference: 'covers', excludeTags: ['stopped']},
    repairDelivery: {redTag: 'integration-red', redData: {hold: 'RED'}}}, async (tool, args) => {
    calls.push({tool, args}); return tool === 'joppa_tree' ? {schema: {types: {work: {role: 'task'}}}} : {items: []};
  });
  const query = calls.find(call => call.tool === 'joppa_objects').args;
  for (const field of ['data.covers', 'data.tags', 'data.hold']) assert.ok(query.fields.includes(field), field);
  assert.equal(query.limit, 1);
});

test('Tasker admission receives the actual urgent flag from either a list row or a current object', async t => {
  const f = await packageFixture(t), file = path.join(f.root, 'admission.mjs');
  fs.writeFileSync(file, 'export async function admission(row, config) {return config.urgent === true;}');
  const config = {workspace: 'fixture', urgent_tag: 'dispatch-now', admission_module: file};
  for (const row of [{'data.tags': ['dispatch-now']}, {document: {data: {tags: ['dispatch-now']}}}])
    assert.equal(await admissionAllowed(row, config, () => null), true);
  assert.equal(await admissionAllowed({'data.tags': []}, config, () => null), false);
});

test('Lander reads one batch and sends urgent rows alone without changing the normal minimum', async t => {
  const f = await packageFixture(t); f.queue.length = 0;
  for (let i = 1; i <= 6; i++) {
    const task = structuredClone(f.objects.get('task:t1')); task.address = 'task:b' + i;
    Object.assign(task.document.data, {stage: 'pending', repository: 'app', delivery: {state: 'pending', branch: 'b' + i},
      tags: i > 4 ? ['dispatch-now'] : []});
    f.objects.set(task.address, task); f.queue.push(task.address);
  }
  const config = {workspace: 'fixture', url: f.run.config.joppa.url, token_file: token(f), workflow: '/tmp/workflow.yaml', urgent_tag: 'dispatch-now',
    selection: {kind: 'task', data: {repository: 'app', delivery: {state: 'pending'}}},
    exclude_tags: ['red', 'stopped'], batch: {size: 5, min_size: 5, by: 'data.repository', unit_field: 'data.delivery.branch'}};
  assert.equal((await nextConfiguredItem(config, token(f))).next.address, 'task:b5');
  assert.equal(queries(f).length, 1); assert.equal(queries(f)[0].args.limit, 5);
  for (let i = 5; i <= 6; i++) f.objects.get('task:b' + i).document.data.tags = [];
  f.calls.length = 0;
  assert.ok((await nextConfiguredItem(config, token(f))).next);
  assert.equal(queries(f).length, 1); assert.equal(config.batch.min_size, 5);
});

test('Python selection uses one tiers query and preserves urgent batch rules through preparation', () => {
  const runtime = new URL('../../planning-joppa/', import.meta.url).pathname;
  const script = `import json,sys
sys.path[:0]=[${JSON.stringify(runtime)},${JSON.stringify(new URL('../../planning/', import.meta.url).pathname)}]
from flow_context import selection_rows,contains
from flow_batch import select,ready,ordered
calls=[]
class API:
 def call(self,tool,args):
  calls.append(args)
  return {'items':[{'address':'task:u','data.tags':['dispatch-now'],'data.delivery':{'branch':'u'}},
                   {'address':'task:n','data.tags':[],'data.delivery':{'branch':'n'}}], 'next_cursor':'do-not-read'}
config={'workspace':'fixture','urgent_tag':'dispatch-now','selection':{'kind':'task','parent':'domain:wallet','depth':5},
        'exclude_tags':['red','stopped'],'batch':{'size':5,'min_size':5,'unit_field':'data.delivery.branch'}}
rows=list(selection_rows(API(),config,['revision','data.tags']))
packed=select(config['batch'],rows,config['urgent_tag'])
assert len(calls)==1 and calls[0]['limit']==5 and calls[0]['tiers'][1]=={'parent':'domain:wallet','depth':5}
assert [row['address'] for row in packed]==['task:u'] and ready(config['batch'],packed,config['urgent_tag'])
assert not ready(config['batch'],rows[1:],config['urgent_tag'])
assert contains({'stage':'to_task'},{'stage':['to_prepare','to_task']},True)
assert not contains({'stage':'to_task'},{'stage':['to_prepare','to_task']})
print(json.dumps({'calls':len(calls),'packed':[row['address'] for row in packed]}))`;
  assert.deepEqual(JSON.parse(execFileSync('python3', ['-I', '-c', script], {encoding: 'utf8'})), {calls: 1, packed: ['task:u']});
});

test('Python launch merges compatible Writer stages only when urgent_tag is configured', async t => {
  const f = await packageFixture(t), workflow = path.join(f.root, 'workflow.yaml'); fs.writeFileSync(workflow, 'vars: {}\n');
  const raw = {workspace: 'fixture', url: 'https://example.invalid/mcp', token_file: '/fixture-key',
    runs_folder: f.root, workflow, urgent_tag: 'dispatch-now', publication: {file: 'draft.json'},
    inputs: ['to_prepare', 'to_task'].map(stage => ({selection: {kind: 'ac', parent: 'domain:wallet', depth: 4, data: {stage}}}))};
  const expected = normalizeSlots(raw).selection;
  const script = `import json,sys
sys.path[:0]=[${JSON.stringify(new URL('../../planning-joppa/', import.meta.url).pathname)},${JSON.stringify(new URL('../../planning/', import.meta.url).pathname)}]
from flow_launch import configuration
raw=json.loads(${JSON.stringify(JSON.stringify(raw))})
merged=configuration('fixture',json.dumps(raw),0)
assert 'inputs' not in merged
expected=json.loads(${JSON.stringify(JSON.stringify(expected))})
assert merged['selection']==expected
raw.pop('urgent_tag')
plain=configuration('fixture',json.dumps(raw),1)
assert plain['selection']['data']['stage']=='to_task'
print(json.dumps(merged['selection']))`;
  assert.deepEqual(JSON.parse(execFileSync('python3', ['-I', '-c', script], {encoding: 'utf8'})), expected);
});

test('Python preparation packs only urgent rows and keeps the ordinary batch minimum', () => {
  const script = `import json,sys,copy
sys.path[:0]=[${JSON.stringify(new URL('../../planning-joppa/', import.meta.url).pathname)},${JSON.stringify(new URL('../../planning/', import.meta.url).pathname)}]
from flow_context import load
from flow_batch import ready
nodes={}
for i in range(5):
 address='task:b'+str(i)
 nodes[address]={'address':address,'kind':'task','current_revision':3,'historical':False,
  'document':{'parent':'ac:a','present':True,'data':{'title':address,'repository':'app','stage':'pending',
   'tags':['dispatch-now'] if i<2 else [],'delivery':{'state':'pending','branch':str(i)}}}}
class API:
 def __init__(self):self.lists=[]
 def call(self,tool,args):
  if tool=='joppa_tree':return {'schema':{'types':{'task':{}}}}
  if tool=='joppa_help':return {}
  if args.get('address'):return copy.deepcopy(nodes[args['address']])
  self.lists.append(args)
  return {'items':[{'address':n['address'],'revision':3,'data.tags':n['document']['data']['tags'],
    'data.repository':'app','data.delivery':n['document']['data']['delivery']} for n in nodes.values()][:args['limit']]}
config={'workspace':'fixture','urgent_tag':'dispatch-now','selection':{'kind':'task','data':{'stage':'pending'}},
 'exclude_tags':['red','stopped'],'batch':{'size':5,'min_size':5,'by':'data.repository','unit_field':'data.delivery.branch'}}
api=API(); urgent=load(api,config,'task:b0')
assert [n['address'] for n in urgent['items']]==['task:b0','task:b1']
assert ready(config['batch'],urgent['items'],config['urgent_tag'])
assert len(api.lists)==1 and api.lists[0]['limit']==5
for node in nodes.values():node['document']['data']['tags']=[]
api=API(); normal=load(api,config,'task:b0')
assert len(normal['items'])==5 and len(api.lists)==1
nodes.pop('task:b4')
try: load(API(),config,'task:b0')
except ValueError as error: assert 'batch waits' in str(error)
else: raise AssertionError('An ordinary batch below the minimum started')
print(json.dumps({'urgent':len(urgent['items']),'normal':len(normal['items'])}))`;
  assert.deepEqual(JSON.parse(execFileSync('python3', ['-I', '-c', script], {encoding: 'utf8'})), {urgent: 2, normal: 5});
});

test('tiers preserve an explicit root depth and omit empty exclusion filters', () => {
  const query = selectionQuery({urgent_tag: 'dispatch-now'}, {kind: 'ac', parent: '*', depth: 4}, {fields: ['revision']});
  assert.deepEqual(query.tiers[1], {parent: '*', depth: 4});
  assert.equal(Object.hasOwn(query, 'data_none'), false);
});
