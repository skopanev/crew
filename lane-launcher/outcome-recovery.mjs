// Retry a failed terminal outcome through the existing claim and outcome guards.
import fs from 'node:fs';
import path from 'node:path';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';
import {fileURLToPath} from 'node:url';
import {alive, readRun, save} from './runtime.mjs';
import {api, claimTasks, sameContract, hasRecoveryCheckpoint} from './joppa-common.mjs';
import {heldBy, released} from './joppa-claims.mjs';
import {checkoutPath, writerGone, laneGit} from './retained-checkout.mjs';
import {preserveOutcomeWork} from './outcome-recovery-backup.mjs';
import {failureDetails, recordTaskOutcome} from './worker-outcome.mjs';
import {confirmRecoveryCleanup} from './recovery-cleanup.mjs';
import {overtimePolicy} from './overtime-policy.mjs';
import {failureOrigin, failureRequest, infrastructureFailure} from './failure-exit.mjs';
const need = (ok, message) => { if (!ok) throw new Error('OUTCOME_RECOVERY: ' + message); };
const matchingHolder = (run, task) => heldBy(run, task) || run.outcomeRecovery?.state === 'pending' &&
  (run.recoveryConflictRequest || run.blockRequest) && released(task);
const plain = file => {
  need(fs.lstatSync(file).isFile() && fs.realpathSync(file) === file, 'evidence must be a plain file');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
};

