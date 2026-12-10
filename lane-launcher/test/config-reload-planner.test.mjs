// The planner dispatcher reloads its config only between passes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {configReloader} from '../config-reload.mjs';
import {plannerConfig} from '../../planning-joppa/planner-config.mjs';
import {plannerRows} from '../../planning-joppa/run-rows.mjs';
import {nextConfiguredItem} from '../../planning-joppa/queue.mjs';
import {batchItems} from '../../planning-joppa/flow-batch.mjs';
import {pause, plannerFixture} from '../test-support/config-reload.fixture.mjs';

const count = (text, pattern) => (text.match(pattern) || []).length;
const queueReads = f => f.calls.filter(call => call.name === 'joppa_objects' && !call.args.address && call.args.fields?.length).length;

test('planner reloads native filters between passes and stays quiet while the config is unchanged', async t => {
  const f = await plannerFixture(t, {selection: {kind: 'ac', data: {title: 'missing'}}});
  const run = f.start();
  await run.until(() => queueReads(f) >= 3);
  assert.deepEqual(f.passes(), []);
  f.write({...f.config, selection: {kind: 'ac', data: {title: 'AC 1'}}});
  await run.until(() => f.passes().includes('end'));
  assert.equal(f.passes().length, 2);
  assert.match(f.passes()[0], /"title": "AC 1"/);
  const quiet = queueReads(f);
  await run.until(() => queueReads(f) >= quiet + 2);
  assert.equal(f.passes().length, 2, 'The unchanged config does not repeat the completed pass');
  assert.equal(await run.stop(), 130);
});

test('invalid planner config shows CONFIG_INVALID, starts nothing and recovers when fixed', async t => {
  const f = await plannerFixture(t, {selection: {kind: 'ac', data: {title: 'AC 1'}}});
  const run = f.start();
  await run.until(() => f.passes().includes('end'));
  const checked = queueReads(f);
  await run.until(() => queueReads(f) > checked);
  f.write('{"workspace": "fixture", "secret-value-in-broken-file": ');
  await run.until(output => /CONFIG_INVALID: the file is not valid JSON/.test(output));
  const calls = f.calls.length, mark = run.mark();
  await pause(2200);
  assert.ok(count(run.since(mark), /CONFIG_INVALID/g) >= 1);
  assert.equal(f.calls.length, calls, 'An invalid config must not read the queue');
  assert.equal(f.passes().length, 2);
  assert.doesNotMatch(run.output(), /secret-value-in-broken-file/);
  f.write({...f.config, selection: {kind: 'ac', data: {title: 'AC 1'}}, interval_seconds: 'soon'});
  await run.until(output => /CONFIG_INVALID: interval_seconds must be 1 to 3600/.test(output));
  f.write({...f.config, selection: {kind: 'ac'}});
  await run.until(() => f.passes().length === 4);
  assert.equal(f.passes()[3], 'end');
  assert.match(f.passes()[2], /"kind": "ac"/);
  assert.equal(await run.stop(), 130);
});

test('locked planner identity changes show CONFIG_RESTART_REQUIRED and start nothing', async t => {
  const f = await plannerFixture(t, {selection: {kind: 'ac', data: {title: 'missing'}}});
  const run = f.start();
  await run.until(() => queueReads(f) > 0);
  for (const change of [{workspace: 'other'}, {runs_folder: path.join(f.root, 'other-runs')},
    {url: 'http://127.0.0.1:1/mcp'}, {mcp_command: ['node', 'broker.cjs']}]) {
    const mark = run.mark();
    // The new criterion is ready, but the locked change must hold every start.
    f.write({...f.config, selection: {kind: 'ac', data: {title: 'AC 1'}}, ...change});
    await run.until(output => /CONFIG_RESTART_REQUIRED/.test(output.slice(mark)));
    const calls = f.calls.length;
    await pause(1500);
    assert.equal(f.calls.length, calls, `${Object.keys(change)} must not read the queue`);
    assert.deepEqual(f.passes(), []);
    const back = queueReads(f);
    f.write(f.config);
    await run.until(() => queueReads(f) > back);
  }
  assert.equal(await run.stop(), 130);
});

test('a configured pass keeps its snapshot while the dispatcher reloads', async t => {
  const f = await plannerFixture(t, {selection: {kind: 'ac', data: {title: 'AC 1'}}}, 2);
  const run = f.start();
  await run.until(() => f.passes().length === 1);
  const mark = queueReads(f);
  f.write({...f.config, selection: {kind: 'ac'}});
  await pause(800);
  assert.equal(f.passes().length, 1, 'The active pass keeps its original snapshot');
  await run.until(() => f.passes().length >= 3);
  assert.equal(f.passes()[1], 'end', 'The reload waits for the active pass to end');
  assert.equal(JSON.parse(f.passes()[0].slice(6)).selection.data.title, "AC 1");
  await run.until(() => f.passes().length === 3);
  assert.match(f.passes()[2], /"kind": "ac"/);
  assert.equal(await run.stop(), 130);
});

