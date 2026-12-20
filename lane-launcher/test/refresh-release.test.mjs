import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {contractDigest} from '../joppa-common.mjs';
import {confirmRefreshHistory, refreshReleases} from '../refresh-release.mjs';
import {laneAssignee} from '../claim-files.mjs';

test('only an unimported clean refresh can resume at the next claim revision', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'refresh-')));
  t.after(() => fs.rmSync(root, {force: true, recursive: true}));
  const config = {workspace: 'sample', id: 'example', sourceRoot: root, stateDir: root, joppa: {url: 'sample'},
    repairDelivery: {maxAttempts: 2, attemptField: 'attempt', parentStage: 'ready', redTag: 'red'}};
  const task = 'task:sample', address = 'ac:sample', runId = randomUUID(), assignee = laneAssignee(runId);
  const marker = {digest: 'a'.repeat(64)}, attempt = {count: 2};
  const plan = {revision: 4, attempt, stage: 'ready', reviewed: {tester: {kind: 'target_refresh'}}};
  const group = {...marker, base: 'b'.repeat(40), reviewParent: [address, 2], reviewed: plan.reviewed};
  const row = (revision, data) => ({address: task, current_revision: revision, document: {revision, parent: address,
    data: {stage: 'ready', tags: ['red'], delivery: {group_return: marker}, attempt, ...data}}});
  const ready = row(5), held = row(6, {assignee}), released = row(7, {infra_failures: 1});
  const eligible = node => refreshReleases(config, node, root, plan, marker);
  assert.equal(eligible(ready), true);
  assert.equal(eligible(held), true);
  assert.equal(eligible(released), false);
  const receipt = {task, ...marker, claim: 6, released: 7, contract: contractDigest(ready), attempt, request: randomUUID(), count: 1};
  const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value), {mode: 0o600});
  write(path.join(root, 'infra-7.json'), receipt);
  assert.equal(eligible(released), true);
  assert.equal(eligible(row(8, {infra_failures: 1, assignee: 'next'})), true);
  assert.equal(eligible(row(8, {infra_failures: 1})), false);
  assert.equal(eligible(row(7, {infra_failures: 3})), false);
  assert.equal(eligible(row(7, {infra_failures: 1, attempt: {count: 1}})), false);
  assert.equal(eligible(row(7, {infra_failures: 1, tags: ['red', 'paused']})), false);
  plan.reviewed.tester.kind = 'refresh_conflict';
  assert.equal(eligible(released), false);
  plan.reviewed.tester.kind = 'target_refresh';
  const dir = path.join(root, 'crew-dispatchers', config.id, 'runs', runId), control = path.join(dir, 'host-control-demo');
  const runFolder = path.join(control, 'runs'), native = path.join(runFolder, 'example-run'), art = path.join(native, 'artifacts');
  fs.mkdirSync(art, {recursive: true});
  const batch = (request_id, revision, data) => ({workspace: 'sample', request_id,
    operations: [{command: {op: 'save_object', kind: 'task', id: 'sample', revision, data}}]});
  const claim = {claimed: true, runId, assignee, tasks: [{address: task, revision: 6, digest: receipt.contract,
    parent: {address, revision: 3}}], ticket: {integrationRepair: {group}}};
  const launch = {config, workspace: 'sample', task, taskRevision: 5, claim, claimRequest: batch(randomUUID(), 5, {assignee}),
    recoveryBase: group.base, releaseConfirmed: true, repairFailureInfrastructure: true, repairDelivery: {group},
    repairFailureRequest: batch(receipt.request, 6, {assignee: null, stage: 'ready', infra_failures: 1}),
    result: {released: true, finishedAt: '2025-01-01', status: 'failed', code: 2, infrastructureFailure: true,
      infrastructureHeld: false, repairPending: true, tasks: [{address: task, revision: 7, status: 'pending'}]},
    hostStartup: {control}, runFolder};
  write(path.join(dir, 'launch.json'), launch);
  write(path.join(art, 'claim.json'), {...claim, run_dir: native, joppa_url: 'sample', excluded_tags: []});
  write(path.join(art, 'integration-repair-prepared.json'), {group, targetHead: group.base, conflicts: [], mergeHead: 'c'.repeat(40)});
  write(path.join(art, 'origin.json'), {node: 'create_worktree', signal: 'MANUAL_FIX_MISMATCH'});
  write(path.join(native, 'outcome.json'), {outcome: 'failed', steps: 3, exit_code: 2, run_id: 'run'});
  const journal = [['prepare', 'READY', 'create_worktree'], ['create_worktree', 'MANUAL_FIX_MISMATCH', 'notify_failure'],
    ['notify_failure', '__default__', '__exit_fail__']];
  fs.writeFileSync(path.join(native, 'journal.jsonl'), journal.map(([node, signal, next]) =>
    JSON.stringify({node, signal, next})).join('\n'));
  const check = () => confirmRefreshHistory(config, released, root, group, 5, (_, n) => n === 5 ? ready : held);
  assert.equal(await check(), 8);
  write(path.join(art, 'manual-fix.json'), {});
  await assert.rejects(check(), /beyond refresh setup/);
  launch.releaseConfirmed = false;
  write(path.join(dir, 'launch.json'), launch);
  await assert.rejects(check(), /Unconfirmed setup/);
  held.document.data.stage = 'changed';
  await assert.rejects(check(), /Unexpected Task history/);
  write(path.join(root, 'infra-7.json'), {...receipt, digest: 'd'.repeat(64)});
  assert.equal(eligible(released), false);
});
