import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fixture} from './fixtures/joppa-stdio.mjs';
import {callJoppa, readDetails} from '../joppa-api.mjs';
import {contractDigest} from '../joppa.mjs';
import {nodeStage} from '../joppa-nodes.mjs';

test('flat reads preserve authored links and native test evidence', async t => {
  const f = fixture(t), stateFile = path.join(f.root, 'state.json');
  const object = {address: 'work:one', kind: 'work', current_revision: 3,
    remote_links_revision: 0, computed: {stage: 'review'},
    document: {revision: 3, parent: 'criterion:a', present: true,
      data: {body: 'Goal: Example', note: null, projects: [], title: 'Example'},
      links: [{blocking: true, relation: 'depends_on', revision: 2, target: 'work:before'}]},
    process: {}, annotations: {comments: {}}};
  const testNode = {...structuredClone(object), address: 'check:bound', kind: 'check',
    status: {tone: 'green'}, result: {address: 'example.test.js > passes', status: 'pass', commit: 'a'.repeat(40)}};
  testNode.document.data = {title: testNode.result.address};
  const state = {flat: true, compact: true, sparse: true, objects: {[object.address]: object, [testNode.address]: testNode}};
  const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));
  save();
  const call = (tool, args) => callJoppa('https://service.invalid/mcp', undefined, tool,
    {workspace: 'sample', ...args}, {mcpCommand: [...f.command, stateFile]});
  const detail = await call('joppa_objects', {address: object.address});
  assert.equal(contractDigest(detail), contractDigest(object));
  assert.deepEqual(detail.document, object.document);
  assert.deepEqual(detail.computed, {stage: 'review'});
  assert.equal(nodeStage(detail), 'review');
  assert.equal(detail.document.data.stage, undefined);
  object.computed.stage = 'done';
  save();
  const computedChange = await call('joppa_objects', {address: object.address});
  assert.equal(nodeStage(computedChange), 'done');
  assert.equal(contractDigest(computedChange), contractDigest(detail));
  assert.equal(detail.review_required, undefined);
  assert.equal(detail.process.assignee, undefined);
  assert.equal(detail.contract_revision, undefined);
  const testDetail = await call('joppa_objects', {address: testNode.address});
  assert.equal(testDetail.document.parent, 'criterion:a');
  assert.equal(testDetail.document.data.title, 'example.test.js > passes');
  assert.deepEqual(testDetail.result, testNode.result);
  assert.equal(testDetail.status.tone, 'green');
  state.sparse = false;
  state.responses = {joppa_objects: {items: [object, testNode]}};
  save();
  const many = await readDetails('https://service.invalid/mcp', undefined, {workspace: 'sample'},
    [object.address, testNode.address], {mcpCommand: [...f.command, stateFile]});
  assert.equal(nodeStage(many.get(object.address)), 'done');
  assert.equal(many.get(object.address).document.data.stage, undefined);
  delete state.responses;
  object.document.present = false;
  object.document.links[0].revision = 3;
  save();
  const changed = await call('joppa_objects', {address: object.address});
  assert.equal(changed.document.present, false);
  assert.notEqual(contractDigest(changed), contractDigest(detail));
});

test('single and batch detail reads keep selected paths and omit full data', async t => {
  const f = fixture(t), file = path.join(f.root, 'state.json'), url = 'https://service.invalid/mcp';
  const fields = ['revision', 'present', 'parent', 'data.stage', 'data.assignee', 'result.status', 'result.commit'];
  const options = {mcpCommand: [...f.command, file], fields};
  const item = {address: 'check:one', revision: 3, present: true, parent: 'criterion:one',
    'data.stage': null, 'data.assignee': null, 'result.status': 'pass', 'result.commit': 'a'.repeat(40)};
  const work = {...item, address: 'work:two', 'data.stage': 'done', 'result.status': null, 'result.commit': null};
  fs.writeFileSync(file, JSON.stringify({responses: {joppa_objects: {items: [work, item]}}}));
  const details = await readDetails(url, undefined, {}, [item.address, work.address], options);
  assert.deepEqual(details.get(item.address).result, {status: 'pass', commit: 'a'.repeat(40)});
  assert.equal(details.get(work.address).result, undefined);
  assert.equal(details.get(work.address).document.data.stage, 'done');
  fs.writeFileSync(file, JSON.stringify({objects: {[item.address]: item}}));
  const single = await callJoppa(url, undefined, 'joppa_objects', {address: item.address, fields}, options);
  assert.deepEqual(single, details.get(item.address));
  const calls = fs.readFileSync(f.calls, 'utf8').trim().split('\n').map(line => JSON.parse(line).arguments.fields);
  assert.deepEqual(calls, [fields, fields]);
  delete item['data.assignee'];
  fs.writeFileSync(file, JSON.stringify({objects: {[item.address]: item}}));
  await assert.rejects(callJoppa(url, undefined, 'joppa_objects', {address: item.address, fields}, options), /missing/);
});
