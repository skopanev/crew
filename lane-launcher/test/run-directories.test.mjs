import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {runDirectories, readRun} from '../runtime.mjs';

function fixture(t) {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-run-inventory-'));
  t.after(() => fs.rmSync(state, {recursive: true, force: true}));
  const root = path.join(state, 'runs');
  fs.mkdirSync(root);
  return {state, root};
}

// Remove the entry after the real directory read, before the inventory can stat it.
function removeAfterListing(root, name, action) {
  const original = fs.readdirSync;
  fs.readdirSync = function (folder, ...args) {
    const entries = original.call(this, folder, ...args);
    if (folder === root) fs.rmSync(path.join(root, name), {recursive: true});
    return entries;
  };
  try { return action(); }
  finally { fs.readdirSync = original; }
}

test('a service lock removed during enumeration does not hide a real run', t => {
  const {state, root} = fixture(t), run = path.join(root, 'sample-run');
  fs.mkdirSync(run);
  fs.writeFileSync(path.join(run, 'launch.json'), JSON.stringify({task: 'task:sample'}));
  fs.mkdirSync(path.join(root, '.retention.lock'));
  fs.mkdirSync(path.join(root, '.service-state'));
  fs.writeFileSync(path.join(root, '.retention-last.json'), '{}');
  const inventory = removeAfterListing(root, '.retention.lock', () =>
    runDirectories(state).map(folder => readRun(path.join(folder, 'launch.json'))));
  assert.deepEqual(inventory, [{task: 'task:sample'}]);
});

test('missing real runs and invalid run records still stop inventory reads', t => {
  const {state, root} = fixture(t), run = path.join(root, 'sample-run');
  fs.mkdirSync(run);
  assert.throws(() => removeAfterListing(root, 'sample-run', () => runDirectories(state)), {code: 'ENOENT'});
  fs.mkdirSync(run);
  const readInventory = () => runDirectories(state).map(folder => readRun(path.join(folder, 'launch.json')));
  assert.throws(readInventory, {code: 'ENOENT'});
  fs.writeFileSync(path.join(run, 'launch.json'), '{invalid');
  assert.throws(readInventory, SyntaxError);
});
