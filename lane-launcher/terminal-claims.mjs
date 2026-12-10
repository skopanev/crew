// Release only this stopped run's claims when a broader outcome write fails.
import {api, batchRequest, claimTasks, runTasks, mutateTasks} from './joppa-common.mjs';
import {nodeAssignee, nodePages, saveNode} from './joppa-nodes.mjs';
import {checkoutPath, writerGone} from './retained-checkout.mjs';
import {save} from './runtime.mjs';

const need = (ok, message) => { if (!ok) throw new Error(message); };

export async function ownedLaneClaims(run) {
  const requested = [...new Set((run.claimRequest?.operations ?? [])
    .map(row => row.command?.data?.assignee).filter(Boolean))];
  const owner = run.claim?.assignee ?? (requested.length === 1 ? requested[0] : null);
  need(typeof owner === 'string' && owner.startsWith('crew-lane:'), 'Lane claim holder is missing');
  const expected = new Set((run.claim ? claimTasks(run) : runTasks(run)).map(item => item.address)), found = [];
  const read = (tool, args) => api(run.config, run.joppaWorker, tool, {workspace: run.workspace, ...args});
  for await (const page of nodePages(read, {parent: '*', assignee: owner,
    fields: ['revision', 'data.assignee'], limit: 25, status: ['red', 'yellow', 'orange', 'blue', 'green']})) {
    for (const row of page.items) {
      const assignee = nodeAssignee(row) ?? row.assignee;
      need(expected.has(row.address) && assignee === owner && Number.isSafeInteger(row.revision) && row.revision > 0,
        'Current lane claim metadata differs');
      found.push({address: row.address, current_revision: row.revision, historical: false,
        document: {present: true, data: {assignee}}});
    }
  }
  return found;
}

export async function releaseTerminalClaims(run, stateFile, result, reason, {neverStarted = false} = {}) {
  need(neverStarted || writerGone(run, checkoutPath(run)), 'A lane writer is still alive; terminal claim release refused');
  const persist = () => save(stateFile, run), held = await ownedLaneClaims(run);
  const stage = run.config.FAILED_TASK_STAGE;
  const failed = typeof stage === 'string' && stage.trim() === stage && stage.length > 0;
  if (held.length) {
    run.terminalReleaseRequest ||= batchRequest(run, held.map(object => saveNode(object,
      {assignee: undefined, ...(failed ? {stage} : {})}, reason)));
    persist();
    await mutateTasks(run, run.terminalReleaseRequest);
  }
  need((await ownedLaneClaims(run)).length === 0, 'Joppa still shows this stopped run as a claim holder');
  run.releaseConfirmed = true;
  run.releaseResults = held.map(object => ({address: object.address, status: failed ? 'blocked' : 'released'}));
  result.released = true;
  result.held = false;
  result.blocked = result.blockConfirmed = failed && held.length > 0;
  result.tasks = run.releaseResults;
  persist();
}
