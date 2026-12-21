// Return one confirmed stop to normal selection. Do not start a worker or publish a branch here.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual as equal} from 'node:util';
import {lock} from '../planning-joppa/run-files.mjs';
import {bytes, directory, exists, json, need, once, sha} from './host-pressure.mjs';
import {durable} from './interrupted-proof.mjs';
import {configFrom} from './launcher-config.mjs';
import {requeuePolicy} from './pressure-policy.mjs';
import {proveRequeue} from './pressure-proof.mjs';
import {continuationEngine, pressureAuthority, patchCheck} from './pressure-inspect.mjs';
import {repositoryGit} from './publication-guard.mjs';
import {checkOtherInputs, pressureDirectory, taskIdentity, verifyRepairSource} from './pressure-input.mjs';
import {checkoutPath} from './retained-checkout.mjs';
import {runDispatchGate} from './dispatch-gate.mjs';
import {api, batchRequest, contractDigest, mutateTasks} from './joppa-common.mjs';
import {closeJoppaClients} from './joppa-api.mjs';
import {saveNode} from './joppa-nodes.mjs';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';
import {released} from './claim-guard.mjs';
import {taskRepositoryChoice} from './task-contract.mjs';
import {overtimeContexts} from './overtime-policy.mjs';

export async function verifyRequeueTarget(config, run, pins, proof, task) {
  const repo = run.repository, git = (...args) => repositoryGit(config, repo, args);
  const ref = 'refs/heads/' + repo.targetBranch;
  need(sha(await git('remote', 'get-url', 'origin')) === proof.origin &&
    await git('rev-parse', '--verify', 'refs/remotes/origin/' + repo.targetBranch + '^{commit}') === pins.target &&
    await git('ls-remote', '--exit-code', 'origin', ref, ...(run.repairDelivery ? [] : ['refs/heads/' + run.deliveryBranch])) === pins.target + '\t' + ref,
  'repository, target or delivery branch changed');
  const source = run.repairDelivery ?
    await verifyRepairSource(config, repo, run.repairDelivery, pins.bundle, task) : undefined;
  if (proof.size) return patchCheck(run, pins, proof, source);
  await git('merge-base', '--is-ancestor', pins.base, pins.target);
  need(pins.head === pins.base && await git('rev-parse', pins.base + '^{tree}') === pins.held &&
    await git('rev-parse', pins.target + '^{tree}') === pins.tree, 'empty patch needs exact base and target trees');
  return 0;
}

async function inspect(launch, file, pinFile, {locked = false, archived = false, exclusions = {}} = {}) {
  const raw = bytes(file), config = configFrom(file, process.env, {bytes: raw});
  const dir = directory(path.dirname(launch)), area = path.join(dir, 'pressure-continuation');
  const original = bytes(launch), run = JSON.parse(original), pins = json(pinFile);
  need(path.basename(launch) === 'launch.json' && path.dirname(dir) === path.join(directory(config.stateDir), 'runs') &&
    exists(area) === archived && exists(path.join(dir, 'worker.lock')) === locked &&
    !exists(path.join(dir, 'deferred-cleanup.json')) && !exists(pressureDirectory(config, run.task)) &&
    sha(original) === pins.launch && [pins.base, pins.held, pins.head, pins.target, pins.tree].every(id =>
      typeof id === 'string' && /^[a-f0-9]{40}$/.test(id)), 'invalid pins, launch or prior reservation');
  const policy = requeuePolicy(config, run), engine = continuationEngine();
  if (run.repairDelivery) need(equal(config.repairDelivery, run.config.repairDelivery),
    'repair policy changed since the claim');
  const checkout = archived ? path.join(directory(area), 'checkout') : checkoutPath(run);
  const proof = proveRequeue(run, dir, pins, checkout);
  checkOtherInputs(config, run.task, pins.run);
  const current = {...run, config: {...config, joppa: {...config.joppa,
    excludeTags: [...new Set([...(run.config.joppa.excludeTags ?? []), ...(config.joppa.excludeTags ?? [])])]}}};
  const task = await pressureAuthority(current, pins, exclusions, config.joppa.filter);
  const tag = config.infrastructureHoldTag || 'infra-hold';
  need(!task.document.data.tags?.includes(tag) && taskRepositoryChoice(config, task.document.data, {required: true}).id === run.repository.id,
    'new hold or different repository');
  const files = await verifyRequeueTarget(config, run, pins, proof, task);
  need(equal(proof, proveRequeue(run, dir, pins, checkout)) && equal(policy, requeuePolicy(config, run)) &&
    bytes(file).equals(raw) && bytes(launch).equals(original) && equal(json(pinFile), pins), 'evidence changed during inspection');
  const plan = {action: files ? 'import' : 'requeue', pins, config: sha(raw), policy, engine, proof, files,
    identity: taskIdentity(task, tag), tag, contract: contractDigest(task), contexts: sha(overtimeContexts(run.claim.contexts))};
  return {run, config, dir, area, original, task, plan, digest: sha(JSON.stringify(plan))};
}

