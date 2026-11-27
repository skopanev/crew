import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {save} from '../runtime.mjs';
import {clearPreviousCheckout} from '../prelaunch-checkout.mjs';
import {prepareDiscardCheckout} from '../failed-checkout.mjs';
import {laneGit} from '../retained-checkout.mjs';
import {reuseFixture, git} from '../test-support/retained-checkout.fixture.mjs';

test('saves committed, dirty and untracked work before a fresh checkout can start', async t => {
  const f = await reuseFixture(t), {run, prior, dir, checkout} = f;
  run.config.discardFailedWorktree = true;
  const {dev, ino} = fs.statSync(checkout);
  prior.discardCheckout = {path: checkout, dev, ino}; f.savePrior();
  run.recoveryBase = fs.readFileSync(path.join(checkout, '.git/lane-base'), 'utf8').trim();
  fs.writeFileSync(path.join(checkout, 'a.txt'), 'unfinished change\n');
  fs.writeFileSync(path.join(checkout, 'new.txt'), 'untracked work\n');
  fs.writeFileSync(path.join(checkout, '.git/index.lock'), '');
  fs.writeFileSync(path.join(f.f.root, 'bin/lsof'), '#!/bin/sh\nexit 1\n', {mode: 0o755});
  const head = git(checkout, 'rev-parse', 'HEAD');
  let saved = 0;
  clearPreviousCheckout(run, dir, () => { saved++; }, () => {});
  assert.ok(saved >= 2);
  assert.equal(fs.existsSync(checkout), false);
  assert.equal(git(run.repository.path, 'rev-parse', run.prelaunchRecovery.ref), head);
  const patch = fs.readFileSync(run.prelaunchRecovery.patch, 'utf8');
  assert.match(patch, /unfinished change/); assert.match(patch, /untracked work/);
  assert.equal(fs.readFileSync(path.join(path.dirname(run.prelaunchRecovery.patch), 'stale-index.lock'), 'utf8'), '');
  assert.equal(run.prelaunchRecovery.removed, true);
  assert.ok(prepareDiscardCheckout(run, () => {}));
  assert.deepEqual(fs.readdirSync(checkout), []);
});

test('recovers a confirmed released repair checkout only with every repair marker', async t => {
  const f = await reuseFixture(t), {run, prior, dir, checkout} = f;
  run.config.discardFailedWorktree = true;
  run.config.delivery = 'branch';
  run.recoveryBase = fs.readFileSync(path.join(checkout, '.git/lane-base'), 'utf8').trim();
  const {dev, ino} = fs.statSync(checkout);
  prior.discardCheckout = {path: checkout, dev, ino};
  prior.repairDelivery = {branch: 'original-task-branch'};
  prior.releaseConfirmed = true;
  prior.result = {status: 'failed', code: 2, repairPending: true, released: true};
  for (const key of ['repairDelivery', 'releaseConfirmed', 'repairPending', 'released']) {
    const holder = key in prior ? prior : prior.result, saved = holder[key];
    delete holder[key]; f.savePrior();
    assert.throws(() => clearPreviousCheckout(run, dir, () => {}, () => {}), /still holds|No matching/);
    assert.equal(fs.existsSync(checkout), true);
    holder[key] = saved;
  }
  prior.result.held = true; f.savePrior();
  assert.throws(() => clearPreviousCheckout(run, dir, () => {}, () => {}), /No matching/);
  delete prior.result.held; f.savePrior();
  fs.writeFileSync(path.join(checkout, 'a.txt'), 'Unfinished repair\n');
  fs.writeFileSync(path.join(checkout, 'repair.txt'), 'New repair work\n');
  const head = git(checkout, 'rev-parse', 'HEAD');
  clearPreviousCheckout(run, dir, () => {}, () => {});
  assert.equal(fs.existsSync(checkout), false);
  assert.equal(git(run.repository.path, 'rev-parse', run.prelaunchRecovery.ref), head);
  const patch = fs.readFileSync(run.prelaunchRecovery.patch, 'utf8');
  assert.match(patch, /Unfinished repair/);
  assert.match(patch, /New repair work/);
});

