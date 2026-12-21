// A staged patch belongs to one released Task and one new host claim.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {bytes, directory, exists, json, marker, need, once, sha} from './host-pressure.mjs';
import {manualFiles} from './descriptor-stop.mjs';
import {api, contractDigest, executionId} from './joppa-common.mjs';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';
import {pressureParentIdentity} from './pressure-transfer.mjs';
import {repositoryGit} from './publication-guard.mjs';
import {inputFile} from './interrupted-work.mjs';
import {overtimeContexts} from './overtime-policy.mjs';
import {repairAttempts, repairEvidence} from './repair-delivery.mjs';
import {savedRecoveryInput} from './overtime-recovery.mjs';
import {repairBundle} from './pressure-bundle.mjs';
import {verifyClaimBundle} from './pressure-import.mjs';

export const pressureDirectory = (config, address) =>
  path.join(fs.realpathSync(config.stateDir), 'pressure-import', executionId(address));

export function taskIdentity(task, tag) {
  const {assignee, tags = [], ...data} = task.document.data;
  return sha(JSON.stringify([contractDigest(task), data, tags.filter(value => value !== tag)]));
}

export async function verifyTarget(config, repo, target) {
  need(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(target), 'invalid target pin');
  const ref = 'refs/heads/' + repo.targetBranch;
  const remote = await repositoryGit(config, repo, ['ls-remote', '--exit-code', 'origin', ref]);
  need(remote === target + '\t' + ref, 'remote target changed');
}

// A local repair bundle and a published branch have different source authorities.
export async function verifyRepairSource(config, repo, repair, bundle, task) {
  const ref = 'refs/heads/' + repair.branch;
  need(!repair.group && repair.target === repo.targetBranch && repair.branch !== repair.target &&
    /^[a-f0-9]{40}$/.test(repair.head), 'invalid repair reference');
  await repositoryGit(config, repo, ['check-ref-format', ref]);
  const remote = await repositoryGit(config, repo, ['ls-remote', 'origin', ref]);
  const file = path.join(directory(repair.evidence), 'source.bundle');
  if (exists(file)) {
    need(!remote, 'repair bundle or publication changed');
    return repairBundle(config, repo, task, repair, bundle);
  }
  need(task.document.data.delivery.source !== 'tester' && bundle === undefined &&
    remote === repair.head + '\t' + ref, 'missing local bundle or remote repair branch moved');
}

export function checkCompetingWork(config, task, self) {
  need(!exists(path.join(config.worktreeRoot, executionId(task))), 'existing checkout');
  checkOtherInputs(config, task, self);
}

export function checkOtherInputs(config, task, self, correction) {
  const id = executionId(task), root = directory(config.stateDir);
  need(!marker(config.sharedLockDir) &&
    !exists(inputFile(config, task)) && !exists(path.join(root, 'overtime-recovery', id)), 'competing work or host pressure');
  const manual = path.join(config.sourceRoot, '.medulla', 'manual-fixes');
  if (correction) manualFiles({config, task}, correction.reserved);
  else need(!exists(manual) || !fs.readdirSync(directory(manual)).some(name => name.startsWith(task.replace(':', '-') + '.')),
    'manual replacement present');
  const runs = path.join(root, 'runs');
  for (const entry of fs.readdirSync(runs, {withFileTypes: true})) {
    const name = entry.name;
    if (!entry.isDirectory() || name === self) continue;
    const file = path.join(runs, name, 'launch.json');
    if (!exists(file)) continue;
    const other = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (other.task !== task && !other.tasks?.some(item => item.address === task)) continue;
    need(other.result?.finishedAt && !other.result.held && !other.result.handoffPending &&
      !other.result.publicationUncertain && !exists(path.join(runs, name, 'worker.lock')), 'competing launch');
  }
}

