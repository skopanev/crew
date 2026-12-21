// Offline, with a private Git checkout, the real service lock and an in-memory Joppa transport.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {acquireFileLock} from '../planning-joppa/file-lock.mjs';
import {contractDigest, executionId} from '../lane-launcher/joppa-common.mjs';
import {laneAssignee} from '../lane-launcher/claim-files.mjs';
import {digest} from '../lane-launcher/tester-receipt.mjs';
import {sha, json} from '../lane-launcher/host-pressure.mjs';
import {save} from '../lane-launcher/runtime.mjs';
import {requireCurrentRepair, checkRepairAttempt} from '../lane-launcher/repair-delivery.mjs';
import {reconcileDeclined} from '../lane-launcher/refusal-release.mjs';
import {deferredOutcome} from '../lane-launcher/deferred-outcome.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'decline-')));
const mkdir = dir => { fs.mkdirSync(dir, {recursive: true, mode: 0o700}); return dir; };
const stateDir = mkdir(root + '/dispatcher'), serviceRoot = mkdir(root + '/service');
const runId = randomUUID(), dir = mkdir(stateDir + '/runs/' + runId), stateFile = dir + '/launch.json';
const control = mkdir(dir + '/control'), runFolder = mkdir(control + '/runs');
const artifacts = mkdir(runFolder + '/sample/artifacts'), nonce = randomUUID();
const folder = mkdir(artifacts + '/tester-offers/' + nonce), artifact = artifacts + '/offer.json';
const worktreeRoot = mkdir(root + '/work'), address = 'task:sample', id = executionId(address);
const checkout = mkdir(worktreeRoot + '/' + id), source = mkdir(root + '/source');
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
Object.assign(env, {GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'});
const git = (...args) => execFileSync('git', ['-c', 'user.name=Example', '-c', 'core.hooksPath=/dev/null',
  '-c', 'user.email=example@users.noreply.github.com', ...args], {cwd: checkout, env, encoding: 'utf8'}).trim();
const commit = name => {
  fs.writeFileSync(checkout + '/' + name, name);
  git('add', name);
  git('commit', '-qm', name);
  return git('rev-parse', 'HEAD');
};
git('init', '-q', '-b', 'main');
git('remote', 'add', 'origin', source);
const base = commit('base');
git('checkout', '-qb', 'ticket-' + id);
const head = commit('source'), merged = commit('candidate'), tree = git('rev-parse', 'HEAD^{tree}');
const identity = name => { const {dev, ino} = fs.statSync(name); return {dev, ino}; };
const file = dir + '/host-checkout.json', owner = identity(checkout);
save(file, {schema: 1, checkout, executionId: id, source, ...owner, git: identity(checkout + '/.git'),
  head: base, origin: sha(source)});
save(dir + '/deferred-cleanup.json', {...owner, head: merged});
const branch = 'ticket-example', assignee = laneAssignee(runId), workspace = 'sample';
const repair = {branch, head, target: 'main', group: {base, reviewed: {merged: tree}}};
const prepared = {...repair, targetHead: base, mergeHead: merged, conflicts: []};
save(artifacts + '/integration-repair-prepared.json', prepared);
const request = {schema: 1, nonce, repository: 'sample', base, commit: merged, tree, gate: {verify_only: false}};
const decision = {state: 'declined', nonce, reason: 'Target changed'};
save(artifact, {schema: 1, nonce, folder});
save(folder + '/request.json', request);
save(folder + '/decision.json', decision);
const parentHash = digest('contract'), tags = ['held'];
const ac = {address: 'ac:parent', revision: 5, present: true, parent: 'requirement:sample',
  parent_changed: false, contract_hash: parentHash, data: {tags, stage: 'open'}};
const data = {stage: 'open', assignee, repository: 'sample', tags: ['red'], marker: 'LANDER_RED',
  attempt: {count: 2, branch: 'historical', head}, commit: head, delivery: {branch, head, target: 'main', group_return: {}}};
const task = {address, revision: 7, present: true, parent_changed: false, parent: ac.address, data,
  contract_hash: digest('task'), parent_hash: parentHash, parent_hash_current: parentHash};
const claim = {claimed: true, status: 'in_progress', source: 'joppa', workspace, id, address, actor: 'sample',
  runId, assignee, ticket: {integrationRepair: repair}, tasks: [{address, revision: task.revision,
    digest: contractDigest({document: {data, parent: ac.address, links: []}}), parent: {address: ac.address,
      revision: 4, criterion: true, contract_hash: parentHash, parent: ac.parent}}]};
save(artifacts + '/claim.json', claim);
const tokenFile = root + '/synthetic';
fs.writeFileSync(tokenFile, 'synthetic');
fs.writeFileSync(root + '/adapter.mjs', 'throw Error("unexpected adapter execution");');
const config = {workspace, stateDir, laneRuntime: 'host', discardFailedWorktree: true, worktreeRoot,
  delivery: 'branch', FAILED_TASK_STAGE: 'review', joppa: {url: 'https://example.invalid', excludeTags: tags,
    filter: {data: {stage: 'open'}}}, deferredOutcome: {module: 'adapter.mjs', artifact: 'offer.json'},
  repairDelivery: {runsFolder: root, redTag: 'red', attemptField: 'attempt', exhaustedTag: 'held',
    parentStage: 'open', returnStage: 'decide', defectTaskStage: 'failed', maxAttempts: 2, redData: {marker: 'LANDER_RED'}}};
const launch = {config, workspace, task: address, taskRevision: 6, claim, executionId: id, repositoryId: 'sample',
  repository: {id: 'sample', path: source, targetBranch: 'main'}, joppaWorker: {actor: 'sample', tokenFile},
  claimRequest: {operations: [{command: {op: 'save_object', kind: 'task', id: 'sample', revision: 6, data: {assignee}}}]},
  repairDelivery: repair, deliveryBranch: branch, recoveryBase: base, workflow: {root}, runFolder,
  worker: {pid: 2147483646}, launchPgid: 2147483646, hostStartup: {control}, discardCheckout: {path: checkout, ...owner},
  hostCheckout: {file, checkout, sha256: sha(fs.readFileSync(file)), ...owner},
  result: {status: 'failed', code: 2, reasonCode: 'HANDOFF_PENDING', handoffPending: true, held: true,
    finishedAt: new Date().toISOString()}, deferredOriginalResult: {status: 'exited', code: 0},
  deferredArtifact: artifact, deferredOutcome: {state: 'pending'}};
const readRefusal = () => ({id: digest({claim, execution: id, nonce}), nonce, branch, commit: merged, tree,
  state: 'declined', admission: 'absent', otherReturn: 'absent', request: digest(request), decision: digest(decision),
  artifact: sha(fs.readFileSync(artifact))});
const serviceLock = await acquireFileLock(serviceRoot + '/service.lock');
const options = {serviceLock, stateFile, stateDir, serviceRoot, readRefusal};
const invoke = changes => reconcileDeclined({...options, ...changes});

let node, parent, requests, receipt, interrupt, writes, hook;
function reset() {
  node = structuredClone(task);
  parent = structuredClone(ac);
  requests = [];
  writes = 0;
  receipt = interrupt = hook = undefined;
  save(stateFile, launch);
}
function mockBatch(args) {
  const state = json(stateFile);
  assert.deepEqual(state.releaseRequest, args);
  assert.equal(state.refusal.state, 'pending');
  assert.equal(state.result.handoffPending, true);
  assert.equal(state.releaseConfirmed, undefined);
  const [check, change] = args.operations.map(row => row.command);
  assert.equal(args.operations.length, 2);
  assert.deepEqual(check.data, {});
  assert.equal(check.kind + ':' + check.id, ac.address);
  assert.deepEqual(change.data, {assignee: null});
  assert.equal(change.kind + ':' + change.id, address);
  if (requests.length) assert.deepEqual(args, requests[0]);
  requests.push(args);
  if (receipt) return receipt;
  if (interrupt === 'before') throw Error('Lost request');
  if (interrupt === 'parent') parent.revision++;
  assert.equal(check.revision, parent.revision);
  assert.equal(change.revision, node.revision);
  assert.equal(node.data.assignee, assignee);
  writes++;
  delete node.data.assignee;
  node.revision++;
  receipt = {results: [parent, node].map(n => ({command: {op: 'save_object'},
    object: {address: n.address, revision: n.revision}}))};
  if (interrupt === 'after') throw Error('Lost response');
  if (interrupt === 'receipt') receipt.results[1].object.revision++;
  if (interrupt === 'readback') parent.data.tags = [];
  return receipt;
}
const originalFetch = globalThis.fetch;
globalThis.fetch = async (_, options) => {
  const {method, id, params} = JSON.parse(options.body);
  const reply = result => Response.json({jsonrpc: '2.0', id, result});
  if (method !== 'tools/call') return reply({});
  const {name, arguments: args} = params;
  if (hook) { const call = hook; hook = null; await call(); }
  if (name === 'joppa_batch') return reply({structuredContent: mockBatch(args)});
  assert.equal(name, 'joppa_objects');
  const value = args.address === address ? node : args.address === parent.address ? parent :
    {items: node.data.assignee === args.assignee ? [{address, revision: node.revision, assignee}] : []};
  return reply({structuredContent: value});
};
try {
  reset();
  assert.throws(() => requireCurrentRepair(launch), /Archived/);
  assert.throws(() => checkRepairAttempt(config, task), /Archived/);
  await assert.rejects(acquireFileLock(serviceRoot + '/service.lock'), /unavailable/);
  await assert.rejects(invoke({serviceLock: () => {}}), /lock/);
  for (const fail of [undefined, 'before', 'after']) {
    reset();
    if (fail) {
      interrupt = fail;
      await assert.rejects(invoke(), /HANDOFF_PENDING/);
      interrupt = undefined;
      const saved = json(stateFile);
      assert.equal(saved.refusal.state, 'pending');
      await assert.rejects(deferredOutcome({run: saved}), /coordinator/);
      assert.equal(saved.result.held, true);
    }
    const result = await invoke();
    assert.equal(result.reasonCode, 'HANDOFF_DECLINED');
    assert.equal(result.requeued, false);
    assert.equal(result.handoffPending, false);
    assert.equal(result.handedOff, false);
    assert.equal(result.released, true);
    assert.equal(writes, 1);
    assert.equal(requests.length, fail ? 2 : 1);
    assert.deepEqual({...node.data, assignee}, data);
    assert.equal(node.data.assignee, undefined);
    assert.deepEqual(parent, ac);
    const saved = json(stateFile);
    assert.deepEqual(saved.deferredOriginalResult, launch.deferredOriginalResult);
    assert.deepEqual(saved.refusal.receipt, receipt);
    assert.equal(saved.deferredOutcome.state, 'declined');
    assert.equal(saved.releaseConfirmed, true);
    assert.deepEqual(await invoke(), result);
    assert.deepEqual(json(stateFile), saved);
    assert.equal(requests.length, fail ? 2 : 1);
  }
  console.log('PASS single release, lost request, lost response, replay and unchanged repair evidence');
  for (const change of [
    () => node.revision++, () => { node.data.assignee = 'other'; }, () => { delete node.data.assignee; },
    () => { node.parent = 'ac:other'; }, () => { node.parent_hash_current = digest('new'); },
    () => { node.parent_changed = true; }, () => { parent.data.tags = []; },
    () => { parent.contract_hash = digest('other'); }, () => { node.data.attempt.count = 1; },
    () => { node.data.delivery.branch = 'other'; }, () => { node.data.marker = null; },
  ]) {
    reset(); change();
    await assert.rejects(invoke(), /HANDOFF_PENDING/);
    assert.equal(requests.length, 0);
  }
  for (const changes of [{deliveryBranch: 'other'}, {blockRequest: {}}, {releaseRequest: {}}, {offerReturn: {}},
    {worker: {pid: process.pid}}, {launchPgid: 0}, {deferredOriginalResult: {status: 'exited', code: 1}},
    {result: {...launch.result, cleanupError: 'unknown'}}, {deferredArtifact: stateFile}]) {
    reset(); save(stateFile, {...launch, ...changes});
    await assert.rejects(invoke());
    assert.equal(requests.length, 0);
  }
  reset();
  for (const changes of [{nonce: randomUUID()}, {state: 'accepted'}, {admission: 'pending'},
    {admission: 'uncertain'}, {otherReturn: 'confirmed'}, {tree: head}])
    await assert.rejects(invoke({readRefusal: () => ({...readRefusal(), ...changes})}), /exclusive refusal/);
  save(folder + '/decision.json', {...decision, nonce: randomUUID()});
  await assert.rejects(invoke(), /final refusal/);
  save(folder + '/decision.json', decision);
  save(folder + '/request.json', {...request, branch: 'wrong'});
  await assert.rejects(invoke(), /branch/);
  save(folder + '/request.json', request);
  assert.equal(requests.length, 0);
  hook = () => save(stateFile, {...launch, changed: true});
  await assert.rejects(invoke(), /launch changed/);
  assert.equal(json(stateFile).changed, true);
  assert.equal(requests.length, 0);
  reset();
  hook = () => assert.rejects(invoke(), /exclusive launch/);
  await invoke();
  assert.equal(writes, 1);
  for (const fail of ['parent', 'receipt', 'readback']) {
    reset(); interrupt = fail;
    await assert.rejects(invoke(), /HANDOFF_PENDING/);
    assert.equal(json(stateFile).result.held, true);
    assert.equal(json(stateFile).releaseConfirmed, undefined);
  }
  reset(); interrupt = 'before';
  await assert.rejects(invoke(), /HANDOFF_PENDING/);
  const tampered = json(stateFile);
  tampered.releaseRequest.operations[1].command.data.stage = 'review';
  save(stateFile, tampered);
  await assert.rejects(invoke(), /Unrelated/);
  assert.equal(writes, 0);
  reset();
  save(folder + '/prepared.json', {});
  await assert.rejects(invoke(), /Ambiguous/);
  assert.equal(requests.length, 0);
  console.log('PASS ownership, hold, receipt, branch, nonce, competing offers and single writer');
} finally {
  globalThis.fetch = originalFetch;
  serviceLock();
}
