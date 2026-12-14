import fs from 'node:fs';
import path from 'node:path';
import {api, batchRequest} from './joppa-common.mjs';
import {nodeAssignee, nodeStage, saveNode} from './joppa-nodes.mjs';
import {repairSettings, repairAttempts} from './repair-delivery.mjs';
import {overtimeTerminalFields} from './overtime-policy.mjs';

// Match explicit environment codes. A generic timeout or gate refusal does not prove an environment fault.
export const infrastructureFailure = code => ['GATE_INFRA', 'JOPPA_UNAVAILABLE', 'JOPPA_BUDGET_EXHAUSTED',
  'NO_GIT_KEY', 'FETCH_FAILED', 'WORKTREE_PREEXISTED', 'LANE_STARTUP_FAILED', 'STARTUP_INTERRUPTED'].includes(code);
export const INFRA_HOLD_TAG = 'infra-hold';

// A journal timeout can hide the original gate signal in the notification.
export function failureOrigin(result, artifacts) {
  if (result.code === 73) return {signal: 'WORKTREE_PREEXISTED'};
  const file = artifacts && path.join(artifacts, 'origin.json');
  const origin = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  if (!origin.signal && infrastructureFailure(result.reasonCode)) return { ...origin, signal: result.reasonCode };
  return origin;
}

function infrastructureChanges(object, code, tag) {
  const previous = object.document.data.infra_failures ?? 0, count = previous + 1;
  if (!Number.isSafeInteger(previous) || previous < 0 || !Number.isSafeInteger(count))
    throw new Error('Task infra_failures must be a nonnegative integer below its limit');
  const tags = object.document.data.tags ?? [];
  if (!Array.isArray(tags)) throw new Error('Task tags must be an array');
  return {infra_failures: count, ...(count >= 3 || code === 'WORKTREE_PREEXISTED'
    ? {tags: [...new Set([...tags, tag])]} : {})};
}

function infrastructureReason(reason, changes, tag) {
  return `${reason} Infrastructure failure count: ${changes.infra_failures}/3.` +
    (changes.tags?.includes(tag)
      ? ` Retry paused by ${tag}. Fix the environment, reset infra_failures and remove the hold tag before retrying.`
      : ' Keep this Task available for a retry.');
}

export function infrastructureSave(object, code, reason, tag = INFRA_HOLD_TAG) {
  const stage = nodeStage(object);
  if (typeof stage !== 'string' || !stage.trim()) throw new Error('Infrastructure retry needs the current Task stage');
  const infra = infrastructureChanges(object, code, tag);
  return saveNode(object, {assignee: undefined, stage, ...infra}, infrastructureReason(reason, infra, tag));
}

// Persist this single request before sending it. Replays use its request ID and never increment a counter again.
export async function failureRequest(run, objects, reason, {parent: defectParent, changes = {}, infrastructure = null} = {}) {
  const operations = [], parents = new Map();
  for (const object of objects) {
    const assignee = nodeAssignee(object);
    if (assignee && assignee !== run.claim?.assignee) throw new Error('Task holder changed; failure outcome refused');
    if (infrastructure) {
      if (!assignee) throw new Error('Infrastructure retry needs an active Task claim');
      operations.push({command: infrastructureSave(object, infrastructure, reason, run.config.infrastructureHoldTag)});
      continue;
    }
    const policy = repairSettings(run.config), taskChanges = {...overtimeTerminalFields(run, object), ...changes};
    let stuck = false, failure = reason;
    if (policy) {
      const field = policy.attemptField, prior = object.document.data[field], supplied = changes[field];
      const previous = repairAttempts(run.config, object), count = supplied?.count ?? previous + 1;
      if (!Number.isSafeInteger(count) || count !== previous + 1) throw new Error('Task failure must add one repair attempt');
      const delivery = object.document.data.delivery;
      taskChanges[field] = supplied || {...prior, ...(delivery?.branch && delivery?.head ?
        {branch: delivery.branch, head: delivery.head} : {}), count};
      stuck = count >= policy.maxAttempts;
      if (stuck) taskChanges.tags = [...new Set([...(object.document.data.tags || []), ...(changes.tags || []), policy.exhaustedTag])];
      failure = `${reason} Dolber failure count: ${count}/${policy.maxAttempts}.${stuck ?
        ' Resolve the cause before removing ' + policy.exhaustedTag + '.' : ''}`;
    }
    if (object.document.data.commit && !defectParent) {
      operations.push({command: saveNode(object, {...taskChanges, assignee: undefined, stage: run.config.FAILED_TASK_STAGE}, failure)});
      continue;
    }
    const address = object.document.parent;
    if (!parents.has(address)) {
      const parent = defectParent ?? await api(run.config, run.joppaWorker, 'joppa_objects', {workspace: run.workspace, address});
      if (parent?.address !== address || parent.kind !== 'ac') throw new Error('Failed Task needs its parent AC');
      const count = parent.document?.data?.dolber_failures ?? 0;
      if (!Number.isSafeInteger(count) || count < 0) throw new Error('AC dolber_failures must be a nonnegative integer');
      parents.set(address, {parent, count, stuck: false});
    }
    const entry = parents.get(address);
    entry.count++;
    if (stuck || entry.count >= 3) entry.stuck = true;
    const tags = object.document.data.tags ?? [];
    operations.push({command: saveNode(object, {...taskChanges, assignee: undefined, stage: 'failed',
      ...(entry.count >= 3 ? {tags: [...new Set([...(taskChanges.tags || tags), 'stuck'])]} : {})}, failure)});
  }
  for (const {parent, count, stuck} of parents.values()) {
    if (!Number.isSafeInteger(count)) throw new Error('AC dolber_failures exceeds the integer limit');
    const tags = parent.document.data.tags ?? [];
    operations.unshift({command: saveNode(parent, {stage: 'to_decide', dolber_failures: count,
      ...(stuck && !tags.includes('stuck') ? {tags: [...tags, 'stuck']} : {})}, reason)});
  }
  return batchRequest(run, operations.map(row => row.command));
}
