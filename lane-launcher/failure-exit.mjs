import {laneStops} from './ac-stop.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {api, batchRequest} from './joppa-common.mjs';
import {nodeAssignee, nodeStage, saveNode} from './joppa-nodes.mjs';
import {overtimeTerminalFields, OVERTIME_CONTEXT_CHANGED} from './overtime-policy.mjs';

// A process failure or timeout does not establish a defect.
export const infrastructureFailure = code => ['GATE_INFRA', 'JOPPA_UNAVAILABLE', 'JOPPA_BUDGET_EXHAUSTED',
  'NO_GIT_KEY', 'FETCH_FAILED', 'WORKTREE_PREEXISTED', 'LANE_STARTUP_FAILED', 'STARTUP_INTERRUPTED',
  '__failed__', '__timeout__', 'TIMEOUT', 'RATE_LIMIT', 'PLAN_LIMIT', 'OVER_TIME', 'PUBLISH_BUDGET_LOW', 'E_DEADLINE'].includes(code);
export const INFRA_HOLD_TAG = 'infra-hold';

// A journal timeout can hide the original gate signal in the notification.
export function failureOrigin(result, artifacts) {
  if (result.code === 73) return {signal: 'WORKTREE_PREEXISTED'};
  const file = artifacts && path.join(artifacts, 'origin.json');
  const origin = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  if (result.reasonCode && (!origin.signal || !infrastructureFailure(origin.signal) && infrastructureFailure(result.reasonCode)))
    return {...origin, signal: result.reasonCode};
  return origin;
}

export function infrastructureLimit(value = 3) {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new Error('infrastructureFailureLimit must be a positive safe integer');
  return value;
}

export function infrastructureStop(task, code, count, tag = INFRA_HOLD_TAG, limit) {
  const threshold = infrastructureLimit(limit);
  if (count < threshold && code !== 'WORKTREE_PREEXISTED') return null;
  return {task, tag, condition: code === 'WORKTREE_PREEXISTED'
    ? 'The checkout already exists.' : 'Infrastructure limit reached (' + count + '/' + threshold + '). Last failure ' + code + '.',
  recovery: 'Verify the environment and checkout ownership. Preserve the saved evidence before resuming.'};
}

export function infrastructureSave(object, code, reason, tag = INFRA_HOLD_TAG, limit) {
  const threshold = infrastructureLimit(limit);
  const stage = nodeStage(object), previous = object.document.data.infra_failures ?? 0, count = previous + 1;
  if (typeof stage !== 'string' || !stage.trim()) throw new Error('Infrastructure retry needs the current Task stage');
  if (!Number.isSafeInteger(previous) || previous < 0 || !Number.isSafeInteger(count))
    throw new Error('Task infra_failures must be a nonnegative integer below its limit');
  const stop = infrastructureStop(object, code, count, tag, threshold);
  return saveNode(object, {assignee: undefined, stage, infra_failures: count},
    reason + ' Infrastructure failure count ' + count + '/' + threshold + '.' + (stop ? ' Pause the owning AC.' : ''));
}

// Persist this single request before sending it. Replays use its request ID and never increment a counter again.
export async function failureRequest(run, objects, reason, {parent: defectParent, parentStage, changes = {}, infrastructure = null, code = null, stop = null, countLane = true} = {}) {
  const operations = [], parents = new Map(), stops = [stop];
  // Only a returned delivery repair can send its AC to the configured planning stage.
  if (parentStage !== undefined && !(defectParent && parentStage === run.config.repairDelivery?.planStage))
    throw new Error('A plan return needs the configured repairDelivery.planStage');
  const staleRecovery = code === OVERTIME_CONTEXT_CHANGED;
  for (const object of objects) {
    const assignee = nodeAssignee(object);
    if (assignee && assignee !== run.claim?.assignee) throw new Error('Task holder changed; failure outcome refused');
    if (infrastructure) {
      if (!assignee) throw new Error('Infrastructure retry needs an active Task claim');
      const {infrastructureHoldTag: tag, infrastructureFailureLimit: limit} = run.config;
      const command = infrastructureSave(object, infrastructure, reason, tag, limit);
      stops.push(infrastructureStop(object, infrastructure, command.data.infra_failures, tag, limit));
      operations.push({command});
      continue;
    }
    const taskChanges = {...overtimeTerminalFields(run, object), ...changes};
    if (object.document.data.commit && !defectParent && !staleRecovery) {
      operations.push({command: saveNode(object, {...taskChanges, assignee: undefined, stage: run.config.FAILED_TASK_STAGE}, reason)});
      continue;
    }
    const address = object.document.parent;
    if (!parents.has(address)) {
      const parent = defectParent ?? await api(run.config, run.joppaWorker, 'joppa_objects', {workspace: run.workspace, address,
        fields: ['revision', 'present', 'data.lane_no_commit']});
      if (parent?.address !== address || parent.kind !== 'ac') throw new Error('Failed Task needs its parent AC');
      parents.set(address, parent);
    }
    operations.push({command: saveNode(object, {stage: 'failed', ...taskChanges, assignee: undefined}, reason)});
  }
  for (const parent of parents.values()) {
    // A package can contain several Tasks of this AC. Count the lane only once.
    const update = {stage: defectParent ? parentStage ?? run.config.repairDelivery.returnStage : 'to_decide'};
    // A final timeout can return the AC to planning without a retry.
    // A confirmed host stop is not a lane without a commit. It keeps the lane counter.
    if (countLane && !defectParent && !staleRecovery && !infrastructureFailure(code) && run.overtimeRecord?.requeued !== false) {
      const previous = parent.document.data.lane_no_commit ?? 0;
      if (!Number.isSafeInteger(previous) || previous < 0 || !Number.isSafeInteger(previous + 1))
        throw new Error('Invalid lane failure count');
      update.lane_no_commit = previous + 1;
      if (update.lane_no_commit === 3) operations.push({command: {
        op: 'note', target: parent.address, id: 'owner-question-lane-' + parent.current_revision,
        text: 'OPEN QUESTION (Owner): Three lanes ended without a commit. Change the scope or keep the current plan?\n' +
          reason.slice(0, 800),
      }});
    }
    operations.unshift({command: saveNode(parent, update, reason)});
  }
  return batchRequest(run, await laneStops(run, operations.map(row => row.command), stops));
}