export async function pressureInput(run, objects, repo, runId, claim = null, persist) {
  const {config} = run;
  if (!config.stateDir || config.laneRuntime !== 'host' || !exists(path.join(config.stateDir, 'pressure-import'))) return;
  for (const task of objects) {
    const dir = pressureDirectory(config, task.address);
    if (!exists(dir)) continue;
    try { await bind(run, task, objects.length, repo, runId, claim, dir); }
    catch (error) {
      if (claim) {
        run.startupPressure = {error: error.message, import: true};
        persist();
      } else error.rejected = true;
      throw error;
    }
  }
}

// A confirmed Tester transfer also delivers the restored source. The receipts must name this adoption.
function handedOff(prior, task, adoption, plan) {
  const outcome = prior.deferredOutcome, result = prior.result, file = outcome?.receipt;
  if (!(prior.releaseConfirmed === true && outcome?.state === 'confirmed' && equal(outcome.tasks, [task.address]) &&
    result.status === 'handed_off' && result.code === 0 && result.handedOff === true && result.handoffPending === false &&
    result.pendingDelivery === false && typeof file === 'string' && path.isAbsolute(file) &&
    path.basename(file) === 'accept.json' && exists(file))) return false;
  let receipt, folder, metadata, candidate;
  try {
    receipt = json(file); folder = directory(path.dirname(file));
    metadata = bytes(path.join(folder, 'candidate.json')); candidate = JSON.parse(metadata);
  } catch { return false; }
  const command = receipt.arguments?.operations?.length === 1 && receipt.arguments.operations[0].command;
  const saved = receipt.result?.results?.length === 1 && receipt.result.results[0].object, data = command?.data;
  return receipt.status === 'confirmed' && command.op === 'save_object' && command.kind + ':' + command.id === task.address &&
    command.revision === adoption.revision && data?.stage === 'to_test' && data.assignee === null &&
    /^[a-f0-9]{64}$/.test(data.tester?.key ?? '') && ['queued', 'stuck'].includes(data.tester.state) &&
    data.tester.manifest_sha256 === sha(metadata) && candidate.repository === prior.repository?.id &&
    saved?.address === task.address && saved.revision === adoption.revision + 1 &&
    candidate.key === data.tester.key && path.basename(folder) === candidate.key &&
    candidate.claim?.runId === adoption.run && candidate.claim.assignee === adoption.assignee &&
    candidate.claim.address === task.address && candidate.claim.revision === adoption.revision &&
    candidate.tasks?.length === 1 && candidate.tasks[0].address === task.address &&
    candidate.tasks[0].revision === adoption.revision && candidate.branch === prior.deliveryBranch &&
    candidate.base === plan.target;
}

