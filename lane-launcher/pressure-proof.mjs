import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {alive, runDirectories} from './runtime.mjs';
import {bytes, directory, exists, json, marker, need, policy, policyFor, sha, stopped} from './host-pressure.mjs';
import {laneAssignee} from './claim-files.mjs';
import {evidenceFolder, pressureRecord} from './pressure-outcome.mjs';
import {verifiedStop} from './verified-stop.mjs';
import {pressureEvidence} from './pressure-invocation.mjs';
import {checkContainers} from './interrupted-proof.mjs';
import {inputFile} from './interrupted-work.mjs';

import {admissionHold, verifiedAdmission} from './verified-admission.mjs';
import {supportsOvertimeRecovery} from './workflow-config.mjs';

function checkRun(run, dir) {
  const {claim, result, executionId, config} = run;
  const command = run.claimRequest.operations[0]?.command;
  const eligible = result.reasonCode === 'HOST_PRESSURE' ? !run.pressureHold.error :
    result.reasonCode === 'HOLD_UNCONFIRMED' && !Object.hasOwn(run.pressureHold, 'receipt') &&
    (run.pressureHold.error === 'HOST_HOLD: receipt has no matching pressure episode' || admissionHold(run));
  need(result.status === 'held' && eligible && result.held === true &&
    result.released === false && !result.blocked && !result.completed && result.code === 2 &&
    Number.isFinite(Date.parse(result.finishedAt)) && !result.signal && !result.cleanupError &&
    !result.publicationUncertain && !result.handoffPending && !result.pendingDelivery && !result.handedOff &&
    run.hostStartup.holdProtocol === 1, 'expected an eligible terminal stop');
  for (const key of ['releaseConfirmed', 'releaseRequest', 'terminalReleaseRequest', 'completionRequest',
    'pendingDeliveryRequest', 'pendingDeliveryConfirmed', 'deferredOutcome', 'deferredCheckout', 'blockRequest',
    'repairFailureRequest', 'overtimeRequest', 'recoveryConflictRequest', 'offerReturn', 'retained',
    'resume', 'finalizeOnly', 'failureRequest', 'pressureContinuation', 'pressureRequeue', 'pressureRecovery',
    'interruptedRecovery', 'outcomeRecovery', 'refusal', 'startupPressure'])
    need(!run[key], 'competing outcome: ' + key);
  if (run.repairDelivery || claim.ticket.integrationRepair) {
    const repair = run.repairDelivery;
    need(admissionHold(run) && repair && same(repair, claim.ticket.integrationRepair) &&
      /^tester-[a-f0-9-]{36}$/.test(repair.run) && repair.branch === 'ticket-' + repair.run &&
      run.deliveryBranch === repair.branch && repair.target === run.repository.targetBranch,
    'unexpected repair delivery');
  } else if (admissionHold(run)) need(supportsOvertimeRecovery(config.workflow), 'missing restore protocol');
  need(!claim.ticket.recovery && !claim.ticket.overtimeRecovery && !claim.ticket.readyBranch &&
    claim.assignee === laneAssignee(path.basename(dir)) && run.claimRequest.operations.length === 1 &&
    run.claimRequest.workspace === run.workspace && command.op === 'save_object' &&
    command.kind + ':' + command.id === run.task && same(command.data, {assignee: claim.assignee}) &&
    command.revision + 1 === claim.tasks[0].revision && claim.runId === path.basename(dir) &&
    run.tasks.length === 1 && run.tasks[0].address === run.task, 'different or nonstandard claim');
  need(!alive(run.worker.pid) && !exists(path.join(dir, 'worker.lock')) && !exists(inputFile(config, run.task)) &&
    !exists(path.join(config.stateDir, 'pressure-import', executionId)) && !exists(path.join(dir, 'pressure-continuation')) &&
    !exists(path.join(dir, 'deferred-cleanup.json')) && !exists(path.join(dir, 'pressure-release.json')) &&
    !exists(path.join(dir, 'pressure-released.json')) && !exists(path.join(dir, 'verified-stop.json')),
  'active worker, reservation or existing recovery');
  for (const folder of runDirectories(config.stateDir)) {
    if (folder === dir) continue;
    const file = path.join(folder, 'launch.json');
    if (!exists(file)) continue;
    const other = json(file);
    if (other.task !== run.task && other.executionId !== executionId &&
      !other.tasks?.some(row => row.address === run.task) && other.discardCheckout?.path !== run.discardCheckout.path) continue;
    need(other.releaseConfirmed && other.result?.finishedAt && !other.result.held && !other.result.handoffPending &&
      !other.result.publicationUncertain && !alive(other.worker?.pid) && !exists(path.join(folder, 'worker.lock')) &&
      other.discardCheckout?.ino !== run.discardCheckout.ino, 'another run or reservation');
  }
}

export function pressureProof(run, dir) {
  need(!marker(run.config.sharedLockDir), 'active pressure');
  return stoppedEvidence(run, dir);
}

// Read-only evidence inspection cannot authorize a release.
export function stoppedEvidence(run, dir) {
  checkRun(run, dir);
  const control = directory(run.hostStartup.control), binding = policyFor(run);
  need(same(policy(control), binding) && stopped(control) &&
    !exists(path.join(control, 'manual-continuation.json')), 'active pressure or changed control');
  const native = evidenceFolder(run), artifacts = directory(path.join(native, 'artifacts'));
  const raw = bytes(path.join(native, 'outcome.json')), outcome = JSON.parse(raw);
  need(outcome.outcome === 'failed' && outcome.exit_code === run.result.code && outcome.run_id &&
    path.basename(native).endsWith('-' + outcome.run_id) && json(path.join(artifacts, 'origin.json')).signal === 'HOLD',
  'unexpected native outcome');
  const forbidden = ['git_landing', 'notify_success', 'tester_handoff', '__exit_ok__'];
  const journal = bytes(path.join(native, 'journal.jsonl'));
  const rows = journal.toString().trim().split('\n').map(JSON.parse);
  need(!rows.some(row => forbidden.includes(row.node) || forbidden.includes(row.next)) &&
    rows.at(-1)?.next === '__exit_fail__', 'possible publication or incomplete journal');
  for (const name of ['landing.txt', 'tester-offer.json', 'tester-offers', 'publication.json', 'verification.txt',
    'release.json', 'result.json', 'landing-log.txt', run.config.deferredOutcome?.artifact].filter(Boolean))
    need(!exists(path.join(artifacts, name)), 'publication evidence: ' + name);
  checkContainers([run.discardCheckout.path, dir, run.runFolder]);
  const exchange = bytes(path.join(artifacts, 'exchange.json'));
  const proof = {native, artifacts, journal: sha(journal), exchange: sha(exchange), outcome: sha(raw)};
  if (run.result.reasonCode === 'HOLD_UNCONFIRMED') {
    const verify = admissionHold(run) ? verifiedAdmission : verifiedStop;
    const stop = verify(run, dir, proof, rows, outcome.run_id, JSON.parse(exchange));
    return {...proof, stop, receipt: sha(JSON.stringify(stop) + '\n')};
  }
  const stops = pressureEvidence(control);
  need(stops.length, 'missing pressure evidence');
  const record = pressureRecord(run, native, stops, run.pressureHold.snapshot);
  const receipt = path.join(directory(run.config.stateDir), 'pressure-holds', run.executionId, record.episode + '.json');
  need(run.pressureHold.receipt === receipt && same(json(receipt), record), 'different pressure receipt');
  return {native, artifacts, journal: proof.journal, receipt: sha(bytes(receipt)),
    exchange: proof.exchange, outcome: proof.outcome};
}
