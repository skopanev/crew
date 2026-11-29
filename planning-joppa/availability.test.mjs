import test from 'node:test';
import assert from 'node:assert/strict';
import {availableCounts, availabilityLabel} from './availability.mjs';
import {normalizeSlots} from './slots.mjs';
import {slotsFixture} from '../lane-launcher/test-support/planner-slots.fixture.mjs';
import fs from 'node:fs';
import path from 'node:path';

test('native counts preserve profile filters and show overlaps separately without admission reads', async () => {
  const config = {workspace: 'fixture', admission_module: '/must/not/run.mjs', inputs: [
    {selection: {kind: 'work', parent: 'project:one', depth: 4, status: ['red', 'blue'], owner: 'owner',
      data: {stage: 'repair', enabled: true}}},
    {selection: {kind: ['work', 'criterion'], parent: 'project:one', depth: 5, data: {stage: 'plan'}}},
  ]};
  const before = structuredClone(config), calls = [];
  const result = await availableCounts(config, null, null, true, async args => {
    calls.push(args);
    return {total: args.depth === 4 ? 4 : 17};
  });
  assert.equal(result.text, ': repair 4 · plan 17');
  assert.equal(result.reads, 2);
  assert.ok(result.ms >= 0);
  assert.deepEqual(calls, config.inputs.map(profile => ({...profile.selection, workspace: 'fixture', assignee: '', count: true})));
  assert.deepEqual(config, before);
  assert.equal(availabilityLabel({available: result.text, skipped: 3}), 'available: repair 4 · plan 17 · skipped 3');
});

test('tag groups exclude any configured tag and duplicate native queries share one read', async () => {
  const config = normalizeSlots({workspace: 'fixture', workflow: '/path/workflow.yaml',
    selection: {kind: 'work', data: {stage: 'pending'}}, exclude_tags: ['human', 'paused'],
    slots: [{label: 'alpha', data: {area: 'one'}}, {label: 'beta', data: {area: 'one'}}]});
  const calls = [];
  const result = await availableCounts(config, null, null, true, async args => {
    calls.push(args);
    return {total: 12, groups: [{tags: null, count: 2}, {tags: [], count: 3},
      {tags: ['human'], count: 4}, {tags: ['paused', 'human'], count: 3}]};
  });
  assert.equal(result.text, ': alpha 5 · beta 5');
  assert.equal(result.repositorySlots, false);
  assert.equal(result.total, undefined, 'Non-repository slots retain the legacy unit queue');
  assert.equal(result.reads, 1);
  assert.deepEqual(calls, [{workspace: 'fixture', kind: 'work', data: {stage: 'pending', area: 'one'},
    assignee: '', group_by: ['tags']}]);
});

test('repository slots share one aggregate read and keep their native selection filters', async () => {
  const config = normalizeSlots({workspace: 'fixture', workflow: '/path/workflow.yaml', urgent_tag: 'urgent',
    selection: {kind: 'task', parent: 'domain:one', depth: 4, assignee: '', data: {delivery: {state: 'pending'}}},
    exclude_tags: ['stuck'], slots: [{label: 'back', data: {repository: 'backend'}},
      {label: 'app', data: {repository: 'app'}}, {label: 'infra', data: {repository: 'infra'}}]});
  const before = structuredClone(config), calls = [];
  const result = await availableCounts(config, null, null, false, async args => {
    calls.push(args); return {total: 12, groups: [{repository: 'backend', count: 10}, {repository: 'app', count: 2}]};
  });
  assert.equal(result.text, ': back 10 · app 2 · infra 0');
  assert.equal(result.reads, 1);
  assert.equal(calls.length, 1);
  assert.equal(result.total, 12);
  assert.equal(result.repositorySlots, true);
  assert.deepEqual(calls[0].group_by, ['repository']);
  assert.deepEqual(calls[0].data, {delivery: {state: 'pending'}});
  assert.deepEqual(calls[0].data_any, {repository: ['backend', 'app', 'infra']});
  assert.deepEqual(calls[0].data_none, {tags: ['stuck']});
  assert.equal(calls[0].assignee, '');
  assert.equal(calls[0].blocked, undefined, 'Lander does not enable the planner dependency filter');
  assert.equal(calls[0].tiers[1].parent, 'domain:one');
  assert.ok(!calls[0].fields && !calls[0].limit && !calls[0].cursor && !calls[0].address);
  assert.deepEqual(config, before);
  const overlap = structuredClone(config);
  overlap.inputs.push({...overlap.inputs[0], slot: 'same-back'});
  const repeated = await availableCounts(overlap, null, null, true,
    async () => ({total: 12, groups: [{repository: 'backend', count: 10}, {repository: 'app', count: 2}]}));
  assert.equal(repeated.total, 12, 'Two labels for one repository do not inflate the total queue');
});

test('a single repository slot has a native item total without repository grouping', async () => {
  const config = normalizeSlots({workspace:'fixture', workflow:'/path/workflow.yaml',
    selection:{kind:'task', data:{stage:'pending'}}, slots:[{label:'back', data:{repository:'backend'}}]});
  const result = await availableCounts(config, null, null, true, async args => {
    assert.equal(args.data.repository, 'backend');
    assert.equal(args.count, true);
    return {total:7};
  });
  assert.equal(result.repositorySlots, true);
  assert.equal(result.total, 7);
  assert.equal(result.reads, 1);
  assert.deepEqual(result.values, [{label:'back', value:7}]);
});

