import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {claimTask, guardTaskClaims} from '../joppa.mjs';
import {packageFixture} from '../test-support/launcher-joppa.fixture.mjs';
import {fixture} from './fixtures/joppa-stdio.mjs';
import {callJoppa, closeJoppaClients, normalizeDetail} from '../joppa-api.mjs';
import {contextDigest} from '../joppa-common.mjs';
import {requireCurrentClaim} from '../requirement-current.mjs';
import {nodeResult, currentCriterionTests, missingTestNodes} from '../test-nodes.mjs';
import {verify} from '../../planning-joppa/flow-context.mjs';
import {children, relatedContext} from '../../planning-joppa/flow-reads.mjs';

function service(t, nodes) {
  const f = fixture(t), file = path.join(f.root, 'state.json');
  const save = () => fs.writeFileSync(file, JSON.stringify({flat: true, compact: true, sparse: true,
    tree: {schema: {types: {task: {role: 'task'}}}}, objects: nodes}));
  save();
  const calls = [];
  t.after(closeJoppaClients);
  const read = (tool, args) => {
    if (args.address) calls.push(args);
    return callJoppa('https://service.invalid/mcp', undefined, tool, args, {mcpCommand: [...f.command, file]});
  };
  return {save, calls, read};
}

test('one claim check shares parent reads and retains file and dependency checks across passes', async t => {
  const nodes = {
    'task:one': {revision: 2, present: true, data: {assignee: 'worker'}, parent: 'ac:one',
      relations: {depends_on: {edges: [{to: 'task:other'}]}}},
    'ac:one': {revision: 1, present: true, data: {title: 'Rule'}},
    'task:other': {revision: 1, present: true, computed: {stage: 'done'}, data: {stage: 'review'}},
    'source:one': {revision: 1, present: true, data: {body: 'Evidence'}, files: [{id: 'file', hash: 'first'}]},
  };
  const entry = (address, source = false) => ({address, source,
    digest: contextDigest(normalizeDetail({address}, nodes[address]), {source})});
  const parent = entry('ac:one'), claim = {assignee: 'worker', tasks: [{...entry('task:one'), parent}],
    contexts: [parent, entry('source:one', true)]};
  const {read, calls, save} = service(t, nodes);
  await requireCurrentClaim(claim, read);
  assert.deepEqual(calls.map(row => row.address).sort(), Object.keys(nodes).sort());
  for (const {fields, address} of calls) {
    assert.equal(fields.includes('files'), address === 'source:one');
    assert.equal(fields.includes('data'), address !== 'task:other');
    assert(!fields.includes('comments'));
  }
  nodes['source:one'].files[0].hash = 'second';
  save();
  await assert.rejects(requireCurrentClaim(claim, read), /context changed/);
  nodes['task:other'].computed.stage = 'review';
  save();
  await assert.rejects(requireCurrentClaim(claim, read), /dependency changed/);
  nodes['task:one'].data.assignee = 'other';
  save();
  await assert.rejects(requireCurrentClaim(claim, read), /holder changed/);
});

test('planning verifies each input once and checks revisions again on the next pass', async t => {
  const assignee = 'crew-planning:host:run';
  const nodes = {'ac:one': {revision: 3, present: true, data: {assignee}},
    'rule:one': {revision: 1, present: true, data: {title: 'Scope'}}};
  const {read, calls, save} = service(t, nodes);
  const claim = {status: 'confirmed', arguments: {command: {op: 'save_object', kind: 'ac', id: 'one',
    revision: 2, data: {assignee}}}, result: {object: {revision: 3}}};
  const assignment = {schema: {types: {task: {role: 'task'}}}, selected: {address: 'ac:one', current_revision: 2},
    references: {rules: [{address: 'rule:one', current_revision: 1}]}, children: []};
  const check = () => verify({call: read}, {workspace: 'sample'}, assignment, claim);
  assert.equal(await check(), false);
  assert.deepEqual(calls.map(row => row.address), ['ac:one', 'rule:one']);
  for (const {fields} of calls) assert.deepEqual(fields, ['revision', 'present', 'data.assignee']);
  nodes['rule:one'].revision++;
  save();
  await assert.rejects(check(), /flow input changed/);
  nodes['ac:one'].revision++;
  save();
  await assert.rejects(check(), /changed after this run/);
  nodes['ac:one'].data.assignee = 'another';
  save();
  await assert.rejects(check(), /does not hold/);
});

