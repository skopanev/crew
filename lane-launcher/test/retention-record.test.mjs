import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {terminalRecord} from '../retention-record.mjs';

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-retention-')));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const folder = path.join(root, 'run'), checkout = path.join(root, 'checkout');
  fs.mkdirSync(path.join(folder, 'artifacts'), {recursive: true});
  const launch = {config: {id: 'sample'}, task: 'task:sample', runFolder: path.join(folder, 'lane'),
    result: {status: 'failed', code: 2, released: true, finishedAt: '2020-01-01T00:00:00Z'}};
  const persist = () => fs.writeFileSync(path.join(folder, 'launch.json'), JSON.stringify(launch));
  persist();
  return {folder, checkout, launch, persist, record: () => terminalRecord(folder, {})};
}

test('retention keeps owned checkout evidence and permits cleanup after that checkout is gone', t => {
  const f = fixture(t);
  assert(f.record());
  fs.mkdirSync(f.checkout);
  const {dev, ino} = fs.lstatSync(f.checkout);
  f.launch.discardCheckout = {path: f.checkout, dev, ino}; f.persist();
  assert.equal(f.record(), null);
  const renamed = f.checkout + '-discarded'; fs.renameSync(f.checkout, renamed);
  f.launch.discardCheckout.discardedPath = renamed; f.persist();
  assert.equal(f.record(), null);
  fs.rmdirSync(renamed);
  assert(f.record());
  fs.mkdirSync(f.checkout);
  // A different recorded inode represents a checkout owned by a later run.
  f.launch.discardCheckout.ino = fs.lstatSync(f.checkout).ino + 1; f.persist();
  assert(f.record());
});

test('retention protects retained checkout records without optional discard ownership', t => {
  const f = fixture(t); fs.mkdirSync(f.checkout);
  f.launch.retained = {checkout: f.checkout}; f.persist();
  assert.equal(f.record(), null);
  fs.rmdirSync(f.checkout);
  assert(f.record());
});

test('retention protects a stopped run while recovery holds its lock or pending outcome', t => {
  const f = fixture(t), lock = path.join(f.folder, 'worker.lock');
  fs.mkdirSync(lock);
  assert.equal(f.record(), null);
  fs.rmdirSync(lock);
  f.launch.outcomeRecovery = {state: 'pending'}; f.persist();
  assert.equal(f.record(), null);
  f.launch.outcomeRecovery.state = 'confirmed'; f.persist();
  assert(f.record());
});
