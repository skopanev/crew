import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTask} from '../joppa.mjs';
import {packageFixture} from '../test-support/launcher-joppa.fixture.mjs';

// The fixture lists Tasks in its queue order: it stands for the order of the Joppa server.
const order = [{field: 'data.dependents', direction: 'desc'}, {field: 'data.priority', direction: 'asc'}];
const listCalls = f => f.calls.filter(call => call.name === 'joppa_objects' && !call.args.address && call.args.kind);
const detailReads = f => f.calls.filter(call => call.name === 'joppa_objects' && typeof call.args.address === 'string');
const names = call => call.args.address.split(',');

async function fixture(t) {
  const f = await packageFixture(t);
  f.schema.priorities = ['p1', 'p2'];
  f.objects.get('task:t1').document.data.priority = 'p2';
  f.objects.get('task:t2').document.data.priority = 'p1';
  return f;
}

test('a server order reaches the Task list and the first listed Task wins over the client order', async t => {
  const f = await fixture(t);
  assert.equal((await nextTask(f.run.config)).candidate.id, 'task:t2', 'without a server order the client sorts by priority');
  assert.ok(listCalls(f).every(call => call.args.order === undefined));
  f.calls.length = 0;
  assert.equal((await nextTask({...f.run.config, joppa: {...f.run.config.joppa, order}})).candidate.id, 'task:t1');
  const inventory = listCalls(f).find(call => call.args.fields?.includes('title'));
  assert.equal(JSON.stringify(inventory.args.order), JSON.stringify(order));
  assert.equal(listCalls(f).filter(call => call.args.order !== undefined).length, 1);
});

test('with a server order only the chosen Task is read in detail', async t => {
  const f = await fixture(t);
  await nextTask({...f.run.config, joppa: {...f.run.config.joppa, order}});
  const read = new Set(detailReads(f).flatMap(names));
  assert.ok(read.has('task:t1'));
  assert.equal(read.has('task:t2'), false);
  assert.equal(detailReads(f).some(call => call.args.address.includes(',')), false);
  f.calls.length = 0;
  await nextTask(f.run.config);
  assert.ok(detailReads(f).some(call => call.args.address.includes(',')), 'the client order batches the details of every open Task');
});

test('a listed Task that fails a check gives way to the next listed Task', async t => {
  const f = await fixture(t);
  f.objects.get('task:t1').document.links = [{relation: 'depends_on', blocking: true, target: 'task:later'}];
  f.objects.set('task:later', {...structuredClone(f.objects.get('task:t1')), address: 'task:later'});
  const selected = await nextTask({...f.run.config, joppa: {...f.run.config.joppa, order}});
  assert.equal(selected.candidate.id, 'task:t2');
  assert.equal(selected.available, 2);
});

test('the server order must name fields with a direction', async t => {
  const f = await fixture(t);
  for (const bad of [[], [{field: 'data.dependents'}], [{field: 'data dependents', direction: 'desc'}], 'data.dependents']) {
    await assert.rejects(nextTask({...f.run.config, joppa: {...f.run.config.joppa, order: bad}}), /joppa\.order must name server fields/);
  }
});
