import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {checkMergeConflict} from '../lander/merge-conflict.mjs';
import {branchUnits} from '../lander/candidate-policy.mjs';
import {git as localGit, merge, remoteHeads} from '../lander/git.mjs';
import {mergeUnits, confirmConflicts} from '../lander/merge-units.mjs';

const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'merge-check-')));
const root = path.join(folder, 'repo');
fs.mkdirSync(root);
for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
const git = (...args) => execFileSync('git', ['-c', 'user.name=Sample', '-c', 'user.email=sample@example.invalid',
  ...args], {cwd: root, encoding: 'utf8'}).trim();

try {
  git('init', '-q', '--template=', '-b', 'main');
  git('config', 'user.name', 'Sample');
  git('config', 'user.email', 'sample@example.invalid');
  git('remote', 'add', 'origin', root);
  const change = value => {
    fs.writeFileSync(path.join(root, 'line\nbreak'), value + '\n');
    git('add', '--', 'line\nbreak');
    git('commit', '-qm', value);
    return git('rev-parse', 'HEAD');
  };
  const base = change('base'), target = change('target');
  git('switch', '-q', '--detach', base);
  const head = change('topic');
  fs.writeFileSync(path.join(root, 'line\nbreak'), 'local\n');
  const index = git('write-tree');
  assert.deepEqual(checkMergeConflict(root, target, head), {ok: true, conflict: true, paths: ['line\nbreak']});
  assert.deepEqual(checkMergeConflict(root, base, head), {ok: true, conflict: false, paths: []});
  const unknown = {ok: false, conflict: false, paths: []};
  const missing = 'f'.repeat(head.length);
  for (const bad of [missing, head.slice(0, 12), 'HEAD', '--help', null]) {
    assert.deepEqual(checkMergeConflict(root, target, bad), unknown);
  }
  assert.deepEqual(checkMergeConflict(path.join(root, 'absent'), target, head), unknown);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('write-tree'), index);
  assert.equal(fs.readFileSync(path.join(root, 'line\nbreak'), 'utf8'), 'local\n');

  for (const [landed, confirmed] of [[target, true], [head, false], [missing, false]]) {
    const pin = {address: 'task:sample', branch: 'topic', head};
    const proof = {base, branch: pin.branch, tip: head};
    const state = {base, landed, checkout: root, target: 'main', pins: [pin],
      failed: {[pin.address]: 'MERGE_CONFLICT'}, targetConflicts: {[pin.address]: proof}};
    const refs = new Map([['refs/heads/main', landed], ['refs/heads/topic', head]]);
    confirmConflicts(state, () => refs);
    if (confirmed) {
      assert.equal(state.failed[pin.address], 'MERGE_CONFLICT');
      assert.equal(proof.confirmedTarget, target);
    } else {
      assert.equal(state.failed[pin.address], undefined);
      assert.equal(state.deferred[0].reason, 'BATCH_INTERACTION');
    }
  }

  git('branch', 'topic', head);
  git('restore', '--', '.');
  const pin = {address: 'task:sample', branch: 'topic', head};
  const trial = (pins, refs = remoteHeads, capacity = ['false']) => {
    const state = {checkout: root, base: target, target: 'main', pins};
    const repo = {path: root, branchGateCommands: ['true'], gateCommands: ['true'], gateTimeoutSeconds: 15,
      branchCheckTimeoutSeconds: 30, branchCheckCapacityCommand: capacity};
    const accepted = [], failed = {};
    const stop = mergeUnits(state, repo, pins, folder, {branchGates: true, accepted, failed, deferred: new Map(),
      helpers: {git: localGit, merge, branchUnits, remoteHeads: refs}});
    return {state, accepted, failed, stop};
  };
  // The failing capacity probe must never run when the only unit has a proven conflict.
  const excluded = trial([pin]);
  assert.equal(excluded.stop.pending, 'TASK_REJECTED');
  assert.equal(excluded.failed[pin.address], 'MERGE_CONFLICT');
  assert.deepEqual(excluded.state.targetConflicts[pin.address], {base: target, branch: 'topic', tip: head});
  for (const refs of [() => { throw Error('offline'); }, () => new Map([['refs/heads/main', target], ['refs/heads/topic', base]]),
    () => new Map([['refs/heads/main', base], ['refs/heads/topic', head]])]) {
    const result = trial([pin], refs);
    assert.deepEqual(result.failed, {});
    assert.equal(result.stop.pending, 'GATE_INTERRUPTED');
  }
  assert.equal(trial([pin, {...pin, address: 'task:second'}]).stop.pending, 'GATE_INTERRUPTED');
  git('switch', '-q', '--detach', base);
  fs.writeFileSync(path.join(root, 'extra'), 'added\n');
  git('add', 'extra');
  git('commit', '-qm', 'independent');
  const other = {address: 'task:other', branch: 'independent', head: git('rev-parse', 'HEAD')};
  git('branch', other.branch, other.head);
  const mixed = trial([pin, other], remoteHeads, ['printf', '{"free":1}']);
  assert.equal(mixed.stop, undefined);
  assert.deepEqual(mixed.accepted, [other]);
  assert.deepEqual(mixed.failed, {[pin.address]: 'MERGE_CONFLICT'});
  assert.deepEqual(mixed.state.branchChecks.map(row => row.tasks), [[other.address]]);
  assert.equal(mixed.state.branchChecks[0].passed, true);

  const migration = 'packages/db/migrations/meta/file';
  const commit = (value, extra) => {
    fs.mkdirSync(path.dirname(path.join(root, migration)), {recursive: true});
    fs.writeFileSync(path.join(root, migration), value);
    if (extra) fs.writeFileSync(path.join(root, 'regular'), value);
    git('add', '--', '.');
    git('commit', '-qm', value);
    return git('rev-parse', 'HEAD');
  };
  git('switch', '-q', '--detach', base);
  const left = commit('left', true);
  git('switch', '-q', '--detach', base);
  const right = commit('right', false), both = commit('both', true);
  assert.deepEqual(checkMergeConflict(root, left, right), {ok: true, conflict: true, paths: [migration]});
  assert.deepEqual(checkMergeConflict(root, left, right, {migrationRenumber: true}), unknown);
  assert.deepEqual(checkMergeConflict(root, left, both, {migrationRenumber: true}),
    {ok: true, conflict: true, paths: ['regular']});
} finally {
  fs.rmSync(folder, {recursive: true, force: true});
}
