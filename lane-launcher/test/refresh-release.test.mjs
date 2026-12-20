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

test('a fresh stop needs new approval for the same merge and keeps all previous pins', async t => {
  const {checkPrevious, replacedReturn} = await import('../return-replacement.mjs');
  const {hash, testerSource, groupFolder, groupEvidence} = await import('../group-repair.mjs');
  const {repairContract} = await import('../repair-delivery.mjs');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'approval-')));
  t.after(() => fs.rmSync(root, {force: true, recursive: true}));
  const policy = {attemptField: 'attempt', maxAttempts: 2, exhaustedTag: 'stop', redTag: 'red', redData: {},
    evidenceFolders: [root], runsFolder: path.join(root, 'runs')};
  const config = {workspace: 'sample', joppa: {url: 'sample'}, sourceRoot: root, repairDelivery: policy,
    laneRuntime: 'host', deferredOutcome: {module: 'adapter', artifact: 'tester-offer.json'}};
  const run = 'tester-example', dir = path.join(root, run, 'artifacts');
  fs.mkdirSync(dir, {recursive: true});
  fs.mkdirSync(policy.runsFolder + '-history');
  const task = 'task:sample', ac = 'ac:sample', target = 'main', head = 'a'.repeat(40), base = 'b'.repeat(40);
  const merged = 'c'.repeat(40), key = 'd'.repeat(64), branch = 'ticket-' + run;
  const delivery = {run, head, branch, target, source: 'tester', state: 'repair', command: 'test', exit_code: 1,
    log: path.join(dir, 'gate.log'), receipt: path.join(dir, 'receipt.json')};
  const attempt = {count: 2, head, branch};
  const data = {stage: 'ready', tags: ['red'], attempt, delivery, tester: {key, state: 'failed', lease: {token: 'example'}}};
  const row = (address, revision, data) => ({address, current_revision: revision, kind: address.split(':')[0],
    document: {revision, present: true, parent: address === task ? ac : 'group:sample', data}});
  const before = row(task, 4, data), held = row(ac, 7, {tags: ['stop']}), released = row(ac, 8, {tags: []});
  const stopped = row(ac, 9, {tags: ['stop']});
  const at = (address, revision) => [before, held, released].find(item =>
    item.address === address && item.current_revision === revision);
  fs.writeFileSync(delivery.log, 'failed');
  fs.writeFileSync(delivery.receipt, JSON.stringify({base: head, tree: head,
    checks: [{command: 'test', exit_code: 1, sha256: hash('failed')}]}));
  for (const file of ['input.json', 'lander.json', 'source.bundle'])
    fs.writeFileSync(path.join(dir, file), JSON.stringify({source: 'tester'}));
  const source = testerSource(config, delivery, dir);
  const tester = {kind: 'target_refresh', key, proofHash: 'e'.repeat(64), reason: 'failed', parentTags: [], ...source};
  const pins = {kind: tester.kind, task, task_revision: 4, ac_revision: 7, branch, target, target_head: base, source_head: head,
    tester_key: key, source_sha256: source.sourceHash, expected_tree: merged, authorization: {review: 'first'}};
  const old = {task, run, revision: 4, guards: [[task, 4], [ac, 7]], stage: data.stage, base, target, delivery, attempt,
    workspace: config.workspace, server: config.joppa.url, pins: [{address: task, head, branch}],
    parentDigest: contractDigest(held), repairContract: repairContract(before, policy), reviewed: {base, merged, tester},
    proof: {receiptHash: hash(JSON.stringify(pins)), logHash: hash('log')}};
  const folder = groupFolder(config, old.proof.receiptHash, false);
  fs.mkdirSync(folder, {recursive: true});
  fs.writeFileSync(path.join(folder, 'receipt.json'), JSON.stringify(pins));
  fs.writeFileSync(path.join(folder, 'plan.json'), JSON.stringify(old));
  fs.writeFileSync(path.join(folder, 'gate.log'), 'log');
  const marker = {digest: hash(JSON.stringify(old)), receipt: old.proof.receiptHash, reviewed: true};
  const node = row(task, 5, {...data, delivery: {...delivery, group_return: marker}});
  const next = {...pins, previous_return: marker.digest, task_revision: 5, ac_revision: 9, authorization: {review: 'second'}};
  const check = changes => replacedReturn(config, at, node, stopped, {...next, ...changes});
  const {previous, guard, node: subject} = await check({});
  assert.deepEqual(subject, before);
  assert.equal(Object.hasOwn(subject.document.data.delivery, 'group_return'), false);
  assert.deepEqual(node.document.data.delivery.group_return, marker);
  assert.equal(guard, 9);
  for (const change of [{authorization: pins.authorization}, {expected_tree: head}, {ac_revision: 8},
    {kind: 'refresh_conflict'}, {previous_return: key}, {source_head: base}, {task_revision: 6}])
    await assert.rejects(check(change));
  const plan = {...old, revision: 5, guards: [[task, 5], [ac, 9]], previous,
    proof: {receiptHash: hash(JSON.stringify(next)), logHash: hash('fresh')},
    reviewed: {...old.reviewed, tester: {...tester, proofHash: key}}};
  const fresh = groupFolder(config, plan.proof.receiptHash, false);
  fs.mkdirSync(fresh);
  fs.writeFileSync(path.join(fresh, 'receipt.json'), JSON.stringify(next));
  fs.writeFileSync(path.join(fresh, 'plan.json'), JSON.stringify(plan));
  fs.writeFileSync(path.join(fresh, 'gate.log'), 'fresh');
  const current = {digest: hash(JSON.stringify(plan)), receipt: plan.proof.receiptHash, reviewed: true};
  const renewed = row(task, 6, {...data, delivery: {...delivery, group_return: current}});
  const evidence = () => groupEvidence(config, renewed, repairContract(renewed, policy)).group;
  assert.deepEqual(evidence().reviewParent, [ac, 9]);
  assert.equal(evidence().digest, current.digest);
  checkPrevious(config, plan);
  assert.throws(() => checkPrevious(config, {...plan, reviewed: old.reviewed}));
  stopped.document.data.tags.push('another');
  await assert.rejects(check({}));
  fs.appendFileSync(path.join(folder, 'gate.log'), 'changed');
  assert.throws(evidence, /previous return evidence changed/);
});
