// A confirmed return releases the Task. Keep the entire private clone outside the next worker's path.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {inspectStoppedCheckout} from './checkout-recovery.mjs';
import {bytes, directory, exists, json, once} from './host-pressure.mjs';
import {confirmed, digest, tokenId} from './tester-receipt.mjs';
import {laneAssignee} from './claim-files.mjs';
import {ownedLaneClaims} from './terminal-claims.mjs';

const need = (ok, message) => { if (!ok) throw new Error('Checkout return: ' + message); };

export function inspectReturnedCheckout(run, dir) {
  const {result, config, claim, deferredOutcome: transfer, offerReturn: returned} = run;
  const task = claim.tasks?.[0], saved = result.tasks?.[0];
  need(same(json(path.join(dir, 'launch.json')), run) && run.releaseConfirmed === true &&
    result.status === 'failed' && result.code === 2 && result.released === true &&
    result.handoffPending === false && result.infrastructureFailure === true &&
    !result.signal && result.held === false && result.blocked === false && result.completed === false &&
    result.pendingDelivery === false &&
    !result.handedOff && !result.cleanupError && !result.publicationUncertain &&
    Number.isFinite(Date.parse(result.finishedAt)) && transfer?.state === 'declined' &&
    !transfer.receipt && !transfer.tasks && returned?.code && returned.code === result.reasonCode &&
    transfer.reasonCode === returned.code, 'unconfirmed release');
  need(!run.refusal && !run.pendingDeliveryRequest && !run.completionRequest && !run.blockRequest &&
    !run.terminalReleaseRequest && !run.releaseRequest && !run.outcomeRecovery && !run.interruptedRecovery &&
    !run.retained && !run.resume && !run.finalizeOnly && !run.deferredCheckout && !run.pendingDeliveryConfirmed &&
    !run.repairDelivery && !claim.ticket?.integrationRepair && !run.refusalRelease && !run.failureRequest, 'competing outcome or repair');
  need(claim.tasks.length === 1 && task.address === run.task && claim.assignee === laneAssignee(path.basename(dir)) &&
    result.tasks.length === 1 && saved.address === run.task && saved.revision === task.revision + 1 &&
    ['requeued', 'infra_hold'].includes(saved.status), 'different Task or claim');

  const {checkout, git, proof} = inspectStoppedCheckout(run, dir);
  const artifact = run.deferredArtifact, artifacts = directory(path.dirname(artifact)), native = path.dirname(artifacts);
  const {schema, nonce, folder} = json(artifact);
  need(path.dirname(native) === run.runFolder && path.basename(artifacts) === 'artifacts' &&
    path.basename(artifact) === config.deferredOutcome.artifact && schema === 1 && tokenId(nonce) &&
    directory(folder) === path.join(artifacts, 'tester-offers', nonce) && !exists(path.join(folder, 'prepared.json')) &&
    json(path.join(native, 'outcome.json')).exit_code === 0, 'different or unresolved offer');
  const decision = json(path.join(folder, 'decision.json')), request = json(path.join(folder, 'request.json'));
  need(decision.state === 'declined' && decision.nonce === nonce && !decision.key &&
    (decision.code ?? 'TESTER_OFFER_DECLINED') === returned.code && request.nonce === nonce &&
    request.schema === 1 && request.repository === run.repository.id && request.artifacts === artifacts &&
    request.run_dir === native && request.base === proof.head && request.gate?.verify_only === false,
  'different decision or candidate');

  const id = digest({claim, execution: run.executionId, nonce});
  const state = directory(json(config.testerConfigFile).state_dir);
  need(returned.file === path.join(state, 'offer-returns', id + '.json'), 'different return receipt');
  const receipt = json(returned.file);
  const count = receipt.arguments.operations.length;
  const command = confirmed(receipt, run.workspace, run.task, count);
  need(count >= 2 && command.revision === task.revision && command.data.assignee === null &&
    command.data.stage === config.joppa.filter.data.stage && Number.isSafeInteger(command.data.infra_failures) &&
    command.data.infra_failures > 0, 'different release');

  const {commit: head, tree, base} = request, branch = 'refs/heads/ticket-' + run.executionId;
  need(same(json(path.join(dir, 'deferred-cleanup.json')), {dev: proof.dev, ino: proof.ino, head}) &&
    bytes(path.join(checkout, '.git/lane-base')).toString().trim() === base && head !== base &&
    git('symbolic-ref', '-q', 'HEAD') === branch && git('rev-parse', '--verify', 'HEAD^{commit}') === head &&
    git('rev-parse', '--verify', 'HEAD^{tree}') === tree && !git('status', '--porcelain', '--untracked-files=all'),
  'checkout changed');
  git('merge-base', '--is-ancestor', base, head);
  return {checkout, head, tree, branch, priorRun: path.basename(dir), receipt: digest(receipt)};
}

export async function preserveReturnedCheckout(run, prior, dir, persist, announce) {
  const proof = inspectReturnedCheckout(prior, dir);
  const root = directory(run.config.worktreeRoot);
  const folder = fs.mkdtempSync(path.join(root, '.preserved-'));
  const record = {...proof, preservedPath: path.join(folder, run.executionId)};
  once(path.join(folder, 'preserved.json'), record);
  run.prelaunchRecovery = record;
  persist();
  need((await ownedLaneClaims(run)).some(node => node.address === run.task), 'current holder changed');
  need(same(proof, inspectReturnedCheckout(prior, dir)) && !exists(record.preservedPath), 'owner changed');
  fs.renameSync(proof.checkout, record.preservedPath);
  const current = fs.lstatSync(record.preservedPath);
  need(current.dev === prior.discardCheckout.dev && current.ino === prior.discardCheckout.ino,
    'preserved directory identity changed');
  announce('[lane] Preserved returned checkout at ' + record.preservedPath);
}
