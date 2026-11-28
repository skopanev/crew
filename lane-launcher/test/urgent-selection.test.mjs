import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {urgentMatches, selectionQuery, selectionPages} from '../../planning-joppa/urgent.mjs';
import {normalizeSlots} from '../../planning-joppa/slots.mjs';
import {nextConfiguredItem} from '../../planning-joppa/queue.mjs';
import {admissionAllowed} from '../../planning-joppa/configured-admission.mjs';
import {nextTask} from '../joppa.mjs';
import {passReader} from '../joppa-selection.mjs';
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
  assert.deepEqual(queries(f)[0].args.data_any.stage, ['to_prepare', 'to_task']);
  assert.equal(Object.hasOwn(queries(f)[0].args.data, 'stage'), false);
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
  assert.equal(query.limit, 1); assert.equal(query.blocked, false);
  third.document.data.tags.push('gap'); f.calls.length = 0;
  assert.equal((await nextTask(dolber(f))).candidate.id, 'task:t1');
  assert.equal(queries(f).length, 1);
  f.calls.length = 0;
  const {urgent_tag, ...plain} = dolber(f);
  assert.equal((await nextTask(plain)).candidate.id, 'task:t1');
  assert.equal(selections(f).length, 0);
});

test('Dolber keeps the per-candidate dependency check and DEPENDENCY_REPLAN with archived blockers visible', async t => {
  const f = await packageFixture(t), task = f.objects.get('task:t2'); task.document.data.tags = ['dispatch-now'];
  const gone = structuredClone(task); gone.address = 'task:gone'; gone.document.present = false;
  f.objects.set(gone.address, gone); f.queue.push(gone.address);
  task.document.links = [{relation: 'depends_on', blocking: true, target: gone.address}];
  const result = await nextTask({...dolber(f), launchLanes: false});
  assert.equal(result.candidate.id, 'task:t1');
  assert.equal(result.selectionIssues[0]?.code, 'DEPENDENCY_REPLAN');
  assert.equal(selections(f).length, 2);
  assert.ok(selections(f).every(call => call.args.blocked === false));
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
  assert.equal(queries(f).length, 2); assert.equal(queries(f)[0].args.limit, 1);
  for (let i = 5; i <= 6; i++) f.objects.get('task:b' + i).document.data.tags = [];
  f.calls.length = 0;
  assert.ok((await nextConfiguredItem(config, token(f))).next);
  assert.equal(new Set((await nextConfiguredItem(config, token(f))).queue.map(([, unit]) => unit)).size, 5); assert.equal(config.batch.min_size, 5);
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
  return {'items':[{'address':'task:u','revision':1,'data.tags':['dispatch-now'],'data.delivery':{'branch':'u'}},
                   {'address':'task:n','revision':1,'data.tags':[],'data.delivery':{'branch':'n'}}], 'next_cursor':None}
config={'workspace':'fixture','urgent_tag':'dispatch-now','selection':{'kind':'task','parent':'domain:wallet','depth':5},
        'exclude_tags':['red','stopped'],'batch':{'size':5,'min_size':5,'unit_field':'data.delivery.branch'}}
rows=list(selection_rows(API(),config,['revision','data.tags']))
packed=select(config['batch'],rows,config['urgent_tag'])
assert len(calls)==1 and calls[0]['limit']==1 and calls[0]['tiers'][1]=={'parent':'domain:wallet','depth':5}
assert [row['address'] for row in packed]==['task:u'] and ready(config['batch'],packed,config['urgent_tag'])
assert not ready(config['batch'],rows[1:],config['urgent_tag'])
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
  rows=[{'address':n['address'],'revision':3,'data.tags':n['document']['data']['tags'],
    'data.repository':'app','data.delivery':n['document']['data']['delivery']} for n in nodes.values()]
  start=int(args.get('cursor',0));stop=start+args['limit']
  return {'items':rows[start:stop],**({'next_cursor':str(stop)} if stop<len(rows) else {})}
config={'workspace':'fixture','urgent_tag':'dispatch-now','selection':{'kind':'task','data':{'stage':'pending'}},
 'exclude_tags':['red','stopped'],'batch':{'size':5,'min_size':5,'by':'data.repository','unit_field':'data.delivery.branch'}}
api=API(); urgent=load(api,config,'task:b0')
assert [n['address'] for n in urgent['items']]==['task:b0','task:b1']
assert ready(config['batch'],urgent['items'],config['urgent_tag'])
assert api.lists[0]['limit']==25
for node in nodes.values():node['document']['data']['tags']=[]
api=API(); normal=load(api,config,'task:b0')
assert len(normal['items'])==5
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


test('Writer orders stage tiers before age and Auditor keeps its configured status ranks', async t => {
  const f = await packageFixture(t);
  f.objects.get('ac:a1').document.data.stage = 'to_task';
  f.objects.get('ac:a2').document.data.stage = 'to_prepare';
  const config = {workspace: 'fixture', url: f.run.config.joppa.url, workflow: '/tmp/workflow.yaml', urgent_tag: 'dispatch-now',
    inputs: ['to_prepare', 'to_task'].map(stage => ({selection: {kind: 'ac', data: {stage}}}))};
  assert.equal((await nextConfiguredItem(config, token(f))).next.address, 'ac:a2');
  assert.deepEqual(queries(f)[0].args.tiers.map(tier => tier.data.stage), ['to_prepare', 'to_task', 'to_prepare', 'to_task']);
  f.calls.length = 0;
  f.objects.get('ac:a1').status.tone = 'orange';
  f.objects.get('ac:a2').status.tone = 'blue';
  const {inputs, ...base} = config;
  const auditor = {...base, selection: {kind: 'ac'}, order: [{field: 'status', direction: 'asc', values: ['blue', 'orange', 'green']}]};
  assert.equal((await nextConfiguredItem(auditor, token(f))).next.address, 'ac:a2');
});

test('selection starts at free slots and continues after client guards reject every row', async t => {
  const f = await packageFixture(t), first = f.objects.get('ac:a1');
  for (let i = 3; i <= 9; i++) {const row = structuredClone(first); row.address = 'ac:a' + i; f.objects.set(row.address, row);}
  const config = {workspace: 'fixture', url: f.run.config.joppa.url, workflow: '/tmp/workflow.yaml', urgent_tag: 'dispatch-now', selection: {kind: 'ac'}};
  const result = await nextConfiguredItem(config, token(f), undefined, () => true, {}, {freeSlots: 2});
  assert.equal(result.next, null);
  assert.equal(result.exhausted, true);
  assert.deepEqual(queries(f).map(call => [call.args.limit, call.args.cursor]), [[2, undefined], [25, '2']]);
  f.calls.length = 0;
  assert.equal((await nextConfiguredItem(config, token(f), undefined, row => row.address === 'ac:a1', {}, {freeSlots: 2})).next.address, 'ac:a2');
  assert.equal(queries(f).length, 1);
});

test('Dolber filters live blocked candidates before its window and preserves its free-slot size', async t => {
  const f = await packageFixture(t);
  f.objects.get('task:t2').document.data.tags = ['dispatch-now'];
  f.objects.get('task:t2').blocked = true;
  const result = await nextTask(dolber(f), {freeSlots: 2});
  assert.equal(result.candidate.id, 'task:t1');
  assert.equal(selections(f)[0].args.blocked, false);
  assert.equal(selections(f)[0].args.limit, 2);
});

test('urgent claim matching respects JSONB array containment and data_any', () => {
  const node = {document: {data: {stage: 'ready', tags: ['dispatch-now', 'keep'], repository: 'app'}}};
  const config = {urgent_tag: 'dispatch-now', joppa: {filter: {data: {stage: 'ready', tags: ['keep']}, data_any: {repository: ['app', 'back']}}}};
  assert.equal(urgentMatches(config, node), true);
  assert.equal(urgentMatches({...config, joppa: {filter: {data: {stage: ['ready', 'done']}}}}, node), false);
  assert.equal(urgentMatches({...config, joppa: {filter: {data_any: {repository: ['back']}}}}, node), false);
});

test('Lander counts five complete branch units when a branch contains several Tasks', async t => {
  const f = await packageFixture(t); f.queue.length = 0;
  const branches = ['b1', 'b2', 'b3', 'b4', 'b4', 'b5', 'b5'];
  for (const [i, branch] of branches.entries()) {
    const row = structuredClone(f.objects.get('task:t1')); row.address = 'task:b' + i;
    Object.assign(row.document.data, {delivery: {state: 'pending', branch}, repository: 'app'});
    f.objects.set(row.address, row); f.queue.push(row.address);
  }
  const config = {workspace: 'fixture', url: f.run.config.joppa.url, workflow: '/tmp/workflow.yaml', urgent_tag: 'dispatch-now',
    selection: {kind: 'task', data: {delivery: {state: 'pending'}}}, batch: {size: 5, min_size: 5, unit_field: 'data.delivery.branch'}};
  assert.ok((await nextConfiguredItem(config, token(f))).next);
  assert.equal(queries(f)[0].args.limit, 1);
  assert.ok(queries(f).some(call => call.args.cursor));
});


test('Python preparation checks the selected address when another slot or a new urgent item leads the queue', () => {
  const script = `import json,sys,copy
sys.path[:0]=[${JSON.stringify(new URL('../../planning-joppa/', import.meta.url).pathname)},${JSON.stringify(new URL('../../planning/', import.meta.url).pathname)}]
from flow_context import load
from flow_batch import select
nodes={address:{'address':address,'kind':'ac','current_revision':3,'historical':False,
 'status':{'tone':'blue'},'document':{'present':True,'parent':None,'data':{'stage':stage,'tags':tags}}}
 for address,stage,tags in [('ac:busy','to_prepare',[]),('ac:selected','to_task',[]),('ac:new','to_prepare',['urgent'])]}
class API:
 def call(self,tool,args):
  if tool=='joppa_tree':return {'schema':{'types':{'ac':{}}}}
  if tool=='joppa_help':return {}
  if args.get('address'):return copy.deepcopy(nodes[args['address']])
  raise AssertionError('Preparation must validate the selected object, not reread the queue head')
config={'workspace':'fixture','urgent_tag':'urgent','concurrency':3,'selection':{'kind':'ac','data':{},'data_any':{'stage':['to_prepare','to_task']}}}
assert load(API(),config,'ac:selected')['selected']['address']=='ac:selected'
nodes['ac:selected']['document']['data']['stage']='done'
try:load(API(),config,'ac:selected')
except ValueError as error:assert 'configured filter' in str(error)
else:raise AssertionError('data_any did not reject a changed stage')
rows=[{'address':'task:n','revision':1,'data.tags':[]},{'address':'task:u','revision':1,'data.tags':['urgent']}]
assert [row['address'] for row in select({'size':5},rows,'urgent')]==['task:n']
print('ok')`;
  assert.equal(execFileSync('python3', ['-I', '-c', script], {encoding: 'utf8'}).trim(), 'ok');
});

test('Python launch validates urgent_tag without slots or inputs', () => {
  const script = `import json,sys
sys.path[:0]=[${JSON.stringify(new URL('../../planning-joppa/', import.meta.url).pathname)},${JSON.stringify(new URL('../../planning/', import.meta.url).pathname)}]
from flow_launch import configuration
for tag in ['', ' bad', 7, 'bad\\nline']:
 try:configuration('unused',json.dumps({'urgent_tag':tag}))
 except ValueError as error:assert 'urgent_tag' in str(error)
 else:raise AssertionError('invalid tag accepted')
print('ok')`;
  assert.equal(execFileSync('python3', ['-I', '-c', script], {encoding: 'utf8'}).trim(), 'ok');
});


test('Lander completes the fifth branch after the first five unique units', async t => {
  const f = await packageFixture(t); f.queue.length = 0;
  for (const [i, branch] of ['b1', 'b2', 'b3', 'b4', 'b5', 'b5', 'b6'].entries()) {
    const row = structuredClone(f.objects.get('task:t1')); row.address = 'task:unit' + i;
    Object.assign(row.document.data, {delivery: {state: 'pending', branch}, repository: 'app'});
    f.objects.set(row.address, row); f.queue.push(row.address);
  }
  const config = {workspace: 'fixture', url: f.run.config.joppa.url, workflow: '/tmp/workflow.yaml', urgent_tag: 'dispatch-now',
    selection: {kind: 'task', data: {delivery: {state: 'pending'}}}, batch: {size: 5, min_size: 5, unit_field: 'data.delivery.branch'}};
  const result = await nextConfiguredItem(config, token(f));
  assert.ok(result.next);
  assert.equal(result.count, 6, 'the selected five branches contain six Tasks');
  assert.ok(queries(f).some(call => call.args.data_any?.['delivery.branch']?.includes('b5')));
});

test('Python preparation completes every selected branch and excludes a new urgent row from a normal anchor', () => {
  const script = `import json,sys,copy
sys.path[:0]=[${JSON.stringify(new URL('../../planning-joppa/', import.meta.url).pathname)},${JSON.stringify(new URL('../../planning/', import.meta.url).pathname)}]
from flow_context import load
nodes={}
for i,branch in enumerate(['u','b1','b2','b3','b4','b5','b5','b6']):
 address='task:'+str(i)
 nodes[address]={'address':address,'kind':'task','current_revision':3,'historical':False,
  'document':{'parent':'ac:a','present':True,'data':{'stage':'pending','tags':['urgent'] if branch=='u' else [],'delivery':{'state':'pending','branch':branch}}}}
class API:
 def __init__(self):self.calls=[]
 def call(self,tool,args):
  if tool=='joppa_tree':return {'schema':{'types':{'task':{}}}}
  if tool=='joppa_help':return {}
  if args.get('address'):return copy.deepcopy(nodes[args['address']])
  self.calls.append(args)
  rows=[{'address':n['address'],'revision':3,'data.tags':n['document']['data']['tags'],'data.delivery':n['document']['data']['delivery']} for n in nodes.values()]
  rows=[r for r in rows if not set(r['data.tags']).intersection(args.get('data_none',{}).get('tags',[]))]
  units=args.get('data_any',{}).get('delivery.branch')
  if units:rows=[r for r in rows if r['data.delivery']['branch'] in units]
  start=int(args.get('cursor',0));stop=start+args['limit'];result={'items':rows[start:stop]}
  if stop<len(rows):result['next_cursor']=str(stop)
  return result
config={'workspace':'fixture','urgent_tag':'urgent','selection':{'kind':'task','data':{'stage':'pending'}},
 'batch':{'size':5,'min_size':5,'unit_field':'data.delivery.branch'}}
api=API(); result=load(api,config,'task:1')
assert [n['address'] for n in result['items']]==['task:1','task:2','task:3','task:4','task:5','task:6']
assert all('urgent' not in call.get('data_none',{}).get('tags',[]) for call in api.calls)
assert any(call.get('data_any',{}).get('delivery.branch')==['b5'] for call in api.calls)
print('ok')`;
  assert.equal(execFileSync('python3', ['-I', '-c', script], {encoding: 'utf8'}).trim(), 'ok');
});


test('cursor invalidation starts a fresh snapshot and never emits the same address twice', async () => {
  const calls = []; let expired = false;
  const read = async (tool, args) => {
    calls.push(args);
    if (args.cursor === 'old') {expired = true; throw Error('Joppa joppa_objects: object list changed, start again without cursor');}
    if (args.cursor === 'new') return {items: [{address: 'ac:b', revision: 1}]};
    return {items: [{address: 'ac:a', revision: 1}], next_cursor: expired ? 'new' : 'old'};
  };
  const rows = [];
  for await (const page of selectionPages(read, {kind: 'ac', limit: 1})) rows.push(...page.items);
  assert.deepEqual(rows.map(row => row.address), ['ac:a', 'ac:b']);
  assert.deepEqual(calls.map(args => [args.limit, args.cursor]), [[1, undefined], [25, 'old'], [25, undefined], [25, 'new']]);
  let failures = 0;
  await assert.rejects(async () => {
    for await (const page of selectionPages(async (tool, args) => {
      if (args.cursor) {failures++; throw Error('object list changed, start again without cursor');}
      return {items: [{address: 'ac:a', revision: 1}], next_cursor: 'old'};
    }, {limit: 1})) { /* Consume restarted pages. */ }
  }, /object list changed/);
  assert.equal(failures, 6, 'one initial failure and five failed restarts');
});

test('client guards can reach a candidate beyond three windows without a permanent head stall', async t => {
  const f = await packageFixture(t), first = f.objects.get('ac:a1');
  for (let i = 3; i <= 70; i++) {const row = structuredClone(first); row.address = 'ac:a' + i; f.objects.set(row.address, row);}
  const config = {workspace: 'fixture', url: f.run.config.joppa.url, workflow: '/tmp/workflow.yaml', urgent_tag: 'dispatch-now', selection: {kind: 'ac'}};
  const result = await nextConfiguredItem(config, token(f), undefined, row => Number(row.address.slice(4)) <= 60, {}, {freeSlots: 1});
  assert.equal(result.next.address, 'ac:a61');
  assert.equal(result.exhausted, false);
  assert.deepEqual(queries(f).map(call => call.args.limit), [1, 25, 25, 25]);
});

test('configured flows retain blocked work unless they explicitly wait for dependencies', async t => {
  const f = await packageFixture(t);
  f.objects.get('ac:a1').blocked = true;
  const config = {workspace: 'fixture', url: f.run.config.joppa.url, workflow: '/tmp/workflow.yaml', urgent_tag: 'dispatch-now', selection: {kind: 'ac'}};
  assert.equal((await nextConfiguredItem(config, token(f))).next.address, 'ac:a1');
  assert.equal(queries(f)[0].args.blocked, undefined);
  f.calls.length = 0;
  assert.equal((await nextConfiguredItem({...config, wait_for_dependencies: true}, token(f))).next.address, 'ac:a2');
  assert.equal(queries(f)[0].args.blocked, false);
});

test('Lander keeps a mixed-urgency branch atomic and continues past a skipped branch', async t => {
  const f = await packageFixture(t); f.queue.length = 0;
  for (let i = 0; i < 7; i++) {
    const row = structuredClone(f.objects.get('task:t1')); row.address = 'task:atomic' + i;
    Object.assign(row.document.data, {delivery: {state: 'pending', branch: i < 2 ? 'mixed' : 'b' + i},
      tags: i === 0 ? ['dispatch-now'] : []});
    row.blocked = i === 1;
    f.objects.set(row.address, row); f.queue.push(row.address);
  }
  const config = {workspace: 'fixture', url: f.run.config.joppa.url, workflow: '/tmp/workflow.yaml', urgent_tag: 'dispatch-now',
    selection: {kind: 'task', data: {delivery: {state: 'pending'}}}, batch: {size: 5, min_size: 5, by: 'data.repository', unit_field: 'data.delivery.branch'}};
  const urgent = await nextConfiguredItem(config, token(f));
  assert.equal(urgent.next.address, 'task:atomic0');
  assert.equal(urgent.count, 2);
  assert.equal(urgent.queue.length, 2);
  assert.ok(queries(f).every(call => call.args.blocked === undefined));
  const completed = queries(f).find(call => call.args.data_any?.['delivery.branch']);
  assert.equal(completed.args.tiers, undefined);
  assert.equal(completed.args.data?.tags, undefined);
  f.calls.length = 0;
  const normal = await nextConfiguredItem(config, token(f), undefined, row => row.address === 'task:atomic0');
  assert.equal(normal.next.address, 'task:atomic2');
  assert.equal(new Set(normal.queue.map(([, unit]) => unit)).size, 6);
  assert.ok(queries(f).some(call => call.args.data_any?.['delivery.branch']?.includes('b6')));
  const module = path.join(f.root, 'unit-admission.mjs');
  fs.writeFileSync(module, "export const admission = row => row.address !== 'task:atomic1';");
  const checked = await nextConfiguredItem({...config, admission_module: module}, token(f));
  assert.equal(checked.next.address, 'task:atomic2', 'a refusal of the normal member rejects its urgent branch');
  assert.equal(checked.filtered, 2);
});


test('Dolber reaches work beyond three rejected candidate windows', async t => {
  const f = await packageFixture(t), original = structuredClone(f.objects.get('task:t1'));
  f.queue.length = 0;
  for (const address of ['task:t1', 'task:t2']) f.objects.delete(address);
  for (let i = 1; i <= 65; i++) {
    const row = structuredClone(original); row.address = 'task:page' + i;
    Object.assign(row.document.data, {tags: ['dispatch-now'], priority: i <= 60 ? 'not-selected' : 'selected'});
    f.objects.set(row.address, row); f.queue.push(row.address);
  }
  const config = dolber(f); config.joppa.priorities = ['selected'];
  const result = await nextTask(config, {freeSlots: 1});
  assert.equal(result.candidate.id, 'task:page61');
  assert.deepEqual(selections(f).map(call => call.args.limit), [1, 25, 25, 25]);
});

test('a pass caches full objects but always reads a fresh list snapshot', async t => {
  const f = await packageFixture(t), read = passReader(f.run.config, f.run.config.joppa.workers[0]);
  const args = {kind: 'task', fields: ['revision']};
  await read('joppa_objects', args); await read('joppa_objects', args);
  assert.equal(queries(f).length, 2);
  f.calls.length = 0;
  await read('joppa_objects', {address: 'task:t1'}); await read('joppa_objects', {address: 'task:t1'});
  assert.equal(f.calls.filter(call => call.name === 'joppa_objects').length, 1);
});

test('Python paging restarts snapshots and preparation keeps a mixed-urgency unit whole', () => {
  const script = `import json,sys,copy
sys.path[:0]=[${JSON.stringify(new URL('../../planning-joppa/', import.meta.url).pathname)},${JSON.stringify(new URL('../../planning/', import.meta.url).pathname)}]
from flow_context import pages,selection_rows,load
from flow_batch import select,ready
class RestartAPI:
 def __init__(self):self.expired=False;self.calls=[]
 def call(self,tool,args):
  self.calls.append(args)
  if args.get('cursor')=='old':self.expired=True;raise ValueError('object list changed, start again without cursor')
  if args.get('cursor')=='new':return {'items':[{'address':'ac:b','revision':1}]}
  return {'items':[{'address':'ac:a','revision':1}],'next_cursor':'new' if self.expired else 'old'}
api=RestartAPI();assert [r['address'] for r in pages(api,'fixture',{})]==['ac:a','ac:b']
api=RestartAPI();assert [r['address'] for r in selection_rows(api,{'workspace':'fixture','urgent_tag':'urgent','selection':{'kind':'ac'}},['revision'])]==['ac:a','ac:b']
assert [c['limit'] for c in api.calls]==[1,25,25,25]
class FailingAPI:
 def __init__(self):self.failures=0
 def call(self,tool,args):
  if args.get('cursor'):self.failures+=1;raise ValueError('object list changed, start again without cursor')
  return {'items':[{'address':'ac:a','revision':1}],'next_cursor':'old'}
api=FailingAPI()
try:list(pages(api,'fixture',{}))
except ValueError:assert api.failures==6
else:raise AssertionError('snapshot restart cap missing')
nodes={}
for address,branch,tags in [('task:normal','mixed',[]),('task:urgent','mixed',['urgent']),('task:other','other',[])]:
 nodes[address]={'address':address,'kind':'task','current_revision':3,'historical':False,
 'document':{'parent':'ac:a','present':True,'data':{'stage':'pending','tags':tags,'delivery':{'state':'pending','branch':branch}}}}
class API:
 def call(self,tool,args):
  if tool=='joppa_tree':return {'schema':{'types':{'task':{}}}}
  if tool=='joppa_help':return {}
  if args.get('address'):return copy.deepcopy(nodes[args['address']])
  rows=[{'address':n['address'],'revision':3,'data.tags':n['document']['data']['tags'],'data.delivery':n['document']['data']['delivery']} for n in nodes.values()]
  units=args.get('data_any',{}).get('delivery.branch')
  if units:rows=[r for r in rows if r['data.delivery']['branch'] in units]
  if args.get('tiers'):rows.sort(key=lambda r:'urgent' not in r['data.tags'])
  start=int(args.get('cursor',0));stop=start+args['limit']
  return {'items':rows[start:stop],**({'next_cursor':str(stop)} if stop<len(rows) else {})}
config={'workspace':'fixture','urgent_tag':'urgent','selection':{'kind':'task','data':{'stage':'pending'}},
 'batch':{'size':5,'min_size':5,'unit_field':'data.delivery.branch'}}
for anchor in ['task:normal','task:urgent']:
 result=load(API(),config,anchor)
 assert {r['address'] for r in result['items']}=={'task:normal','task:urgent'}
 assert ready(config['batch'],result['items'],'urgent')
import flow_context
original_admission=flow_context.admitted_rows
flow_context.admitted_rows=lambda config,rows: [row for row in rows if row['address']!='task:normal']
try:load(API(),config,'task:urgent')
except ValueError as error:assert 'anchor unit' in str(error)
else:raise AssertionError('admission split the mixed branch')
flow_context.admitted_rows=original_admission
for node in nodes.values():node['document']['data']['tags']=[]
for i in range(3,8):
 address='task:b'+str(i);nodes[address]=copy.deepcopy(nodes['task:other']);nodes[address]['address']=address
 nodes[address]['document']['data']['delivery']['branch']='b'+str(i)
flow_context.admitted_rows=lambda config,rows: [row for row in rows if row['address']!='task:other']
result=load(API(),config,'task:normal')
assert len({r['document']['data']['delivery']['branch'] for r in result['items']})==5
assert 'task:other' not in {r['address'] for r in result['items']}
assert 'task:b6' in {r['address'] for r in result['items']}
print('ok')`;
  assert.equal(execFileSync('python3', ['-I', '-c', script], {encoding: 'utf8'}).trim(), 'ok');
});