test('a second repair attempt clears the failed repair checkout while the first delivered lane stays in the runs', async t => {
  const f = await reuseFixture(t), {run, prior, dir, checkout} = f;
  run.config.discardFailedWorktree = true;
  run.config.delivery = 'branch';
  run.recoveryBase = fs.readFileSync(path.join(checkout, '.git/lane-base'), 'utf8').trim();
  const {dev, ino} = fs.statSync(checkout);
  Object.assign(prior, {discardCheckout: {path: checkout, dev, ino}, repairDelivery: {branch: 'original-task-branch'}, releaseConfirmed: true});
  prior.result = {status: 'failed', code: 2, repairPending: true, released: true};
  f.savePrior();
  // The first lane delivered the branch of the same Task. Joppa confirmed the pending delivery. Its run stays in the folder.
  const {blockRequest, retained, discardCheckout, repairDelivery, releaseConfirmed, ...rest} = prior;
  const first = {...rest, createdAt: '2026-11-13T09:00:00.000Z', pendingDeliveryRequest: {workspace: 'fixture'}, pendingDeliveryConfirmed: true,
    result: {code: 0, status: 'DONE', pendingDelivery: true, tasks: [{address: 'task:t1', status: 'pending'}], finishedAt: '2026-11-13T09:30:00.000Z'}};
  const firstDir = path.join(run.config.stateDir, 'runs', randomUUID()), firstFile = path.join(firstDir, 'launch.json');
  fs.mkdirSync(firstDir, {recursive: true});
  save(firstFile, {...first, pendingDeliveryConfirmed: false});
  assert.throws(() => clearPreviousCheckout(run, dir, () => {}, () => {}), /still holds/, 'a delivery that waits for the confirmation of Joppa still holds its Task');
  save(firstFile, first);
  assert.doesNotThrow(() => clearPreviousCheckout(run, dir, () => {}, () => {}));
  assert.equal(fs.existsSync(checkout), false);
});

test('keeps active, foreign, replaced and unrecoverable checkouts', async t => {
  const f = await reuseFixture(t), {run, prior, dir, checkout} = f;
  run.config.discardFailedWorktree = true;
  run.recoveryBase = fs.readFileSync(path.join(checkout, '.git/lane-base'), 'utf8').trim();
  const state = path.join(path.dirname(prior.runFolder), 'launch.json');
  prior.result = null; f.savePrior();
  assert.throws(() => clearPreviousCheckout(run, dir, () => {}, () => {}), /still holds/);
  prior.result = {status: 'failed', code: 2, blockConfirmed: true};
  prior.repository = {...prior.repository, path: path.join(f.f.root, 'other')}; f.savePrior();
  assert.throws(() => clearPreviousCheckout(run, dir, () => {}, () => {}), /No matching/);
  prior.repository = run.repository;
  prior.discardCheckout = {path: checkout, dev: 0, ino: 0}; f.savePrior();
  assert.throws(() => clearPreviousCheckout(run, dir, () => {}, () => {}), /identity changed/);
  const {dev, ino} = fs.statSync(checkout); prior.discardCheckout = {path: checkout, dev, ino}; f.savePrior();
  git(checkout, 'checkout', '-qb', 'foreign');
  fs.writeFileSync(path.join(checkout, '.git/index.lock'), '');
  assert.throws(() => clearPreviousCheckout(run, dir, () => {}, () => {}), /another branch/);
  assert.equal(fs.existsSync(path.join(checkout, '.git/index.lock')), true);
  assert.throws(() => laneGit(checkout, {metadataOnly: true})('symbolic-ref', 'HEAD', 'refs/heads/changed'), /metadata commands/);
  fs.unlinkSync(path.join(checkout, '.git/index.lock'));
  git(checkout, 'checkout', '-q', `ticket-${run.executionId}`);
  fs.writeFileSync(path.join(checkout, '.git/index.lock'), 'not empty');
  assert.throws(() => clearPreviousCheckout(run, dir, () => {}, () => {}), /lock needs inspection/);
  fs.writeFileSync(path.join(checkout, '.git/index.lock'), '');
  fs.writeFileSync(path.join(f.f.root, 'bin/lsof'), '#!/bin/sh\necho p123\n', {mode: 0o755});
  assert.throws(() => clearPreviousCheckout(run, dir, () => {}, () => {}), /lock has no owner/);
  const originalGit = path.join(checkout, '.git'), heldGit = path.join(f.f.root, 'held-git');
  fs.renameSync(originalGit, heldGit);
  fs.symlinkSync(path.join(run.repository.path, '.git'), originalGit);
  const foreignLock = path.join(run.repository.path, '.git/index.lock');
  fs.writeFileSync(foreignLock, '');
  assert.throws(() => clearPreviousCheckout(run, dir, () => {}, () => {}), /private Git directory/);
  assert.equal(fs.existsSync(foreignLock), true);
  assert.equal(fs.existsSync(checkout), true);
  assert.equal(JSON.parse(fs.readFileSync(state)).task, run.task);
});