test('repository tag groups preserve exclusions and reject incomplete aggregates', async () => {
  const config = normalizeSlots({workspace: 'fixture', workflow: '/path/workflow.yaml',
    selection: {kind: 'task', data: {stage: 'pending'}}, exclude_tags: ['stuck'],
    slots: [{label: 'A', data: {repository: 'alpha'}}, {label: 'B', data: {repository: 'beta'}}]});
  const result = await availableCounts(config, null, null, true, async args => {
    assert.deepEqual(args.group_by, ['repository', 'tags']);
    return {total: 8, groups: [{repository: 'alpha', tags: [], count: 3},
      {repository: 'alpha', tags: ['stuck'], count: 4}, {repository: 'beta', tags: null, count: 1}]};
  });
  assert.equal(result.text, ': A 3 · B 1');
  for (const reply of [{total: 8, groups: []}, {total: 1, groups: [{repository: 'other', count: 1}]},
    {total: 2, groups: [{repository: 'alpha', count: -2}]}]) {
    const incomplete = await availableCounts(config, null, null, true, async () => reply);
    assert.equal(incomplete.text, ': A ? · B ?');
    assert.equal(incomplete.reads, 1);
  }
});

test('combined repository counts intersect the existing data_any repository scope', async () => {
  const config = normalizeSlots({workspace: 'fixture', workflow: '/path/workflow.yaml', urgent_tag: 'urgent',
    selection: {kind: 'task', data: {stage: 'pending'}, data_any: {repository: ['backend']}},
    slots: [{label: 'back', data: {repository: 'backend'}}, {label: 'app', data: {repository: 'app'}}]});
  const before = structuredClone(config), calls = [];
  const result = await availableCounts(config, null, null, true, async args => {
    calls.push(args);
    assert.deepEqual(args.data_any.repository, ['backend']);
    const rows = [{repository: 'backend', count: 3}, {repository: 'app', count: 7}]
      .filter(row => args.data_any.repository.includes(row.repository));
    return {total: rows.reduce((sum, row) => sum + row.count, 0), groups: rows};
  });
  assert.equal(result.text, ': back 3 · app 0');
  assert.equal(result.total, 3);
  assert.equal(calls.length, 1);
  assert.deepEqual(config, before);
});

test('failed or incomplete counts remain unknown and independent profiles still show their counts', async () => {
  const partial = await availableCounts({workspace: 'fixture', inputs: [
    {selection: {kind: 'work', data: {stage: 'repair'}, unsupported: true}},
    {selection: {kind: 'work', data: {stage: 'plan'}}},
  ]}, null, null, true, async args => {
    assert.equal(args.unsupported, undefined);
    return {total: 17};
  });
  assert.equal(partial.text, ': repair ? · plan 17');
  assert.equal(partial.reads, 1);
  for (const reply of [{}, {total: -1}, {total: 1.5}, {total: 2, groups: [{tags: [], count: 1}]},
    {total: 1, groups: [{count: 1}]}, {total: 1, groups: [{tags: ['ok', 3], count: 1}]}]) {
    const result = await availableCounts({workspace: 'fixture', selection: {kind: 'work'}, exclude_tags: ['human']},
      null, null, true, async () => reply);
    assert.equal(result.text, '?');
  }
  const result = await availableCounts({workspace: 'fixture', inputs: [
    {selection: {kind: 'work', data: {stage: 'repair'}}}, {selection: {kind: 'work', data: {stage: 'plan'}}},
  ]}, null, null, true, async args => {
    if (args.data.stage === 'repair') throw new Error('Unavailable');
    return {total: 17};
  });
  assert.equal(result.text, ': repair ? · plan 17');
  const unknown = await availableCounts({workspace: 'fixture', selection: {kind: 'work'}}, null, null, false, async () => ({total: 4}));
  assert.equal(unknown.text, '4', 'The server count remains visible during local claim recovery');
  assert.equal(availabilityLabel({available: '0'}), 'available 0');
});

test('the dashboard refreshes counts at full capacity and never counts claimed running items', async t => {
  const f = await slotsFixture(t, {concurrency: 1});
  const run = f.start();
  try {
    await run.until(() => f.starts().length === 1);
    const pass = f.starts()[0];
    f.objects.get(pass.address).document.data.assignee = 'crew-planning:fixture';
    fs.writeFileSync(path.join(pass.folder, 'artifacts/claim.json'), JSON.stringify({status: 'confirmed'}));
    await run.until(output => output.includes('available: A 1 · B 1'));
    const {slots, ...single} = f.config;
    f.write(single);
    await run.until(output => output.includes('available 2 · avg pace: ? · last 30 runs'));
    const start = f.calls.filter(call => call.args.count || call.args.group_by).length;
    f.objects.get('ac:a3').document.data.stage = 'done';
    await run.until(output => output.includes('available 1 · avg pace: ? · last 30 runs'));
    assert.ok(f.calls.filter(call => call.args.count || call.args.group_by).length > start);
    assert.equal(f.starts().length, 1, 'Counting does not bypass the concurrency limit');
    assert.ok(f.calls.filter(call => call.args.count).every(call => call.name === 'joppa_objects' &&
      call.args.assignee === '' && call.args.cursor === undefined && call.args.limit === undefined));
  } finally { await run.stop(); }
});


test('urgent data_any stage counts use the native tier scope', async () => {
  const calls = [];
  const config = {workspace: 'fixture', urgent_tag: 'urgent', urgent_stages: ['to_prepare', 'to_task'],
    selection: {kind: 'ac', parent: 'domain:wallet', data: {}, data_any: {stage: ['to_prepare', 'to_task']}}, exclude_tags: ['stuck']};
  const result = await availableCounts(config, null, null, true, async args => {calls.push(args); return {total: 7};});
  assert.equal(result.text, '7');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].data_any.stage, ['to_prepare', 'to_task']);
  assert.equal(calls[0].tiers.length, 4);
  assert.equal(calls[0].blocked, undefined);
});
