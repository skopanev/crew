import {api, batchRequest} from './joppa-common.mjs';
import {nodeAssignee, saveNode} from './joppa-nodes.mjs';

// Persist this single request before sending it. Replays use its request ID and never increment a counter again.
export async function failureRequest(run, objects, reason, notes = []) {
  const operations = [], parents = new Map();
  for (const [index, object] of objects.entries()) {
    const assignee = nodeAssignee(object);
    if (assignee && assignee !== run.claim?.assignee) throw new Error('Task holder changed; failure outcome refused');
    if (object.document.data.commit) {
      operations.push({command: saveNode(object, {assignee: undefined, stage: run.config.FAILED_TASK_STAGE}, reason)});
      continue;
    }
    const address = object.document.parent;
    if (!parents.has(address)) {
      const parent = await api(run.config, run.joppaWorker, 'joppa_objects', {workspace: run.workspace, address});
      if (parent?.address !== address || parent.kind !== 'ac') throw new Error('Failed Task needs its parent AC');
      const count = parent.document?.data?.dolber_failures ?? 0;
      if (!Number.isSafeInteger(count) || count < 0) throw new Error('AC dolber_failures must be a nonnegative integer');
      parents.set(address, {parent, count});
    }
    parents.get(address).count++;
    if (assignee) operations.push({ref: `failed${index}`,
      command: saveNode(object, {assignee: undefined}, reason)});
    operations.push({command: {op: 'archive_object', target: object.address,
      revision: assignee ? {$ref: `failed${index}/saved_revision`} : object.current_revision, reason}});
  }
  for (const {parent, count} of parents.values()) {
    if (!Number.isSafeInteger(count)) throw new Error('AC dolber_failures exceeds the integer limit');
    const tags = parent.document.data.tags ?? [];
    operations.unshift({command: saveNode(parent, {stage: 'to_decide', dolber_failures: count,
      return_note: Array.from(reason.replace(/\btask:/g, '')).slice(0, 1000).join(''),
      ...(count >= 3 && !tags.includes('stuck') ? {tags: [...tags, 'stuck']} : {})}, reason)});
  }
  const request = batchRequest(run, [...notes, ...operations.map(row => row.command)]);
  operations.forEach((row, index) => { if (row.ref) request.operations[index + notes.length].ref = row.ref; });
  return request;
}