test('an edit between the initial load and the reloader start is a change, not a cached baseline', t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-reload-'));
  t.after(() => fs.rmSync(folder, {recursive: true, force: true}));
  const file = path.join(folder, 'config.json'), parse = raw => JSON.parse(raw.toString('utf8'));
  fs.writeFileSync(file, '{"workspace": "w", "ac_ids": ["ac:a1"]}');
  const bytes = fs.readFileSync(file), initial = parse(bytes);
  fs.writeFileSync(file, '{"workspace": "w", "ac_ids": ["ac:a1", "ac:a2"]}');
  const reload = configReloader(file, parse, config => config.workspace, initial, bytes);
  const first = reload();
  assert.equal(first.reloaded, true);
  assert.deepEqual(first.config.ac_ids, ['ac:a1', 'ac:a2']);
  assert.equal(reload().reloaded, false);
});

test('a changed handoff digest stops the configured launcher before any claim or model', async t => {
  const f = await plannerFixture(t);
  const script = new URL('../../planning-joppa/launch.py', import.meta.url);
  const child = spawn('python3', [fileURLToPath(script), '--config', f.configFile, '--item-id', 'ac:a1'],
    {env: {...f.env, PLANNING_JOPPA_HANDOFF_DIGEST: 'stale'}});
  let error = ''; child.stderr.on('data', data => error += data);
  assert.equal(await new Promise(resolve => child.once('close', resolve)), 75);
  assert.match(error, /config changed after the dispatcher selected/);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.passes(), []);
});

test('a genuine pass failure stays attempted', async t => {
  const pass = '#!/bin/sh\nprintf \'start %s\\n\' "$5" >> "$TEST_PASSES"\nexit 2\n';
  const f = await plannerFixture(t, {selection: {kind: 'ac', data: {title: 'AC 1'}}}, 0, pass);
  const run = f.start();
  await run.until(() => f.passes().length === 1);
  const checked = queueReads(f);
  await run.until(() => queueReads(f) >= checked + 3);
  assert.deepEqual(f.passes(), ['start ac:a1']);
  assert.equal(await run.stop(), 130);
});

test('a configured flow selects one ordered native item, skips excluded and started items and passes --item-id', async t => {
  const pass = '#!/bin/sh\nprintf \'start %s %s\\n\' "$4" "$5" >> "$TEST_PASSES"\n';
  const workflow = path.join(os.tmpdir(), `crew-flow-${process.pid}-${Date.now()}`, 'workflow.yaml');
  fs.mkdirSync(path.dirname(workflow));
  fs.writeFileSync(workflow, 'nodes: {}\n');
  t.after(() => fs.rmSync(path.dirname(workflow), {recursive: true, force: true}));
  const flow = {workflow, selection: {kind: 'ac'}, order: [{field: 'title', direction: 'desc'}],
    exclude_children: {kind: 'task', data: {title: '[02] Task 2'}}};
  const f = await plannerFixture(t, flow, 0, pass);
  f.queue.push('task:t2');
  // A finished run that left ac:a1 at its current revision is not repeated. ac:a2 has an excluded direct child.
  // The run started at revision 2; its claim and release left revision 3.
  const artifacts = path.join(f.config.runs_folder, '2026-11-14_10-00-00-done', 'artifacts');
  fs.mkdirSync(artifacts, {recursive: true});
  fs.writeFileSync(path.join(artifacts, 'input.json'), JSON.stringify({workspace: 'fixture',
    selected: {address: 'ac:a1', current_revision: 2, document: {data: {title: 'Configured title'}}}}));
  fs.writeFileSync(path.join(artifacts, 'result.json'), JSON.stringify({status: 'published', selected_revision: 3, item_revisions: {'ac:a1': 3, 'ac:a3': 5}}));
  const run = f.start();
  await run.until(() => f.calls.some(call => call.args.parent === 'ac:a2'));
  assert.deepEqual(f.passes(), [], 'The excluded child prevents a dispatcher start');
  f.write({...f.config, exclude_children: {kind:'task',data:{title:'no such task'}}});
  await run.until(() => f.passes().length === 1);
  assert.deepEqual(f.passes(), ['start --item-id ac:a2']);
  assert.equal(f.calls.some(call => call.name === 'joppa_batch'), false);
  assert.equal(f.calls.some(call => call.args.address), false);
  assert.equal(await run.stop(), 130);
  for (const [direction, first] of [['desc', 'ac:a2'], ['asc', 'ac:a1']]) {
    const config = {...f.config, ...flow, exclude_children: undefined, order: [{field: 'title', direction}]};
    assert.equal((await nextConfiguredItem(config, f.config.token_file)).next.address, first);
  }
  const filtered = {...f.config, ...flow, exclude_children: undefined, exclude_tags: ['source-gap-owner']};
  f.objects.get('ac:a2').document.data.tags = ['keep', 'source-gap-owner'];
  assert.equal((await nextConfiguredItem(filtered, f.config.token_file)).next.address, 'ac:a1');
  f.objects.get('ac:a1').document.data.tags = ['source-gap-owner'];
  assert.equal((await nextConfiguredItem(filtered, f.config.token_file)).next, null);
  for (const bad of [{workflow: 'workflow.yaml'}, {selection: {data: {}}}, {selection: {kind: 'ac', fields: ['data']}},
    {exclude_children: {parent: 'ac:a1'}}, {exclude_tags: 'not-a-list'}, {order: [{field: 'title', direction: 'up'}]}, {ac_ids: ['ac:a1']}]) {
    assert.throws(() => plannerConfig(f.configFile, {}, Buffer.from(JSON.stringify({...f.config, ...flow, ...bad}))),
      /workflow|selection|exclude_children|exclude_tags|order|ac_ids/);
  }
});

