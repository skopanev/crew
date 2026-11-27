import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {normalizeSlots} from '../../planning-joppa/slots.mjs';
import {nextConfiguredItem} from '../../planning-joppa/queue.mjs';
import {nextTask} from '../joppa.mjs';
import {filteredTasks, urgentTask} from '../task-filter.mjs';
import {packageFixture} from '../test-support/launcher-joppa.fixture.mjs';

const queries = f => f.calls.filter(call => call.name === 'joppa_objects' && !call.args.address);
const urgentQueries = f => queries(f).filter(call => call.args.data?.tags?.includes('dispatch-now') && !call.args.data?.delivery);

for (const [name, stage] of [['Decider', 'to_decide'], ['Auditor', 'to_audit'], ['Writer', 'to_prepare'], ['Tasker', 'to_task'], ['Lander', 'pending']]) {
  test(name + ' takes one urgent server candidate from another domain and preserves the unconfigured selection', async t => {
    const f = await packageFixture(t);
    const kind = name === 'Lander' ? 'task' : 'ac';
    const first = f.objects.get(kind + ':' + (kind === 'task' ? 't1' : 'a1'));
    const second = f.objects.get(kind + ':' + (kind === 'task' ? 't2' : 'a2'));
    first.document.parent = kind === 'task' ? 'ac:other' : 'req:other';
    Object.assign(first.document.data, {stage, tags: ['dispatch-now', 'keep']});
    second.document.data.stage = stage;
    const config = {workspace: 'fixture', url: f.run.config.joppa.url, token_file: f.run.config.joppa.workers[0].tokenFile,
      workflow: '/tmp/workflow.yaml', selection: {kind, parent: second.document.parent, depth: 1, data: {stage}}, vars: {STUCK_TAG: 'stopped'}};
    assert.equal(normalizeSlots(config), config, 'an absent key returns the same object and bytes');
    const normal = await nextConfiguredItem(config, config.token_file);
    assert.equal(normal.next.address, second.address);
    f.calls.length = 0;
    const result = await nextConfiguredItem({...config, urgent_tag: 'dispatch-now'}, config.token_file);
    assert.equal(result.next.address, first.address);
    assert.equal(urgentQueries(f).length, 1);
    assert.equal(queries(f).length, 1, 'an urgent hit does not read the normal queue');
    const query = urgentQueries(f)[0].args;
    assert.equal(query.limit, 1); assert.equal(query.parent, '*'); assert.equal(query.assignee, '');
    assert.deepEqual(query.not_data, {tags: ['stopped']});
    assert.deepEqual(query.order, ['age asc']);
    assert.equal(query.cursor, undefined);
    f.calls.length = 0;
    assert.deepEqual(await nextConfiguredItem(config, config.token_file), normal, 'the normal result stays byte-for-byte equal');
    first.document.data.tags.push('stopped');
    f.calls.length = 0;
    assert.equal((await nextConfiguredItem({...config, urgent_tag: 'dispatch-now'}, config.token_file)).next.address, second.address);
    assert.equal(urgentQueries(f).length, 1);
    assert.equal(queries(f).length, 2, 'an empty urgent result falls back to the original query');
  });
}

test('Writer checks both urgent stages before ordinary work and urgent Lander does not wait for a full batch', async t => {
  const f = await packageFixture(t);
  Object.assign(f.objects.get('ac:a1').document.data, {stage: 'to_prepare'});
  Object.assign(f.objects.get('ac:a2').document.data, {stage: 'to_task', tags: ['dispatch-now']});
  const config = {workspace: 'fixture', url: f.run.config.joppa.url, token_file: f.run.config.joppa.workers[0].tokenFile,
    workflow: '/tmp/workflow.yaml', urgent_tag: 'dispatch-now', inputs: ['to_prepare', 'to_task'].map(stage => ({selection: {kind: 'ac', data: {stage}}}))};
  assert.equal((await nextConfiguredItem(config, config.token_file)).next.address, 'ac:a2');
  assert.equal(urgentQueries(f).length, 2); assert.equal(queries(f).length, 2);
  const normalized = normalizeSlots({...config, inputs: undefined, selection: {kind: 'task'}, batch: {size: 5, min_size: 5, by: 'data.repository'}});
  assert.equal(normalized.inputs[0].batch.min_size, 1);
  assert.equal(normalized.batch.min_size, 5);
  assert.equal(normalizeSlots(normalized), normalized);
});

test('Dolber preserves the old server query without the key and takes urgent before server-ranked normal work', async t => {
  const f = await packageFixture(t);
  f.objects.get('task:t2').document.data.tags = ['dispatch-now'];
  const config = {...f.run.config, delivery: 'branch', joppa: {...f.run.config.joppa,
    order: ['dependents desc', 'data.priority asc', 'age asc'], filter: {parent: 'ac:a1', depth: 1, data: {stage: 'ready'}}}};
  const normal = await nextTask(config);
  assert.equal(normal.candidate.id, 'task:t1'); assert.equal(urgentQueries(f).length, 0);
  f.calls.length = 0;
  const urgent = await nextTask({...config, urgent_tag: 'dispatch-now'});
  assert.equal(urgent.candidate.id, 'task:t2');
  assert.equal(urgentQueries(f).length, 1);
  assert.equal(queries(f).length, 1, 'the successful urgent path never scans the workspace');
  const query = urgentQueries(f)[0].args;
  assert.equal(query.limit, 1); assert.deepEqual(query.order, config.joppa.order); assert.equal(query.blocked, undefined);
  const matches = await filteredTasks({...config, urgent_tag: 'dispatch-now'}, async (tool, args) => {
    if (tool === 'joppa_tree') return {schema: f.schema};
    assert.equal(args.parent, '*'); assert.equal(args.limit, 1);
    return {items: [{address: 'task:t2', revision: f.objects.get('task:t2').current_revision}]};
  }, ['task:t2']);
  assert.equal(matches.get('task:t2'), f.objects.get('task:t2').current_revision, 'the claim filter accepts the same urgent revision');
});

