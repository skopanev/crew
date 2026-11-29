import test from 'node:test';
import assert from 'node:assert/strict';
import {nextTask} from '../joppa.mjs';
import {packageFixture} from '../test-support/launcher-joppa.fixture.mjs';
import {validateJoppa} from '../joppa-config.mjs';

// The fixture lists Tasks in its queue order: it stands for the order of the Joppa server.
const order = ['dependents desc', 'data.priority asc'];
const listCalls = f => f.calls.filter(call => call.name === 'joppa_objects' && !call.args.address && call.args.fields?.includes('title'));
const detailReads = f => f.calls.filter(call => call.name === 'joppa_objects' && typeof call.args.address === 'string');
const names = call => call.args.address.split(',');
const withOrder = (f, extra = {}) => ({...f.run.config, joppa: {...f.run.config.joppa, order, ...extra}});

async function fixture(t) {
  const f = await packageFixture(t);
  f.schema.priorities = ['p1', 'p2'];
  f.objects.get('task:t1').document.data.priority = 'p2';
  f.objects.get('task:t2').document.data.priority = 'p1';
  return f;
}

test('Joppa applies the requested order before its free-slot limit', async t => {
  const f = await fixture(t);
  assert.equal((await nextTask(withOrder(f, {order: 'data.priority asc'}))).candidate.id, 'task:t2');
  assert.deepEqual([listCalls(f)[0].args.order].flat(), ['data.priority asc']);
  f.calls.length = 0;
  assert.equal((await nextTask(withOrder(f, {order: 'data.priority desc'}))).candidate.id, 'task:t1');
  assert.deepEqual([listCalls(f)[0].args.order].flat(), ['data.priority desc']);
  assert.equal(f.calls.length, 1);
  assert.equal(detailReads(f).length, 0);
});

test('the native blocked filter excludes a prerequisite before the window', async t => {
  const f = await fixture(t);
  f.objects.get('task:t1').blocked = true;
  assert.equal((await nextTask(withOrder(f))).candidate.id, 'task:t2');
  assert.equal(listCalls(f)[0].args.blocked, false);
  assert.equal(detailReads(f).length, 0);
});

test('repair work enters the same native query before normal work', async t => {
  const f = await fixture(t);
  const config = {...withOrder(f), delivery: 'branch', repairDelivery: {redTag: 'lander-red', redData: {hold: 'LANDER_RED'}}};
  Object.assign(f.objects.get('task:t2').document.data, {tags: ['lander-red'], hold: 'LANDER_RED', delivery: {state: 'pending', branch: 'saved'}});
  assert.equal((await nextTask(config)).candidate.id, 'task:t2');
  assert.equal(f.calls.length, 1);
  assert.equal(detailReads(f).length, 0);
});

test('validateJoppa refuses a bad server order at load', async t => {
  const f = await fixture(t);
  for (const bad of [[], [[]], ['data.dependents'], ['data dependents desc'], ['dependents DESC'], 'dependents', {}, 7]) {
    assert.throws(() => validateJoppa(withOrder(f, {order: bad})), /joppa\.order must name server fields/);
  }
  assert.throws(() => validateJoppa(withOrder(f, {blocked: false})), /joppa\.blocked is not supported/);
  // The fixture config stops validateJoppa later, at its token file. The server order passes before that point.
  assert.throws(() => validateJoppa(withOrder(f)),
    error => !/joppa\.(order|blocked)/.test(error.message));
});