async function bind(run, task, count, repo, runId, claim, dir) {
  const {config} = run;
  const {plan, digest, launch} = json(path.join(directory(dir), 'input.json'));
  const used = path.join(dir, 'adopted.json');
  if (exists(used)) {
    const receipt = path.join(dir, 'restored.json');
    need(exists(receipt), 'pressure input already reserved for another claim');
    const adoption = json(used);
    need(adoption.digest === digest && adoption.run !== runId && /^[a-f0-9-]{36}$/.test(adoption.run) &&
      equal(json(receipt), {...adoption, head: plan.target, merged: plan.merged}), 'pressure receipt changed');
    // A restore receipt proves only the checkout. The lane can still fail before delivery.
    const prior = json(path.join(directory(config.stateDir), 'runs', adoption.run, 'launch.json'));
    const command = prior.pendingDeliveryRequest?.operations?.[0]?.command;
    need(prior.task === task.address && prior.claim?.runId === adoption.run &&
      prior.claim.assignee === adoption.assignee && equal(prior.claim.ticket?.overtimeRecovery?.adoption, adoption) &&
      prior.result?.finishedAt && !prior.result.held && !prior.result.publicationUncertain &&
      (prior.pendingDeliveryConfirmed === true && prior.result.pendingDelivery === true && command?.op === 'save_object' &&
      command.kind + ':' + command.id === task.address && command.data.delivery?.state === 'pending' &&
      command.data.delivery.head && command.data.delivery.head === command.data.commit || handedOff(prior, task, adoption, plan)),
    'pressure restore lacks a confirmed delivery. Preserve the patch for inspection');
    return;
  }
  const proof = json(path.join(dir, 'recovery.json'));
  need(sha(JSON.stringify(plan)) === digest && proof.pressure?.digest === digest &&
    proof.pressure.target === plan.target && proof.pressure.tree === plan.merged &&
    proof.task === plan.task && plan.task === task.address && proof.patch === path.join(dir, 'recovery.patch') &&
    proof.base === plan.base && proof.sha256 === plan.sha256 && sha(bytes(launch)) === plan.launch &&
    proof.contract === plan.contract && sha(proof.contexts) === plan.contexts, 'pressure plan changed');
  const data = task.document.data;
  need(config.infrastructureHoldTag === plan.tag || !config.infrastructureHoldTag && plan.tag === 'infra-hold',
    'hold policy changed');
  if (plan.hold) {
    const {address, revision, tags, transfer} = plan.hold;
    need(task.document.parent === address && Number.isSafeInteger(revision) && Array.isArray(tags) &&
      !tags.includes(plan.tag), 'invalid pressure parent');
    const parent = await api(config, run.joppaWorker, 'joppa_objects', {workspace: run.workspace, address,
      fields: transfer ? CONTRACT_FIELDS : ['revision', 'present', 'data.tags', 'data.assignee']});
    need(parent.address === address && parent.kind === 'ac' && parent.historical === false &&
      parent.document.present && !parent.document.data.assignee && parent.current_revision === revision + 1 &&
      (!transfer || pressureParentIdentity(parent) === transfer.identity) &&
      equal(parent.document.data.tags ?? [], tags) && (!claim || claim.tasks[0].parent?.revision === revision + 1),
    'expected the exact AC hold release');
  }
  const repair = plan.repair;
  need(equal(repair, proof.pressure.repair), 'different pressure repair');
  if (repair) {
    const original = json(launch);
    need(plan.requeue && !plan.hold && equal(original.repairDelivery, repair.delivery) &&
      equal(original.config.repairDelivery, config.repairDelivery) &&
      equal(repairEvidence(config, task), repair.delivery) && repairAttempts(config, task) === repair.attempts &&
      (!claim || equal(claim.ticket?.integrationRepair, repair.delivery)), 'repair changed before adoption');
    const source = await verifyRepairSource(config, repo, repair.delivery, repair.bundle, task);
    if (source !== undefined) verifyClaimBundle(repo, repair.delivery, repair.bundle, source);
  }
  const released = plan.revision + (plan.hold ? 0 : 1);
  need(count === 1 && task.current_revision === released + (claim ? 1 : 0) &&
    !data.tags?.includes(plan.tag) && !data.crew_overtime?.requeued && (repair || !data.delivery) &&
    taskIdentity(task, plan.tag) === plan.identity && !task.parent_changed && !task.blocked &&
    (claim ? data.assignee === claim.assignee : !data.assignee), 'unexpected Task revision or hold release');
  if (claim) need(claim.runId === runId && claim.ticket?.address === task.address &&
    !claim.ticket.overtimeRecovery && !claim.ticket.readyBranch && !claim.ticket.recovery &&
    (repair || !claim.ticket.integrationRepair) && equal(claim.ticket.paths, repo.paths || ['.']) &&
    overtimeContexts(claim.contexts) === proof.contexts, 'new claim has different inputs');
  const input = savedRecoveryInput(config, task, claim?.contexts, repo, proof);
  need(input && sha(bytes(input.patch)) === plan.sha256, 'missing pressure source');
  await verifyTarget(config, repo, plan.target);
  checkCompetingWork(config, task.address, runId);
  if (!claim) return;
  need(!exists(path.join(dir, 'attempt.json')) && !exists(path.join(dir, 'restored.json')), 'restore already attempted');
  const adoption = {digest, run: runId, assignee: claim.assignee, revision: task.current_revision};
  once(used, adoption);
  claim.ticket.overtimeRecovery = {...input, adoption};
  claim.tasks[0].ticket = claim.ticket;
}