// The standard pressure importer binds this patch to exactly the next claim after release.
export function stageRequeue({config, plan, area, run, digest}) {
  const {pins, tag, contract, identity, contexts} = plan;
  const dir = pressureDirectory(config, pins.task), root = path.dirname(dir);
  const repository = JSON.stringify([run.workspace, config.joppa.url, run.repository.id, run.repository.path, run.repository.targetBranch]);
  const repair = run.repairDelivery && {delivery: run.repairDelivery, prepared: pins.repairTree,
    attempts: pins.attempts, ...(pins.bundle ? {bundle: pins.bundle} : {})};
  const input = {...(repair ? {repair} : {}), task: pins.task, revision: pins.revision, claim: pins.run, launch: pins.launch, sha256: pins.sha256,
    base: pins.base, target: pins.target, tree: pins.held, merged: pins.tree, contract, contexts, repository, identity, tag, requeue: digest};
  const hash = sha(JSON.stringify(input));
  const patch = bytes(path.join(area, 'recovery.patch'));
  need(patch.length && sha(patch) === pins.sha256 && !exists(dir), 'changed or duplicate pressure input');
  fs.mkdirSync(root, {recursive: true, mode: 0o700});
  directory(root);
  fs.mkdirSync(dir, {mode: 0o700});
  const file = path.join(dir, 'recovery.patch');
  fs.writeFileSync(file, patch, {flag: 'wx', mode: 0o600, flush: true});
  once(path.join(dir, 'recovery.json'), {task: pins.task, patch: file, base: pins.base, bytes: patch.length,
    sha256: pins.sha256, identity: repository, contract, contexts: overtimeContexts(run.claim.contexts),
    pressure: {digest: hash, target: pins.target, tree: pins.tree, ...(repair ? {repair} : {})}});
  once(path.join(dir, 'input.json'), {plan: input, digest: hash, launch: path.join(area, 'original.json')});
}

async function reserve(paths, state, approval, exclusions) {
  const [launch] = paths;
  const {config, dir, run, original, plan, area, task, digest} = state;
  const checkout = checkoutPath(run), archive = path.join(area, 'checkout');
  need(digest === approval && fs.statSync(dir).dev === run.discardCheckout.dev, 'preview or checkout device changed');
  fs.mkdirSync(area, {mode: 0o700});
  const write = (name, data) => fs.writeFileSync(path.join(area, name), data, {flag: 'wx', mode: 0o600, flush: true});
  write('original.json', original);
  write('recovery.patch', bytes(run.pressureHold.snapshot.patch));
  once(path.join(area, 'plan.json'), {plan, digest});
  need(sha(bytes(path.join(area, 'recovery.patch'))) === plan.pins.sha256 && bytes(launch).equals(original) &&
    !exists(archive), 'source changed before archive');
  fs.renameSync(checkout, archive);
  const checked = await inspect(...paths, {locked: true, archived: true, exclusions});
  need(checked.digest === approval && !exists(checkout) && bytes(path.join(area, 'original.json')).equals(original),
    'archive or live authority changed');
  if (plan.action === 'import') stageRequeue(state);
  checkOtherInputs(config, run.task, plan.pins.run);
  const request = batchRequest(run, [saveNode(task, {assignee: null}, 'Return a verified host stop to normal selection. Keep the stage and counters.')]);
  once(path.join(area, 'release.json'), request);
  run.pressureRequeue = {area, digest, state: 'pending'};
  run.releaseRequest = request;
  need(bytes(launch).equals(original), 'launch changed before release');
  durable(launch, run);
  const live = {...run, config};
  const result = await mutateTasks(live, request);
  const next = await api(config, run.joppaWorker, 'joppa_objects', {workspace: run.workspace, address: task.address, fields: CONTRACT_FIELDS});
  need(result.results[0].object.revision === plan.pins.revision + 1 && next.address === task.address &&
    released(next) && next.current_revision === plan.pins.revision + 1 && taskIdentity(next, plan.tag) === plan.identity,
  'release unconfirmed. Keep the archive and inspect the saved request');
  run.releaseConfirmed = true;
  run.pressureRequeue.state = 'released';
  run.result = {...run.result, status: 'failed', reasonCode: 'HOST_PRESSURE_REQUEUED', held: false, released: true, requeued: true};
  durable(launch, run);
  return {decision: 'REQUEUED', action: plan.action, task: run.task, revision: next.current_revision, digest};
}

export async function requeuePressure(paths, approval) {
  const first = await inspect(...paths);
  if (!approval) return {decision: 'HOLD', plan: first.plan, digest: first.digest};
  need(approval === first.digest, 'review the current requeue plan');
  const {config, dir, run} = first;
  const unlock = await lock(path.join(config.stateDir, 'dispatcher.lock'), 'mutex');
  try {
    const worker = path.join(dir, 'worker.lock');
    fs.mkdirSync(worker, {mode: 0o700});
    try {
      await api(config, run.joppaWorker, 'joppa_tree', {workspace: run.workspace});
      await api(config, run.joppaWorker, 'joppa_help', {workspace: run.workspace});
      const exclusions = await runDispatchGate(config, {dir}) ?? {};
      const state = await inspect(...paths, {locked: true, exclusions});
      return await reserve(paths, state, approval, exclusions);
    } finally { fs.rmdirSync(worker); }
  } finally { unlock(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const paths = process.argv.slice(2, 5), [mode, digest, ...rest] = process.argv.slice(5);
    need(paths.length === 3 && paths.every(p => path.isAbsolute(p)) && !rest.length &&
      (mode === '--dry-run' && digest === undefined || mode === '--requeue' && /^[a-f0-9]{64}$/.test(digest)),
    'use absolute LAUNCH CONFIG PINS --dry-run or --requeue DIGEST');
    console.log(JSON.stringify(await requeuePressure(paths, digest)));
  } catch (error) {
    console.error('HOLD', error.message);
    process.exitCode = 2;
  } finally { await closeJoppaClients(); }
}
