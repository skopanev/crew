import {isDeepStrictEqual as same} from 'node:util';
import {repairEvidence} from './repair-delivery.mjs';
import {currentContext} from './acceptance-identity.mjs';
import {contextLive, heldBy, released} from './claim-guard.mjs';
import {claimReads} from './dependencies.mjs';
import {api, batchRequest, sameContract} from './joppa-common.mjs';
import {excludedNodeTag, nodeStage, saveNode} from './joppa-nodes.mjs';
import {need, sha} from './host-pressure.mjs';
import {ownedLaneClaims} from './terminal-claims.mjs';

export function recoveryNote(run, receipt, instructions) {
  const key = run.result.reasonCode === 'HOLD_UNCONFIRMED' ? 'stop_receipt_sha256' : 'pressure_receipt_sha256';
  const header = {task: run.task, dolber_run: run.claim.runId, [key]: receipt};
  const text = 'RECOVERY ' + JSON.stringify(header) + '\n' + instructions.trim();
  need(instructions.trim() && !/[\0\r]/.test(instructions) && [...text].length <= 3000,
    'supply a short recovery summary and review findings');
  return {op: 'note', id: 'recovery-' + header.dolber_run, target: run.task, text};
}
const reader = run => (tool, args) => api(run.config, run.joppaWorker, tool, {workspace: run.workspace, ...args});

export async function pressureClaim(run) {
  const {claim, config} = run, saved = claim.tasks[0], parent = saved.parent;
  need(parent?.criterion && claim.contexts.some(row => same(row, parent)), 'missing original acceptance context');
  const read = reader(run);
  await read('joppa_tree', {});
  await read('joppa_help', {});
  const {object, dependencies} = claimReads(read, [saved, ...claim.contexts],
    ['parent_changed', 'blocked', 'comments'], config);
  const task = await object(run.task), ac = await object(parent.address);
  const data = task.document.data;
  need(task.address === run.task && heldBy(run, task) && task.current_revision === saved.revision &&
    task.document.parent === parent.address && sameContract(task, saved, claim) &&
    !data.crew_overtime, 'Task or assignment changed');
  const repair = run.repairDelivery;
  if (repair) need(data.commit === repair.head && data.delivery?.source === 'tester' &&
    data.delivery.state === 'repair' && data.delivery.run === repair.run &&
    same(repairEvidence(config, task, ac), repair), 'Tester delivery changed');
  else need(!data.commit && !data.delivery && !data.tester, 'unexpected delivery');
  need(!Object.values(task.annotations.comments ?? {}).some(row =>
    /^(recovery-|lander-|withdraw-delivery-)/.test(row.id) || row.id.startsWith('tester-') &&
      !(repair && same(saved.ticket.annotations.comments?.[row.id], row))),
  'previous recovery or publication note');
  need(ac.current_revision === parent.revision && ac.contract_hash === parent.contract_hash &&
    [task, ac].every(node => node.blocked === false && node.parent_changed === false &&
      nodeStage(node) === config.joppa.filter.data.stage && !excludedNodeTag(node, config.joppa.excludeTags)),
  'Task or acceptance is blocked or changed');
  need((await dependencies(task.address)).ready, 'Task dependency is not ready');
  for (const context of claim.contexts) {
    const node = await object(context.address);
    need(node.address === context.address && contextLive(node) && !node.parent_changed &&
      !excludedNodeTag(node, config.joppa.excludeTags) && (await dependencies(node.address)).ready &&
      await currentContext(node, context, claim, read), 'context changed or blocked: ' + context.address);
  }
  const owned = await ownedLaneClaims(run);
  need(owned.length === 1 && owned[0].address === task.address && owned[0].current_revision === saved.revision,
    'expected a single current assignment');
  return {task, ac, revision: task.current_revision, acceptance: ac.current_revision,
    contract: sha(JSON.stringify([task.document, ac.document, task.annotations.comments ?? {}]))};
}

export function pressureRequest(run, claim, note) {
  return batchRequest(run, [saveNode(claim.ac, {}, 'Check the acceptance revision before release.'),
    saveNode(claim.task, {assignee: null}, 'Release the stopped worker after a verified stop.'), note]);
}

export async function confirmRelease(run, claim, note) {
  const task = await reader(run)('joppa_objects', {address: run.task, fields: ['revision', 'present', 'data', 'comments']});
  const saved = task.annotations.comments?.[note.id];
  const withoutHolder = data => { const {assignee, ...rest} = data; return rest; };
  need(task.address === run.task && released(task) && task.current_revision === claim.revision + 1 &&
    same(withoutHolder(task.document.data), withoutHolder(claim.task.document.data)) &&
    saved?.withdrawn !== true && saved?.text === note.text && !(await ownedLaneClaims(run)).length,
  'inspect the saved release request and Task before any retry');
  return task.current_revision;
}
