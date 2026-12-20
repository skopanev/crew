// A host pressure stop can move once from a released Task to its original AC.
import {isDeepStrictEqual as equal} from 'node:util';
import {laneAssignee} from './claim-files.mjs';
import {infrastructureStop} from './failure-exit.mjs';
import {need, sha} from './host-pressure.mjs';
import {contractDigest} from './joppa-common.mjs';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';
import {nodeAssignee} from './joppa-nodes.mjs';

export async function pressureHistory(run, task, parent, read) {
  const snapshot = (address, revision) => read('joppa_objects', {address, revision,
    fields: [...CONTRACT_FIELDS, 'current_revision']});
  const held = run.claim.tasks[0], ac = held.parent;
  need(run.claim.tasks.length === 1 && held.address === task.address && ac?.address === parent.address &&
    held.revision === task.current_revision - 2 && ac.revision === parent.current_revision - 1,
  'unexpected transfer revisions');
  const claimed = await snapshot(task.address, held.revision);
  const stopped = await snapshot(task.address, held.revision + 1);
  const before = await snapshot(parent.address, ac.revision);
  return {claimed, stopped, before, parent};
}

function version(node, live, kind, revision) {
  need(node.address === live.address && node.kind === kind && node.document.present === true &&
    node.document.revision === revision && Number.isSafeInteger(revision) && revision > 0 &&
    node.current_revision === live.current_revision && node.historical === (revision !== live.current_revision) &&
    node.document.parent === live.document.parent && equal(node.document.links, live.document.links) &&
    equal(node.relations, live.relations) && equal(node.remote_links, live.remote_links) &&
    node.remote_links_revision === live.remote_links_revision, 'different pressure history');
}

// A release may change only the stop tag. The contract digest alone omits counters and stage.
export function pressureParentIdentity(node) {
  const {tags, ...data} = node.document.data;
  return sha(JSON.stringify([contractDigest(node), data, node.relations]));
}

export function transferredHold(run, task, tag, {claimed, stopped, before, parent}) {
  const {claim, result, blockRequest: request} = run, held = claim.tasks[0], ac = held.parent;
  const revision = held.revision, address = task.document.parent, saved = request.operations[0].command;
  need(!run.acStopRequired && run.releaseConfirmed === true && run.failureInfrastructure === true &&
    request.workspace === run.workspace && request.request_id && request.operations.length === 1 &&
    saved.op === 'save_object' && saved.kind + ':' + saved.id === task.address && saved.revision === revision &&
    result.tasks.length === 1 && result.tasks[0].address === task.address &&
    result.tasks[0].status === 'infra_hold' && result.tasks[0].revision === revision + 1,
  'unconfirmed historical pressure stop');
  need(claim.claimed === true && claim.workspace === run.workspace && claim.assignee === laneAssignee(claim.runId) &&
    claim.tasks.length === 1 && held.address === task.address && claim.address === task.address &&
    claim.revision === revision && claim.digest === held.digest &&
    parent.address === address && ac.address === address && equal(claim.parent, ac) &&
    equal(claim.contexts.filter(row => row.address === address), [ac]) &&
    task.current_revision === revision + 2 && parent.current_revision === ac.revision + 1 &&
    !nodeAssignee(task) && !nodeAssignee(stopped) && !nodeAssignee(parent) && parent.blocked !== true,
  'different pressure claim or parent');
  version(task, task, 'task', revision + 2);
  version(claimed, task, 'task', revision);
  version(stopped, task, 'task', revision + 1);
  version(parent, parent, 'ac', ac.revision + 1);
  version(before, parent, 'ac', ac.revision);
  const {assignee, tags = [], ...data} = claimed.document.data;
  const count = (data.infra_failures ?? 0) + 1, prior = before.document.data, original = prior.tags ?? [];
  need(assignee === claim.assignee && typeof data.stage === 'string' && data.stage.trim() &&
    Number.isSafeInteger(count) && count > 0 && infrastructureStop(task, result.reasonCode, count, tag) &&
    Array.isArray(tags) && !tags.includes(tag) && Array.isArray(original) && !original.includes(tag) &&
    equal(saved.data, {assignee: null, stage: data.stage, infra_failures: count, tags: [...tags, tag]}) &&
    equal(stopped.document.data, {...data, infra_failures: count, tags: saved.data.tags}) &&
    equal(task.document.data, {...data, infra_failures: count, tags}) &&
    equal(parent.document.data, {...prior, tags: [...original, tag]}) &&
    [claimed, stopped, task].every(row => contractDigest(row) === held.digest) &&
    [before, parent].every(row => contractDigest(row) === ac.digest), 'unexpected pressure stop transfer');
  return {address, revision: parent.current_revision, tags: original,
    transfer: {request: request.request_id, claim: revision, release: revision + 1, parent: ac.revision,
      identity: pressureParentIdentity(before)}};
}
