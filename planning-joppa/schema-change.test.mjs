import test from 'node:test';
import assert from 'node:assert/strict';
import {schemaLosses} from './schema-change.mjs';

const before = {status_required: true, relations: {depends_on: {title: 'Depends on', system: true}, related: {title: 'Related'}},
  test_results: {max_tests: 200, max_results: 1000, fields: [{name: 'message', type: 'text', max_length: 8192}, {name: 'repo', type: 'enum', values: ['a', 'b'], required: true}]},
  types: {task: {role: 'task', title: 'Task', question: 'Which work?', parents: ['ac'], title_max_length: 120, fields: {stage: {type: 'enum', values: ['to_implement', 'done']}, priority: {type: 'string'}}},
    ac: {role: 'ac', references: {sources: {target: 'source', multiple: true}}, required_fields: {body: 'A body.'}}, test: {}, source: {source: true}}};
const items = [{kind: 'task', document: {data: {stage: 'to_implement'}}}, {kind: 'ac', document: {data: {}}}];

test('additions lose nothing: a type, a field, a value, a limit, a relation, text for authors', () => {
  const after = structuredClone(before);
  after.revision = 61;
  after.types.note = {};
  after.types.task.title_max_length = 240;
  after.types.task.fields.stage.values.push('in_review');
  after.types.task.question = 'Another text for authors.';
  after.types.task.title = 'Work item';
  after.relations.related.description = 'A reference that blocks nothing.';
  after.test_results.max_tests = 300;
  after.test_results.max_results = 2000;
  after.types.test.key_write = false;
  assert.deepEqual(schemaLosses(before, after, items), []);
});

test('a lost type names the type, and a type that no schema named loses nothing', () => {
  const after = structuredClone(before);
  delete after.types.test;
  delete after.types.source;
  assert.deepEqual(schemaLosses(before, after, [...items, {kind: 'test'}, {kind: 'measure'}], ['source']), ['type source', 'type test']);
  assert.deepEqual(schemaLosses(before, structuredClone(before), [{kind: 'measure'}]), []);
});

test('a removed field is a loss, also when no object uses it', () => {
  const after = structuredClone(before);
  delete after.types.task.fields.priority;
  assert.deepEqual(schemaLosses(before, after, items), ['task.fields.priority']);
});

test('a retyped, a computed field and a removed value name the attribute', () => {
  for (const [change, loss] of [[after => { after.types.task.fields.stage.type = 'number'; }, 'task.fields.stage.type'],
    [after => { after.types.task.fields.stage.from = 'children'; }, 'task.fields.stage.from'],
    [after => { after.types.task.fields.stage.values = ['to_implement']; }, 'task.fields.stage.values: done is gone'],
    [after => { after.types.task.role = 'document'; }, 'task.role'],
    [after => { after.types.task.parents = []; }, 'task.parents: ac is gone'],
    [after => { after.types.task.title_max_length = 100; }, 'task.title_max_length'],
    [after => { after.types.ac.references.sources.target = 'task'; }, 'ac.references.sources.target'],
    [after => { after.types.ac.references.sources.required = true; }, 'ac.references.sources.required'],
    [after => { after.types.ac.required_fields.title = 'A title.'; }, 'ac: new required field title'],
    [after => { delete after.relations.related; }, 'relation related'],
    [after => { after.test_results.max_tests = 100; }, 'test_results.max_tests'],
    [after => { after.test_results.fields = [{name: 'message', type: 'text', max_length: 8192}]; }, 'test_results.fields: repo is gone'],
    [after => { after.types.task.fields.priority.values = ['p1']; }, 'task.fields.priority.values'],
    [after => { after.types.ac.references.owner = {target: 'consumer', required: true}; }, 'ac.references.owner.required'],
    [after => { after.types.task.field_max_length = 4096; }, 'task.field_max_length'],
    [after => { after.types.task.fields.priority.key_write = true; }, 'task.fields.priority.key_write'],
    [after => { after.test_results.fields[0].required = true; }, 'test_results.fields.message.required'],
    [after => { after.types.task.done = {stage: 'done'}; }, 'task.done']]) {
    const after = structuredClone(before);
    change(after);
    assert.deepEqual(schemaLosses(before, after, items), [loss]);
  }
});

test('a status that becomes required is a tightening', () => {
  const lenient = {...structuredClone(before), status_required: false}, strict = {...structuredClone(lenient), status_required: true};
  assert.deepEqual(schemaLosses(lenient, strict, items), ['status_required']);
  assert.deepEqual(schemaLosses(strict, lenient, items), []);
});

test('a new required field on a type without one is a tightening', () => {
  const after = structuredClone(before);
  after.types.test.required_fields = {body: 'A body.'};
  assert.deepEqual(schemaLosses(before, after, items, ['test']), ['test: new required field body']);
  assert.deepEqual(schemaLosses(before, after, items), []);
});

test('a kind that the flow writes without an object at hand is protected too', () => {
  const after = structuredClone(before);
  delete after.types.test;
  assert.deepEqual(schemaLosses(before, after, items), []);
  assert.deepEqual(schemaLosses(before, after, items, ['test']), ['type test']);
});

test('a flat item uses its kind', () => {
  const after = structuredClone(before);
  delete after.types.ac;
  assert.deepEqual(schemaLosses(before, after, [{kind: 'ac', data: {}}]), ['type ac']);
});
