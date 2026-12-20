// A workflow deadline can return one Task without returning its acceptance parent.
import fs from 'node:fs';
import path from 'node:path';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';
import {isDeepStrictEqual} from 'node:util';
import {api, batchRequest, claimTasks, mutateTasks, sameContract} from './joppa-common.mjs';
import {saveNode, nodeAssignee} from './joppa-nodes.mjs';
import {heldBy} from './joppa-claims.mjs';
import {checkoutPath, writerGone} from './retained-checkout.mjs';
import {save} from './runtime.mjs';
import {overtimePolicy, overtimeState, OVERTIME_FIELD} from './overtime-policy.mjs';
import {preserveOvertimeWork} from './overtime-recovery.mjs';
import {budgetStop} from './budget-stop.mjs';
const need = (ok, message) => { if (!ok) throw new Error('OVERTIME_REQUEUE: ' + message); };

// Check push evidence even when retries are disabled or a failure request already exists.
export function readBudgetStop(run, result, artifacts) {
  if (result.code === 0 || result.publicationUncertain) return null;
  const file = artifacts && path.join(artifacts, 'origin.json');
  const origin = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  return budgetStop(run, result, artifacts, origin);
}

export async function requeueOvertime(run, stateFile, result, artifacts, objects, cause) {
  const policy = overtimePolicy(run.config);
  if (!policy || !cause) return false;
  const claims = claimTasks(run);
  need(claims.length === 1 && objects.length === 1, 'recovery needs one Task');
  const task = objects[0];
  run.overtimeAttempt = true;
  save(stateFile, run);
  need(!result.cleanupError && writerGone(run, checkoutPath(run)), 'stopped writers are not confirmed');
  if (!run.overtimeRecord) {
    need(heldBy(run, task) && sameContract(task, claims[0], run.claim), 'Task holder or contract changed');
    const count = (overtimeState(task)?.count || 0) + 1;
    need(Number.isSafeInteger(count), 'counter exceeds its integer limit');
    const recovery = preserveOvertimeWork(run, stateFile, artifacts, task);
    // Keep an earlier snapshot if this deadline occurred before a new checkout existed.
    const previous = overtimeState(task)?.recovery;
    run.overtimeRecord = {task: task.address, count, cause, requeued: count < policy.limit,
      lastRun: path.basename(path.dirname(stateFile)), recovery: recovery || previous || null};
    save(stateFile, run);
  }
  const record = run.overtimeRecord;
  if (!record.requeued) return false;
  if (!run.overtimeRequest) {
    need(heldBy(run, task) && sameContract(task, claims[0], run.claim), 'Task changed before requeue');
    run.overtimeRequest = batchRequest(run, [saveNode(task,
      {assignee: undefined, stage: policy.stage, [OVERTIME_FIELD]: record},
      `Time budget stop ${record.cause || cause}, attempt ${record.count}/${policy.limit}. Resume saved work from ${record.recovery?.patch || 'a fresh checkout'}.`)]);
    save(stateFile, run);
  }
  await mutateTasks(run, run.overtimeRequest);
  const current = await api(run.config, run.joppaWorker, 'joppa_objects',
    {workspace: run.workspace, address: task.address, fields: CONTRACT_FIELDS});
  need(current.address === task.address && current.historical === false && current.document?.present === true &&
    !nodeAssignee(current) && current.document.data.stage === policy.stage &&
    isDeepStrictEqual(current.document.data[OVERTIME_FIELD], record) &&
    isDeepStrictEqual(current.document.data.tags, task.document.data.tags) && sameContract(current, claims[0], run.claim),
  'Task requeue was not confirmed');
  run.releaseConfirmed = true;
  run.retained = null;
  Object.assign(result, {released: true, requeued: true, held: false, blocked: false,
    reasonCode: 'OVER_TIME_REQUEUED', overtime: {count: record.count, limit: policy.limit},
    tasks: [{address: task.address, revision: current.current_revision, status: 'requeued'}]});
  save(stateFile, run);
  return true;
}