test('Dolber keeps dependency and exclusion guards on the one urgent candidate, then uses the normal queue', async t => {
  const f = await packageFixture(t);
  const urgent = f.objects.get('task:t2'); urgent.document.data.tags = ['dispatch-now'];
  urgent.document.links = [{relation: 'depends_on', blocking: true, target: 'task:later'}];
  f.objects.set('task:later', {...structuredClone(urgent), address: 'task:later'});
  const config = {...f.run.config, delivery: 'branch', urgent_tag: 'dispatch-now',
    joppa: {...f.run.config.joppa, order: ['age asc'], filter: {parent: 'ac:a1', data: {stage: 'ready'}}, excludeTags: ['hold']}};
  assert.equal((await nextTask(config)).candidate.id, 'task:t1');
  assert.equal(urgentQueries(f).length, 1);
  urgent.document.links = []; urgent.document.data.tags.push('hold'); f.calls.length = 0;
  assert.equal((await nextTask(config)).candidate.id, 'task:t1');
  assert.equal(urgentQueries(f).length, 1);
});

test('Python launch and claim membership keep the same urgent profile and one server candidate', async t => {
  const f = await packageFixture(t);
  const workflow = path.join(f.root, 'workflow.yaml'); fs.writeFileSync(workflow, 'vars: {}\n');
  const config = {workspace: 'fixture', url: 'https://example.invalid/mcp', token_file: '/fixture-key',
    runs_folder: f.root, workflow, urgent_tag: 'dispatch-now', vars: {STUCK_TAG: 'stopped'},
    selection: {kind: 'ac', parent: 'domain:wallet', depth: 4, data: {stage: 'to_task'}},
    publication: {file: 'draft.json'}};
  const runtime = new URL('../../planning-joppa/', import.meta.url).pathname;
  const result = JSON.parse(execFileSync('python3', ['-I', '-c', `
import json,sys
sys.path[:0]=[${JSON.stringify(runtime)},${JSON.stringify(new URL('../../planning/', import.meta.url).pathname)}]
from flow_launch import configuration
from flow_context import selection_rows
raw=json.loads(${JSON.stringify(JSON.stringify(config))})
urgent=configuration('fixture',json.dumps(raw),0)
normal=configuration('fixture',json.dumps(raw),1)
assert configuration('snapshot',json.dumps(urgent)) == urgent
calls=[]
class API:
 def call(self,tool,args):
  calls.append(args)
  return {'items':[{'address':'ac:urgent','revision':3}], 'next_cursor':'must-not-read'}
rows=list(selection_rows(API(),urgent,['revision']))
print(json.dumps({'urgent':urgent['selection'],'normal':normal['selection'],'calls':calls,'rows':rows}))
`], {encoding: 'utf8'}));
  assert.equal(result.urgent.parent, '*'); assert.equal(result.normal.parent, 'domain:wallet');
  assert.equal(result.calls.length, 1); assert.equal(result.calls[0].limit, 1);
  assert.deepEqual(result.calls[0].not_data, {tags: ['stopped']});
  assert.deepEqual(result.rows, [{address: 'ac:urgent', revision: 3}]);
});

test('Dolber urgent preserves held, repository, parent exclusion and revision checks', async t => {
  const f = await packageFixture(t);
  const task = f.objects.get('task:t2'), parent = f.objects.get('ac:a2');
  const config = {...f.run.config, delivery: 'branch', urgent_tag: 'dispatch-now',
    joppa: {...f.run.config.joppa, order: ['age asc'], filter: {parent: 'ac:a1', data: {stage: 'ready'}}, excludeTags: ['hold']}};
  const saved = structuredClone(task.document.data);
  for (const change of [() => task.document.data.assignee = 'another-run', () => parent.document.data.tags = ['hold'],
    () => task.document.data.body = 'Repository: unknown', () => task.document.data.stage = 'review']) {
    task.document.data = {...structuredClone(saved), tags: ['dispatch-now']}; parent.document.data.tags = [];
    change(); f.calls.length = 0;
    assert.equal((await nextTask(config)).candidate.id, 'task:t1');
    assert.equal(urgentQueries(f).length, 1);
  }
});

test('urgent Task lookup projects configured covered criteria and repair marker fields', async () => {
  const calls = [];
  await urgentTask({urgent_tag: 'dispatch-now', joppa: {filter: {data: {stage: 'ready'}}, coversReference: 'covers'},
    repairDelivery: {redData: {hold: 'RED'}, exhaustedTag: 'stopped'}}, async (tool, args) => {
    calls.push({tool, args});
    return tool === 'joppa_tree' ? {schema: {types: {work: {role: 'task'}}}} : {items: []};
  });
  const query = calls.find(call => call.tool === 'joppa_objects').args;
  for (const field of ['data.covers', 'data.tags', 'data.hold']) assert.ok(query.fields.includes(field), field);
  assert.equal(query.limit, 1);
});