test('test checks keep result, title, owner and parent state without downloading bodies', async t => {
  const result = {status: 'pass', commit: 'a'.repeat(40)}, types = {test: {role: 'test', required_fields: {owner: true}}};
  const nodes = {'ac:one': {revision: 1, present: true, data: {owner: 'author'}},
    'test:one': {revision: 2, parent: 'ac:one', present: true, data: {title: 'works'}, result, parent_changed: false}};
  const {calls, save, read} = service(t, nodes);
  const reader = (tool, args) => args.address ? read(tool, args) :
    {items: [{address: 'test:one', parent: 'ac:one', title: 'works', revision: 2}]};
  assert.deepEqual(await nodeResult(reader, 'test:one', 'ac:one', 'works'), result);
  await assert.rejects(nodeResult(reader, 'test:one', 'ac:one', 'other'), /not the other/);
  const commands = await missingTestNodes(reader, {types}, [{ac: 'ac:one', test: 'new'}]);
  assert.equal(commands[0].data.owner, 'author');
  await currentCriterionTests(reader, types, 'ac:one', new Set());
  nodes['test:one'].parent_changed = true;
  save();
  await assert.rejects(currentCriterionTests(reader, types, 'ac:one', new Set()), /PARENT_CHANGED/);
  for (const {fields} of calls) assert(!fields.includes('data') && !fields.includes('comments'));
});

test('membership checks preserve pending exceptions, references and incoming edges', async t => {
  const selected = {address: 'ac:one', document: {parent: 'rule:one'}};
  const nodes = {
    'task:one': {revision: 1, present: true, parent: selected.address,
      data: {tags: ['redo'], delivery: {state: 'pending'}}, relations: {uses: {edges: [{to: selected.address}]}}},
    'rule:one': {revision: 1, present: true, data: {inputs: ['item']}},
    'source:item': {revision: 1, present: true, data: {body: 'Content'}},
  };
  const {read, save, calls} = service(t, nodes);
  const api = {call: (tool, args) => args.address ? read(tool, args) :
    {items: [{address: 'task:one', kind: 'task', parent: selected.address, revision: 1}]}};
  const config = {workspace: 'sample', related: {limit: 5, parent: {kind: 'rule', references: ['inputs']},
    incoming: {kind: 'task', relation: 'uses'}}};
  const schema = {types: {rule: {references: {inputs: {target: 'source'}}}}};
  const check = () => relatedContext(api, config, selected, schema, {identityOnly: true});
  const excluded = () => children(api, config, selected, {except_pending_tag: 'redo'}, {excluding: true});
  assert.deepEqual(await excluded(), []);
  const context = await check();
  assert.equal(context.references.inputs[0].address, 'source:item');
  assert.equal(context.incoming[0].address, 'task:one');
  nodes['task:one'].data.assignee = 'busy';
  save();
  assert.equal((await excluded()).length, 1);
  await assert.rejects(check(), /consumer is held/);
  for (const {fields} of calls) assert(!fields.includes('data') && !fields.includes('comments'));
});

test('two Tasks share one preflight read per ancestor and get fresh comments after the write', async t => {
  const f = await packageFixture(t);
  f.objects.get('task:t1').annotations.comments.example = {text: 'Check the input'};
  await claimTask(f.run, f.persist, f.runId);
  const write = f.calls.findIndex(row => row.name === 'joppa_batch');
  assert(write > 0);
  const before = f.calls.slice(0, write);
  assert.equal(before.filter(row => row.name === 'joppa_tree').length, 1);
  const details = before.filter(row => row.name === 'joppa_objects' && row.args.address);
  assert.deepEqual(details.map(row => row.args.address).sort(), [...f.objects.keys()].sort());
  assert(details.every(row => !row.args.fields.includes('comments')));
  const after = f.calls.slice(write + 1).filter(row => row.args.address === 'task:t1');
  assert(after[0].args.fields.includes('comments'));
  assert.equal(f.run.claim.tasks[0].ticket.annotations.comments.example.text, 'Check the input');
  f.objects.get('ac:a1').parent_changed = true;
  await assert.rejects(guardTaskClaims(f.run, f.persist), /PARENT_CHANGED/);
  assert.equal(f.run.releaseConfirmed, true);
});
