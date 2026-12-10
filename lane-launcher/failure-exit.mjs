import {api, batchRequest} from './joppa-common.mjs';
import {nodeAssignee, saveNode} from './joppa-nodes.mjs';
import {repairSettings, repairAttempts} from './repair-delivery.mjs';
import {overtimeTerminalFields} from './overtime-policy.mjs';

// Persist this single request before sending it. Replays use its request ID and never increment a counter again.
export async function failureRequest(run, objects, reason, {parent: defectParent, changes = {}} = {}) {
  const operations = [], parents = new Map();
  for (const object of objects) {
    const assignee = nodeAssignee(object);
    if (assignee && assignee !== run.claim?.assignee) throw new Error('Task holder changed; failure outcome refused');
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