export async function inspectOutcomeRecovery(file) {
  file = path.resolve(file);
  need(path.basename(file) === 'launch.json', 'select one launch.json');
  plain(file);
  const stateBytes = fs.readFileSync(file);
  const run = readRun(file), dir = path.dirname(file);
  need(path.dirname(dir) === path.join(fs.realpathSync(run.config.stateDir), 'runs'), 'run escaped its state directory');
  need(run.result?.status === 'failed' && run.result.finishedAt && run.result.held === true &&
    (run.result.reasonCode === 'OUTCOME_UNCONFIRMED' || run.outcomeRecovery?.state === 'pending'), 'run is not a held terminal failure');
  need(!alive(run.worker?.pid) && !fs.existsSync(path.join(dir, 'worker.lock')) && writerGone(run, checkoutPath(run)),
    'worker, process group, container or worker lock is still active');
  need(!run.result.publicationUncertain && !run.result.handoffPending && !hasRecoveryCheckpoint(run.recovery) &&
    !run.deferredOutcome && !run.releaseConfirmed, 'publication, handoff or recovery already needs its own confirmation');
  if (!run.outcomeRecovery) need(!['pendingDeliveryRequest', 'completionRequest', 'blockRequest', 'releaseRequest',
    'sourceGapRequest', 'overtimeRequest', 'recoveryNoteRequest', 'terminalReleaseRequest'].some(key => run[key]),
  'another durable outcome request needs inspection');
  const candidates = [];
  for (const entry of fs.readdirSync(run.runFolder, {withFileTypes: true})) {
    if (!entry.isDirectory()) continue;
    const folder = path.join(run.runFolder, entry.name), outcomeFile = path.join(folder, 'outcome.json');
    if (!fs.existsSync(outcomeFile)) continue;
    const outcome = plain(outcomeFile), artifacts = path.join(folder, 'artifacts');
    need(Number.isInteger(outcome.exit_code) && outcome.exit_code > 0 && outcome.exit_code <= 255 &&
      ['failed', 'crashed', 'timed_out', 'interrupted'].includes(outcome.outcome), 'native run did not confirm failure');
    need(outcome.run_id && (entry.name === outcome.run_id || entry.name.endsWith('-' + outcome.run_id)) &&
      fs.statSync(outcomeFile).mtimeMs >= Date.parse(run.worker.startedAt), 'native outcome belongs to another execution');
    need(fs.realpathSync(folder) === folder && fs.realpathSync(artifacts) === artifacts, 'native evidence escaped its run');
    const failure = path.join(artifacts, 'failure.txt');
    need(fs.lstatSync(failure).isFile() && fs.realpathSync(failure) === failure, 'failure report is not a plain file');
    need(!['landing.txt', 'verification.txt', 'tester-offer.json'].some(name => fs.existsSync(path.join(artifacts, name))),
      'publication or handoff evidence needs its own recovery');
    const journalFile = path.join(folder, 'journal.jsonl');
    need(fs.lstatSync(journalFile).isFile() && fs.realpathSync(journalFile) === journalFile, 'invalid journal');
    const journal = fs.readFileSync(journalFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    need(!journal.some(row => ['git_landing', 'cleanup', 'notify_success'].includes(row.node)),
      'publication may have started');
    candidates.push({outcome, artifacts, folder});
  }
  need(candidates.length === 1, 'select one unambiguous native failure');
  const claims = claimTasks(run);
  need(claims.length === 1, 'recover one Task at a time');
  // Read the current service contract before writing any node outcome.
  await api(run.config, run.joppaWorker, 'joppa_tree', {workspace: run.workspace});
  await api(run.config, run.joppaWorker, 'joppa_help', {workspace: run.workspace});
  const task = await api(run.config, run.joppaWorker, 'joppa_objects',
    {workspace: run.workspace, address: claims[0].address, fields: CONTRACT_FIELDS});
  need(task.address === claims[0].address && matchingHolder(run, task) && sameContract(task, claims[0], run.claim),
    'current Task holder or contract differs from this run');
  const checkout = checkoutPath(run), stat = fs.lstatSync(checkout, {throwIfNoEntry: false});
  if (stat) {
    const owner = run.discardCheckout;
    need(owner?.path === checkout && owner.dev === stat.dev && owner.ino === stat.ino, 'checkout owner changed');
    need(laneGit(checkout, {allowInProgress: true})('symbolic-ref', '-q', 'HEAD') === 'refs/heads/ticket-' + run.executionId,
      'checkout branch changed');
  } else {
    need(run.claim.ticket?.overtimeRecovery, 'missing source checkout has no recovery patch');
    const artifacts = candidates[0].artifacts, origin = plain(path.join(artifacts, 'origin.json'));
    need(origin.node === 'create_worktree', 'missing checkout did not fail during recovery preparation');
    const report = plain(path.join(artifacts, 'overtime-restored.json'));
    need(!run.recoveryConflictReport || JSON.stringify(report) === JSON.stringify(run.recoveryConflictReport),
      'saved restore report changed');
    confirmRecoveryCleanup(run, file, artifacts, task, report, checkout);
  }
  need(fs.readFileSync(file).equals(stateBytes), 'run state changed during inspection');
  return {file, run, task, ...candidates[0], checkout, checkoutPresent: Boolean(stat), stateBytes};
}

export async function recoverOutcome(file, {apply = false, announce = console.log} = {}) {
  let inspected = await inspectOutcomeRecovery(file);
  const preview = {run: path.basename(path.dirname(inspected.file)), task: inspected.task.address,
    owner: inspected.run.claim.assignee, nativeExit: inspected.outcome.exit_code,
    checkoutPresent: inspected.checkoutPresent, apply};
  const {signal, node} = failureOrigin({code: inspected.outcome.exit_code}, inspected.artifacts);
  const reportFile = path.join(inspected.artifacts, 'overtime-restored.json');
  const report = inspected.run.recoveryConflictReport ?? (fs.existsSync(reportFile) ? plain(reportFile) : null);
  if (node === 'create_worktree' && inspected.run.claim.ticket?.overtimeRecovery && ['error', 'conflict'].includes(report?.status)) {
    preview.expected = {reason: 'RECOVERY_CONFLICT_REQUEUED', stage: overtimePolicy(inspected.run.config)?.stage,
      savedWork: 'Keep the original patch and its manifest. Disable automatic restore for this Task.'};
  } else if (infrastructureFailure(signal)) {
    const request = inspected.run.blockRequest ?? await failureRequest(inspected.run, [inspected.task],
      'Preview the native infrastructure outcome.', {infrastructure: signal, code: signal});
    const data = request.operations[0].command.data;
    preview.expected = {reason: signal, stage: data.stage, infra_failures: data.infra_failures,
      tags: data.tags ?? inspected.task.document.data.tags ?? [], savedWork: 'Back up source changes and keep the checkout.'};
  }
  if (!apply) return preview;
  const lock = path.join(path.dirname(inspected.file), 'worker.lock');
  fs.mkdirSync(lock);
  try {
    // The acquired lock belongs to this recovery. The worker cannot enter this run now.
    const {run, task, artifacts, checkout, outcome} = inspected;
    need(fs.readFileSync(inspected.file).equals(inspected.stateBytes), 'run state changed before recovery');
    need(!alive(run.worker?.pid) && writerGone(run, checkout), 'writers restarted before recovery');
    const current = await api(run.config, run.joppaWorker, 'joppa_objects',
      {workspace: run.workspace, address: task.address, fields: CONTRACT_FIELDS});
    need(matchingHolder(run, current) && sameContract(current, claimTasks(run)[0], run.claim), 'Task holder changed before recovery');
    let backup = run.outcomeRecovery?.backup;
    if (inspected.checkoutPresent) backup = preserveOutcomeWork(run, inspected.file, checkout, artifacts);
    run.outcomeRecovery ||= {priorResult: run.result, nativeExit: outcome.exit_code, at: new Date().toISOString()};
    Object.assign(run.outcomeRecovery, {state: 'pending', backup});
    run.result = {status: 'failed', code: outcome.exit_code, held: true, finishedAt: run.result.finishedAt};
    save(inspected.file, run);
    const found = failureDetails(run, announce);
    need(found === artifacts, 'native failure evidence changed');
    const finished = await recordTaskOutcome({run, stateFile: inspected.file, result: run.result, artifacts, announce});
    run.result = finished.result;
    const confirmed = run.result.held !== true && (run.result.blockConfirmed === true || run.releaseConfirmed === true);
    run.outcomeRecovery.state = confirmed ? 'confirmed' : 'pending';
    save(inspected.file, run);
    need(confirmed, run.result.error || 'native outcome remains unconfirmed');
    return {...preview, confirmed, result: run.result.reasonCode ?? run.result.status, backup: backup?.patch ?? null};
  } finally { fs.rmdirSync(lock); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    need(args.length >= 1 && args.length <= 2 && (!args[1] || ['--dry-run', '--apply'].includes(args[1])),
      'use outcome:recover LAUNCH.json [--dry-run|--apply]');
    console.log(JSON.stringify(await recoverOutcome(args[0], {apply: args[1] === '--apply'}), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}
