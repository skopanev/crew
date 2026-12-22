// A recovery error returns the Task for a fresh implementation. The saved patch remains available.
import fs from 'node:fs';
import path from 'node:path';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {api, batchRequest, claimTasks, mutateTasks, sameContract} from './joppa-common.mjs';
import {heldBy} from './joppa-claims.mjs';
import {saveNode, nodeAssignee} from './joppa-nodes.mjs';
import {checkoutPath, writerGone, laneGit} from './retained-checkout.mjs';
import {overtimePolicy, overtimeState, OVERTIME_FIELD} from './overtime-policy.mjs';
import {save} from './runtime.mjs';
import {preserveOvertimeWork} from './overtime-recovery.mjs';
import {confirmRecoveryCleanup} from './recovery-cleanup.mjs';
import {claimedInterruptedInput} from './interrupted-work.mjs';
const need = (ok, message) => { if (!ok) throw new Error('RECOVERY_CONFLICT: ' + message); };

export async function requeueRecoveryConflict(run, stateFile, result, artifacts, objects) {
  if (result.code === 0) return false;
  const originFile = artifacts && path.join(artifacts, 'origin.json');
  const origin = originFile && fs.existsSync(originFile) ? JSON.parse(fs.readFileSync(originFile, 'utf8')) : {};
  const recovery = run.claim.ticket?.overtimeRecovery;
  if (!recovery || recovery.review || origin.node !== 'create_worktree') return false;
  const file = artifacts && path.join(artifacts, 'overtime-restored.json');
  let report = run.recoveryConflictReport;
  if (!report && file && fs.existsSync(file)) {
    try { report = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  }
  // An import failure or unavailable artifact storage can stop the helper before its report exists.
  if (!['restored', 'conflict', 'error'].includes(report?.status)) report = {
    status: 'error', task: recovery.task, sha256: recovery.sha256, base: recovery.base,
    error: 'Recovery preparation failed without a complete restore report.'};
  if (!['conflict', 'error'].includes(report.status)) return false;
  run.overtimeAttempt = true;
  run.recoveryConflictReport = report;
  save(stateFile, run);
  const policy = overtimePolicy(run.config), claims = claimTasks(run);
  need(policy && claims.length === 1 && objects.length === 1 && recovery && !result.publicationUncertain &&
    origin.node === 'create_worktree' && report.task === claims[0].address && report.sha256 === recovery.sha256 &&
    report.base === recovery.base, 'recovery conflict does not match this checkout preparation');
  const checkout = checkoutPath(run), task = objects[0];
  need(!result.cleanupError && writerGone(run, checkout), 'stopped writers are not confirmed');
  if (!run.recoveryConflictRequest) {
    need(heldBy(run, task) && sameContract(task, claims[0], run.claim), 'Task holder or contract changed');
    const prior = overtimeState(task);
    const interrupted = claimedInterruptedInput(run, task);
    need(interrupted || prior?.recovery?.sha256 === recovery.sha256 && prior.requeued === true, 'Task recovery changed');
    const current = fs.lstatSync(checkout, {throwIfNoEntry: false});
    if (!current) {
      run.recoveryCleanup = confirmRecoveryCleanup(run, stateFile, artifacts, task, report, checkout);
      save(stateFile, run);
    } else {
      const owner = run.discardCheckout;
      need(!owner || owner.path === checkout && owner.dev === current.dev && owner.ino === current.ino,
        'the host cannot confirm this checkout owner');
      const git = laneGit(checkout, {allowInProgress: true});
      need(git('symbolic-ref', '-q', 'HEAD') === `refs/heads/ticket-${run.executionId}`,
        'the checkout belongs to another branch');
      const head = git('rev-parse', 'HEAD');
      if (report.head) git('merge-base', '--is-ancestor', report.head, head);
      if (head !== (report.head || run.recoveryBase) || git('status', '--porcelain', '--untracked-files=all')) {
        const owner = run.discardCheckout, current = fs.lstatSync(checkout);
        need(owner?.path === checkout && owner.dev === current.dev && owner.ino === current.ino,
          'the host cannot confirm this checkout owner');
        // notify_failure can commit partially restored work. Preserve its complete source before release.
        run.recoveryFailureBackup = preserveOvertimeWork(run, stateFile, artifacts, task);
        need(run.recoveryFailureBackup, 'the failed restore could not be preserved');
        save(stateFile, run);
      }
    }
    const record = interrupted ? null : {...prior, recovery: null, skippedRecovery: prior.recovery,
      ...(run.recoveryFailureBackup ? {restoreFailureRecovery: Object.fromEntries(
        ['patch', 'sha256', 'base', 'bytes'].map(key => [key, run.recoveryFailureBackup[key]]))} : {}),
      lastRun: path.basename(path.dirname(stateFile))};
    run.recoveryConflictRequest = batchRequest(run, [
      saveNode(task, {assignee: undefined, stage: policy.stage, ...(interrupted ? {} : {[OVERTIME_FIELD]: record})},
        'Recovery failed. Requeue for fresh implementation without the saved patch.'),
      {op: 'note', target: task.address, id: randomUUID(), reply_to: null,
        text: `RECOVERY_CONFLICT: Start this Task from the current target without the patch. The saved patch remains at ${recovery.sourcePatch}. Run: ${path.basename(path.dirname(stateFile))}${run.recoveryFailureBackup ? '\nFailed restore saved at ' + run.recoveryFailureBackup.patch : ''}${report.error ? '\nRestore error: ' + report.error : ''}`},
    ]);
    save(stateFile, run);
  }
  await mutateTasks(run, run.recoveryConflictRequest);
  const current = await api(run.config, run.joppaWorker, 'joppa_objects',
    {workspace: run.workspace, address: task.address, fields: CONTRACT_FIELDS});
  const changes = run.recoveryConflictRequest.operations[0].command.data;
  const record = Object.hasOwn(changes, OVERTIME_FIELD) ? changes[OVERTIME_FIELD] : task.document.data[OVERTIME_FIELD];
  need(current.address === task.address && current.historical === false && current.document?.present === true &&
    !nodeAssignee(current) && current.document.data.stage === policy.stage &&
    isDeepStrictEqual(current.document.data[OVERTIME_FIELD], record) &&
    isDeepStrictEqual(current.document.data.tags, task.document.data.tags) && sameContract(current, claims[0], run.claim),
  'fresh implementation requeue was not confirmed');
  run.releaseConfirmed = true;
  run.retained = null;
  Object.assign(result, {released: true, requeued: true, recoveryConflict: true, held: false, blocked: false,
    reasonCode: 'RECOVERY_CONFLICT_REQUEUED', tasks: [{address: task.address, revision: current.current_revision, status: 'requeued'}]});
  save(stateFile, run);
  return true;
}
