// A staged patch belongs to one released Task and one new host claim.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {bytes, directory, exists, json, marker, need, once, sha} from './host-pressure.mjs';
import {contractDigest, executionId} from './joppa-common.mjs';
import {repositoryGit} from './publication-guard.mjs';
import {inputFile} from './interrupted-work.mjs';
import {overtimeContexts} from './overtime-policy.mjs';
import {savedRecoveryInput} from './overtime-recovery.mjs';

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

export function checkCompetingWork(config, task, self) {
  need(!exists(path.join(config.worktreeRoot, executionId(task))), 'existing checkout');
  checkOtherInputs(config, task, self);
}

export function checkOtherInputs(config, task, self) {
  const id = executionId(task), root = directory(config.stateDir);
  need(!marker(config.sharedLockDir) &&
    !exists(inputFile(config, task)) && !exists(path.join(root, 'overtime-recovery', id)), 'competing work or host pressure');
  const manual = path.join(config.sourceRoot, '.medulla', 'manual-fixes');
  need(!exists(manual) || !fs.readdirSync(directory(manual)).some(name => name.startsWith(task.replace(':', '-') + '.')),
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
      prior.pendingDeliveryConfirmed === true && prior.result?.pendingDelivery === true && prior.result.finishedAt &&
      !prior.result.held && !prior.result.publicationUncertain && command?.op === 'save_object' &&
      command.kind + ':' + command.id === task.address && command.data.delivery?.state === 'pending' &&
      command.data.delivery.head && command.data.delivery.head === command.data.commit,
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
  need(count === 1 && task.current_revision === plan.revision + (claim ? 2 : 1) &&
    !data.tags?.includes(plan.tag) && !data.crew_overtime?.requeued && !data.delivery &&
    taskIdentity(task, plan.tag) === plan.identity && !task.parent_changed && !task.blocked &&
    (claim ? data.assignee === claim.assignee : !data.assignee), 'unexpected Task revision or hold release');
  if (claim) need(claim.runId === runId && claim.ticket?.address === task.address &&
    !claim.ticket.overtimeRecovery && !claim.ticket.readyBranch && !claim.ticket.recovery &&
    !claim.ticket.integrationRepair && equal(claim.ticket.paths, repo.paths || ['.']) &&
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
