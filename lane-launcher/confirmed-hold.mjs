// Match a single infrastructure release to its original AC stop. Never clear a shared or changed hold.
import {isDeepStrictEqual as equal} from 'node:util';
import {addAcStops, stopFields} from './ac-stop.mjs';
import {infrastructureStop} from './failure-exit.mjs';
import {sameContract} from './joppa-common.mjs';
import {excludedNodeTag, nodeAssignee} from './joppa-nodes.mjs';

const need = (ok, message) => { if (!ok) throw new Error('INFRA_HOLD: ' + message); };

export async function confirmedHold(run, task, parent, tag, read) {
  const request = run.blockRequest, rows = request.operations, saved = rows[0]?.command;
  const held = run.claim.tasks?.[0], address = task.document.parent;
  need(parent.address === address && parent.kind === 'ac' && parent.historical === false &&
    parent.document.present && !nodeAssignee(parent) && parent.blocked !== true &&
    task.historical === false && task.document.present && !nodeAssignee(task), 'Missing or assigned Task or AC');
  if (rows.length === 1 && !run.acStopRequired) {
    need(task.document.data.tags?.includes(tag) && equal(task.document.data.tags, saved.data.tags) &&
      saved.op === 'save_object' && saved.kind + ':' + saved.id === task.address, 'Unexpected Task hold');
    return null;
  }

  const change = rows[1]?.command, note = rows[2]?.command, result = run.result;
  need(run.acStopRequired === true && run.acStopTags?.[address] === tag && run.releaseConfirmed === true &&
    run.claim.tasks.length === 1 && held.address === task.address && held.parent?.address === address &&
    result.tasks.length === 1 && result.tasks[0].address === task.address && result.tasks[0].status === 'infra_hold' &&
    result.tasks[0].revision === task.current_revision && request.workspace === run.workspace && request.request_id &&
    rows.length === 3 && saved.op === 'save_object' && saved.kind + ':' + saved.id === task.address &&
    saved.revision === held.revision && task.current_revision === held.revision + 1 &&
    equal(saved.data, {assignee: null, stage: task.document.data.stage, infra_failures: task.document.data.infra_failures}) &&
    !task.document.data.tags?.includes(tag) && sameContract(task, held, run.claim), 'Unconfirmed Task release');
  const revision = change.revision;
  need(Number.isSafeInteger(revision) && revision > 0 && parent.current_revision === revision + 1 &&
    change.kind + ':' + change.id === address && note.target === address, 'Different AC or revision');
  const before = await read('joppa_objects', {address, revision, fields: [...stopFields, 'current_revision']});
  const tags = before.document.data.tags ?? [];
  need(before.address === address && before.kind === 'ac' && before.document.present && before.historical === true &&
    before.document.revision === revision && before.current_revision === parent.current_revision &&
    Array.isArray(tags) && !tags.includes(tag) && sameContract(before, held.parent, run.claim) &&
    sameContract(parent, held.parent, run.claim) && equal(parent.document.data, {...before.document.data, tags: [...tags, tag]}),
  'Existing hold or changed AC');
  const stop = infrastructureStop(task, result.reasonCode, saved.data.infra_failures, tag);
  const expected = await addAcStops([], [stop], run.claim.runId,
    () => ({...before, current_revision: revision, historical: false}));
  const comment = parent.annotations?.comments?.[note.id];
  need(equal(expected, [change, note]) && comment?.text === note.text && !comment.withdrawn, 'Missing AC stop evidence');
  return {address, revision: parent.current_revision, tags};
}

export function contextExcluded(node, config, hold, tag) {
  const tags = config.joppa.excludeTags;
  return excludedNodeTag(node, hold?.address === node.address ? tags.filter(value => value !== tag) : tags);
}
