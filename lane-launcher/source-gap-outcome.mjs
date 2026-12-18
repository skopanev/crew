import {SOURCE_FIELDS} from './joppa-detail.mjs';
import {api, batchRequest, claimTasks, mutateTasks, sameContext, sameContract} from './joppa-common.mjs';
import {failureOrigin} from './failure-exit.mjs';
import {nodeAssignee, saveNode} from './joppa-nodes.mjs';
import {writerGone, checkoutPath} from './retained-checkout.mjs';
import {sourceGapCommands, sourceGapTags} from './source-gap.mjs';

const need = (ok, message) => { if (!ok) throw new Error('SOURCE_GAP: ' + message); };

export async function finishSourceGap(run, result, artifacts, objects, persist) {
  if (!run.sourceGapRequest) {
    if (result.code === 0 || !sourceGapTags(run.config)) return false;
    const origin = failureOrigin(result, artifacts);
    if (origin.signal !== 'SOURCE_GAP') return false;
    need(['cbm_discovery', 'implement_code', 'expert_review_synthesis', 'git_fix'].includes(origin.node) &&
      !result.cleanupError && !result.publicationUncertain && (!run.launchPgid || writerGone(run, checkoutPath(run))),
    'The lane must stop before publication.');
    const value = JSON.parse(origin.message);
    const snapshot = run.claim.contexts?.find(item => item.criterion && item.address === value.ac);
    need(snapshot && snapshot.revision === value.revision, 'The AC is outside the claimed context or stale.');
    const read = address => api(run.config, run.joppaWorker, 'joppa_objects', {workspace: run.workspace, address, fields: SOURCE_FIELDS});
    const ac = await read(snapshot.address);
    need(ac.address === snapshot.address && !nodeAssignee(ac) && sameContext(ac, snapshot, run.claim),
      'The AC changed or has a planner.');
    for (const context of run.claim.contexts.filter(row => row.source)) {
      const current = await read(context.address);
      need(current.address === context.address && current.current_revision === context.revision &&
        current.historical === false && current.document?.present && sameContext(current, context, run.claim),
      'A Source changed during the lane.');
    }
    const commands = sourceGapCommands(run.config, ac, snapshot.revision, value);
    for (const claim of claimTasks(run)) {
      const task = objects.find(item => item.address === claim.address);
      need(task && run.claim.assignee && nodeAssignee(task) === run.claim.assignee &&
        claim.revision === task.current_revision && sameContract(task, claim, run.claim),
      'A Task changed or the lane no longer owns it.');
      commands.push(saveNode(task, {assignee: undefined}, 'Release the lane while the AC waits for a Source.'));
    }
    run.sourceGapRequest = batchRequest(run, commands);
    persist();
  }
  await mutateTasks(run, run.sourceGapRequest);
  result.reasonCode = 'SOURCE_GAP';
  result.blocked = result.blockConfirmed = true;
  result.tasks = claimTasks(run).map(task => ({address: task.address, status: 'open'}));
  return true;
}
