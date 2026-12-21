// A stopped checkout and a durable refusal prove only that the coordinator can release this claim.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {bytes, directory, exists, json, sha} from './host-pressure.mjs';
import {inspectStoppedCheckout} from './checkout-recovery.mjs';
import {laneAssignee} from './claim-files.mjs';
import {digest, tokenId} from './tester-receipt.mjs';
import {claimTasks} from './joppa-common.mjs';

export const need = (ok, text) => { if (!ok) throw new Error('HANDOFF_PENDING: ' + text); };
const oid = value => typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);

export function checkLaunch(run, dir) {
  const {claim, result, deferredOriginalResult: original, config} = run;
  const tasks = claimTasks(run), task = tasks[0];
  need(tasks.length === 1 && task.address === run.task && task.address.startsWith('task:') &&
    Number.isSafeInteger(run.taskRevision) && run.taskRevision > 0 &&
    claim.assignee === laneAssignee(path.basename(dir)) && claim.source === 'joppa' &&
    claim.status === 'in_progress' && claim.actor === run.joppaWorker.actor &&
    task.revision === run.taskRevision + 1 && config.workspace === run.workspace,
  'The launch claim changed');
  const saved = run.claimRequest.operations;
  need(saved.length === 1 && saved[0].command.op === 'save_object' &&
    saved[0].command.kind + ':' + saved[0].command.id === run.task &&
    saved[0].command.revision === run.taskRevision && saved[0].command.data.assignee === claim.assignee,
  'The saved claim request differs');
  need(result.status === 'failed' && result.code === 2 && result.held === true && result.handoffPending === true &&
    result.reasonCode === 'HANDOFF_PENDING' && run.deferredOutcome?.state === 'pending' &&
    Number.isFinite(Date.parse(result.finishedAt)) && original.status === 'exited' && original.code === 0 &&
    ![result, original].some(r => r.signal || r.cleanupError || r.postLandWarning || r.publicationUncertain ||
      r.handedOff || r.released || r.completed || r.pendingDelivery || r.blocked || r.requeued),
  'Expected a clean original exit and a pending transfer');
  need(!run.releaseConfirmed && !run.releaseResults && !run.terminalReleaseRequest && !run.blockRequest &&
    !run.completionRequest && !run.pendingDeliveryRequest && !run.offerReturn && !run.declinedRecovery &&
    !run.outcomeRecovery && !run.interruptedRecovery && !run.resume && !run.retained && !run.finalizeOnly &&
    !run.pressureContinuation && !run.deferredCheckout && !run.deferredOutcome.receipt && !run.pendingDeliveryConfirmed &&
    !run.deferredOutcome.tasks && !run.failureRequest, 'Competing outcome or recovery');
}

export function refusalEvidence(run, dir, readRefusal) {
  const {git, proof} = inspectStoppedCheckout(run, dir);
  const artifact = run.deferredArtifact, artifacts = directory(path.dirname(artifact));
  const module = run.config.deferredOutcome.module, root = directory(run.workflow.root);
  need(!path.isAbsolute(module) && !module.split('/').some(p => ['', '.', '..'].includes(p)) &&
    fs.realpathSync(path.join(root, module)) === path.join(root, module) &&
    fs.lstatSync(path.join(root, module)).isFile() &&
    path.basename(artifact) === run.config.deferredOutcome.artifact && path.basename(artifacts) === 'artifacts' &&
    (path.dirname(artifacts) === run.runFolder || path.dirname(path.dirname(artifacts)) === run.runFolder) &&
    !['landing.txt', 'verification.txt'].some(name => exists(path.join(artifacts, name))),
  'Invalid adapter, artifact or competing landing');
  const pointer = json(artifact), {folder, nonce} = pointer;
  need(pointer.schema === 1 && tokenId(nonce) && directory(folder) === path.join(artifacts, 'tester-offers', nonce) &&
    !exists(path.join(folder, 'prepared.json')), 'Ambiguous offer');
  const request = json(path.join(folder, 'request.json')), decision = json(path.join(folder, 'decision.json'));
  const prepared = json(path.join(artifacts, 'integration-repair-prepared.json'));
  const claim = json(path.join(artifacts, 'claim.json')), repair = run.repairDelivery;
  need(Object.keys(run.claim).every(key => equal(claim[key], run.claim[key])) &&
    equal(repair, run.claim.ticket.integrationRepair) && repair.branch === run.deliveryBranch &&
    typeof repair.branch === 'string' && repair.branch.trim() && repair.target === run.repository.targetBranch &&
    repair.branch !== repair.target &&
    oid(repair.head) && equal(prepared, {...repair, targetHead: request.base, mergeHead: request.commit, conflicts: []}) &&
    (!Object.hasOwn(request, 'branch') || request.branch === repair.branch), 'Inconsistent delivery or prepared branch');
  need(request.schema === 1 && request.repository === run.repository.id && request.nonce === nonce &&
    request.gate?.verify_only === false && oid(request.base) && oid(request.commit) && oid(request.tree) &&
    request.commit !== request.base && request.commit !== repair.head &&
    (!repair.group?.reviewed || repair.group.reviewed.merged === request.tree) &&
    (!repair.group || repair.group.base === request.base) && decision.state === 'declined' &&
    decision.nonce === nonce && typeof decision.reason === 'string' && decision.reason.trim() &&
    equal(decision, {nonce, state: 'declined', reason: decision.reason}), 'Missing a final refusal');
  const cleanup = json(path.join(dir, 'deferred-cleanup.json'));
  git('check-ref-format', 'refs/heads/' + repair.branch);
  need(equal(cleanup, {dev: proof.dev, ino: proof.ino, head: request.commit}) &&
    git('rev-parse', '--verify', 'HEAD^{commit}') === request.commit &&
    git('rev-parse', '--verify', 'HEAD^{tree}') === request.tree &&
    git('symbolic-ref', '-q', 'HEAD') === 'refs/heads/ticket-' + run.executionId &&
    !git('status', '--porcelain', '--untracked-files=all'), 'Checkout differs from the refused candidate');
  git('merge-base', '--is-ancestor', request.base, request.commit);
  git('merge-base', '--is-ancestor', repair.head, request.commit);
  const id = digest({claim: run.claim, execution: run.executionId, nonce});
  const evidence = {id, nonce, branch: repair.branch, commit: request.commit, tree: request.tree,
    request: digest(request), decision: digest(decision), artifact: sha(bytes(artifact))};
  // This trusted service read must exclude any admission or return, including uncertain requests.
  need(equal(readRefusal(), {...evidence, state: 'declined', admission: 'absent', otherReturn: 'absent'}),
    'The coordinator cannot confirm an exclusive refusal');
  return {...evidence, files: digest({claim, prepared, cleanup})};
}
