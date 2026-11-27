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

test('a server order reaches the Task list as written and the first listed Task wins over the client order', async t => {
  const f = await fixture(t);
  assert.equal((await nextTask(f.run.config)).candidate.id, 'task:t2', 'without a server order the client sorts by priority');
  assert.equal(listCalls(f).filter(call => call.args.order !== undefined).length, 0);
  f.calls.length = 0;
  assert.equal((await nextTask(withOrder(f))).candidate.id, 'task:t1');
  assert.deepEqual(listCalls(f).map(call => call.args.order), [order]);
  f.calls.length = 0;
  assert.equal((await nextTask(withOrder(f, {order: 'data.priority desc'}))).candidate.id, 'task:t1');
  assert.deepEqual(listCalls(f).map(call => call.args.order), [['data.priority desc']]);
});

test('with a server order only the chosen Task is read in detail', async t => {
  const f = await fixture(t);
  const selected = await nextTask(withOrder(f));
  const read = new Set(detailReads(f).flatMap(names));
  assert.ok(read.has('task:t1'));
  assert.equal(read.has('task:t2'), false);
  assert.equal(detailReads(f).some(call => call.args.address.includes(',')), false);
  assert.equal(selected.available, 1, 'available counts the Tasks that passed the checks');
  f.calls.length = 0;
  await nextTask(f.run.config);
  assert.ok(detailReads(f).some(call => call.args.address.includes(',')), 'the client order batches the details of every open Task');
});

test('a listed Task that fails a check gives way to the next listed Task', async t => {
  const f = await fixture(t);
  f.objects.get('task:t1').document.links = [{relation: 'depends_on', blocking: true, target: 'task:later'}];
  f.objects.set('task:later', {...structuredClone(f.objects.get('task:t1')), address: 'task:later'});
  const selected = await nextTask(withOrder(f));
  assert.equal(selected.candidate.id, 'task:t2');
});

test('a red pending Task keeps the first place before the server order', async t => {
  const f = await fixture(t);
  Object.assign(f, {run: {...f.run, config: {...f.run.config, delivery: 'branch',
    joppa: {...f.run.config.joppa, excludeTags: ['stuck']},
    repairDelivery: {redTag: 'lander-red', runsFolder: f.root, parentStage: 'ready', returnStage: 'review', defectTaskStage: 'review',
      attemptField: 'repair_attempt', maxAttempts: 2, exhaustedTag: 'stuck', redData: {hold: 'LANDER_RED'}}}}});
  f.objects.get('ac:a2').document.data.stage = 'ready';
  f.queue.splice(f.queue.indexOf('task:t1'), 1, 'task:t2', 'task:t1');
  Object.assign(f.objects.get('task:t2').document.data, {priority: 'p1', tags: ['lander-red'], hold: 'LANDER_RED', delivery: {state: 'pending', branch: 'saved'}});
  const selected = await nextTask(withOrder(f));
  assert.equal(detailReads(f)[0].args.address, 'task:t2', 'the repair is read first');
  assert.equal(selected.candidate.id, 'task:t1', 'a repair without saved evidence gives way to the next listed Task');
  assert.ok(selected.selectionIssues.some(issue => issue.task === 'task:t2'));
});

test('requirement delivery keeps the client order: the list carries no server order and every open Task is read', async t => {
  const f = await fixture(t);
  const config = {...withOrder(f), delivery: 'requirement'};
  // The fixture has no Requirement branch, so the pass ends at its remote read. The list calls come first.
  await nextTask(config).catch(() => null);
  assert.equal(listCalls(f).filter(call => call.args.order !== undefined || call.args.blocked !== undefined).length, 0);
  assert.ok(detailReads(f).some(call => call.args.address.includes(',')), 'every open Task is read in detail');
  await assert.rejects(nextTask({...config, joppa: {...config.joppa, blocked: false}}), /joppa\.blocked needs joppa\.order and a delivery other than requirement/);
});

test('a Task the server marks as blocked is skipped as a candidate, and an archived blocker without a commit still replans', async t => {
  const f = await fixture(t);
  f.objects.get('task:t1').blocked = true;
  const selected = await nextTask(withOrder(f, {blocked: false}));
  assert.equal(listCalls(f).length, 1);
  assert.equal(listCalls(f)[0].args.blocked, undefined, 'the list sends no filter: held and replan reads keep every Task');
  assert.ok(listCalls(f)[0].args.fields.includes('blocked'));
  assert.equal(selected.candidate.id, 'task:t2');
  assert.equal(selected.selectionIssues.length, 0, 'a Task blocked by a live Task only waits');
  const archived = {...structuredClone(f.objects.get('task:t2')), address: 'task:gone'};
  archived.document.present = false;
  f.objects.set('task:gone', archived);
  f.queue.push('task:gone');
  f.objects.get('task:t1').document.links = [{relation: 'depends_on', blocking: true, target: 'task:gone'}];
  f.calls.length = 0;
  const next = await nextTask({...withOrder(f, {blocked: false}), launchLanes: false});
  assert.equal(next.selectionIssues[0]?.code, 'DEPENDENCY_REPLAN');
  assert.equal(next.selectionIssues[0]?.task, 'task:t1');
});

test('validateJoppa refuses a bad server order at load', async t => {
  const f = await fixture(t);
  for (const bad of [[], [[]], ['data.dependents'], ['data dependents desc'], ['dependents DESC'], 'dependents', {}, 7]) {
    assert.throws(() => validateJoppa(withOrder(f, {order: bad})), /joppa\.order must name server fields/);
  }
  assert.throws(() => validateJoppa(withOrder(f, {blocked: true})), /joppa\.blocked can only be false/);
  // The fixture config stops validateJoppa later, at its token file. The server order passes before that point.
  for (const config of [withOrder(f, {blocked: false}), f.run.config]) assert.throws(() => validateJoppa(config),
    error => !/joppa\.(order|blocked)/.test(error.message));
});