test('configured value order ranks computed fields and keeps unlisted items eligible', async t => {
  const f = await plannerFixture(t);
  const workflow = path.join(f.root, 'workflow.yaml');
  fs.writeFileSync(workflow, 'nodes: {}\n');
  const template = structuredClone(f.objects.get('ac:a1'));
  for (const [index, tone] of ['green', 'orange', 'blue', 'yellow'].entries()) {
    const node = structuredClone(template);
    node.address = `ac:a${index + 1}`; node.status.tone = tone;
    f.objects.set(node.address, node);
  }
  const config = {...f.config, workflow, selection: {kind: 'ac'},
    order: [{field: 'status', direction: 'asc', values: ['blue', 'orange', 'green']}]};
  const seen = new Set();
  for (const address of ['ac:a3', 'ac:a2', 'ac:a1', 'ac:a4']) {
    const selected = await nextConfiguredItem(config, config.token_file, undefined, row => seen.has(row.address), {}, {freeSlots: 4});
    assert.equal(selected.count, 4); assert.equal(selected.next.address, address); seen.add(address);
  }
  assert.equal((await nextConfiguredItem(config, config.token_file, undefined, row => seen.has(row.address), {}, {freeSlots: 4})).next, null);
  assert.ok(f.calls.filter(call => call.name === 'joppa_objects').every(call => call.args.fields.includes('status')));
  const descending = {...config, order: [{...config.order[0], direction: 'desc'}]};
  assert.equal((await nextConfiguredItem(descending, config.token_file)).next.address, 'ac:a4');
  for (const values of [[], ['blue', 'blue'], [''], [1], 'blue']) {
    assert.throws(() => plannerConfig(f.configFile, {}, Buffer.from(JSON.stringify({...config,
      order: [{field: 'status', direction: 'asc', values}]}))), /order/);
  }
});

test('configured batches wait for distinct units or the oldest timestamp within their group', async t => {
  const f = await plannerFixture(t);
  const config = {...f.config, workflow: '/tmp/workflow.yaml', selection: {kind: 'ac'},
    batch: {size: 3, min_size: 3, by: 'data.repository', unit_field: 'data.delivery.branch',
      max_wait_seconds: 900, age_field: 'data.delivery.pushed_at'}};
  for (const id of ['ac:a1', 'ac:a2']) Object.assign(f.objects.get(id).document.data,
    {repository: 'service', delivery: {branch: 'same', pushed_at: new Date().toISOString()}});
  assert.equal((await nextConfiguredItem(config, f.config.token_file)).next, null);
  f.objects.get('ac:a2').document.data.delivery.pushed_at = new Date(Date.now() - 901_000).toISOString();
  assert.equal((await nextConfiguredItem(config, f.config.token_file)).next.address, 'ac:a1');
  assert.equal((await nextConfiguredItem(config, f.config.token_file, undefined, row => row.address === 'ac:a2')).next, null);
  f.objects.get('ac:a2').document.data.repository = 'other';
  assert.equal((await nextConfiguredItem(config, f.config.token_file)).next.address, 'ac:a2');
  const rows = [40, 20, 10].flatMap((count, branch) => Array.from({length: count}, (_, id) =>
    ({id, 'data.delivery': {branch: String(branch)}})));
  const packed = batchItems(config.batch, rows);
  assert.equal(packed.length, 50);
  assert.deepEqual([...new Set(packed.map(row => row['data.delivery'].branch))], ['0', '2']);
  assert.throws(() => batchItems(config.batch, Array.from({length: 51}, () => rows[0])), /anchor unit exceeds/);
  const template = structuredClone(f.objects.get('ac:a1'));
  f.objects.delete('ac:a1'); f.objects.delete('ac:a2');
  for (let index = 0; index < 55; index++) {
    const node = structuredClone(template), old = index >= 45;
    node.address = `ac:${old ? 'b' : 'a'}${index}`;
    node.document.data.delivery = {branch: old ? 'aged' : 'fresh',
      pushed_at: new Date(Date.now() - (old ? 901_000 : 0)).toISOString()};
    f.objects.set(node.address, node);
  }
  assert.match((await nextConfiguredItem(config, f.config.token_file)).next.address, /^ac:b/);
});
