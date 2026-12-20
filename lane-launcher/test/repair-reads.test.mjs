import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {claimReads, repairReader} from '../dependencies.mjs';
import {confirmRefresh} from '../target-refresh.mjs';

const address = 'task:sample';
const tool = 'joppa_objects';

test('repair history keeps its selectors and never populates or replaces the current cache', async () => {
  const calls = [];
  const read = (name, args) => {
    assert.equal(name, tool);
    calls.push(args);
    return args;
  };
  const lookup = repairReader(read, claimReads(read, [{address}]).object);
  const old = {address, revision: 3, fields: ['revision', 'present']};
  const versions = {address, all_versions: true, fields: ['revision']};
  assert.deepEqual(await lookup(tool, old), old);
  const live = await lookup(tool, {address});
  assert.equal(live.address, address);
  assert.equal(Object.hasOwn(live, 'revision'), false);
  assert.deepEqual(await lookup(tool, versions), versions);
  assert.deepEqual(await lookup(tool, old), old);
  assert.equal(await lookup(tool, {address}), live);
  assert.deepEqual(calls, [old, live, versions, old]);
});

test('a refresh rejects a current row returned for an explicit prior revision', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'history-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const historyFolder = path.join(root, 'history'), receipt = 'a'.repeat(64);
  const folder = path.join(historyFolder, 'group-returns', receipt);
  fs.mkdirSync(folder, {recursive: true});
  const pins = {status: 'review_only', kind: 'target_refresh', task: address, task_revision: 3, ac_revision: 2,
    repository: 'sample', branch: 'topic', target: 'main', source_head: 'a'.repeat(40), target_head: 'b'.repeat(40),
    tester_key: 'c'.repeat(64), source_sha256: 'd'.repeat(64), expected_tree: 'e'.repeat(40),
    prerequisite: 'f'.repeat(40), path: 'example.js', old_blob: '1'.repeat(40), new_blob: '2'.repeat(40),
    authorization: {approved: true}, previous_return: '3'.repeat(64)};
  fs.writeFileSync(path.join(folder, 'receipt.json'), JSON.stringify(pins));
  const node = {address, document: {present: true, revision: 4, data: {delivery: {group_return: {receipt}}}}};
  const read = repairReader((name, args) => {
    assert.equal(name, tool);
    assert.equal(args.address, address);
    assert.equal(args.revision, 3);
    return node;
  }, () => assert.fail('A revision read used the current cache'));
  await assert.rejects(confirmRefresh({sourceRoot: root, repairDelivery: {historyFolder}}, node, null,
    {reviewed: {}}, undefined, null, null, read), /Missing refresh history/);
});
