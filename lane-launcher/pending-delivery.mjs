// A checked branch waits for target integration. It does not complete its Tasks.
import {requireSizePublication} from './size-handoff.mjs';
import {isDeepStrictEqual} from 'node:util';
import {api, batchRequest} from './joppa-common.mjs';
import {writeOutcome} from './outcome-write.mjs';
import {saveNode} from './joppa-nodes.mjs';
import {clearRepairMarkers} from './repair-delivery.mjs';
import {branchSuccessStatus} from './branch-outcome.mjs';
import {overtimeTerminalFields} from './overtime-policy.mjs';
const require = (ok, message) => { if (!ok) throw new Error(message); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function validatePendingDelivery(config) {
  if (config.delivery !== 'branch') return;
  require(/^[A-Z][A-Z0-9_]{0,31}$/.test(branchSuccessStatus(config)) &&
    !['PENDING_LANDING', 'FAILED', 'BLOCKED', 'RUNNING'].includes(branchSuccessStatus(config)),
  'branchSuccessStatus must be an uppercase success code, such as DONE');
  const data = config.pendingDeliveryData;
  require(object(data) && Object.keys(data).length &&
    !Object.keys(data).some(key => ['assignee', 'commit', 'repository', 'delivery', 'acceptance'].includes(key)),
  'Branch delivery needs pendingDeliveryData: a nonempty native data patch without host-owned fields');
}

export async function recordPendingDelivery({run, objects, sha, branch, runId, persist, result, refresh, resets = []}) {
  validatePendingDelivery(run.config);
  requireSizePublication(run, objects, sha, branch);
  require(!run.completionRequest, 'An earlier branch completion request needs recovery before pending delivery');
  const saved = run.pendingDeliveryRequest?.operations[0]?.command.data.delivery;
  const delivery = {state: 'pending', branch, head: sha, target: run.repository.targetBranch, run: runId,
    ...(saved ? saved.pushed_at ? {pushed_at: saved.pushed_at} : {} : {pushed_at: new Date().toISOString()})};
  const changes = {...run.config.pendingDeliveryData, assignee: undefined, commit: sha,
    repository: run.repository.id, delivery};
  // Owner, 3 Dec 2026: an ordinary delivery also drops a stale Lander red tag and hold, so the Lander takes the Task.
  const staleRed = node => {
    const policy = run.config.repairDelivery, d = node.document?.data ?? node.data ?? {}, out = {};
    // crew/pm review, 4 Dec 2026: only a new head clears the red markers. The same head keeps them, so a plain
    // delivery cannot bypass the repair attempt limit.
    if (!policy || d.delivery?.head === sha) return out;
    if (Array.isArray(d.tags) && d.tags.includes(policy.redTag)) out.tags = d.tags.filter(tag => tag !== policy.redTag);
    for (const [key, value] of Object.entries(policy.redData || {})) if (d[key] === value) out[key] = null;
    return out;
  };
  const commandsFor = nodes => nodes.map(node => saveNode(node, {...overtimeTerminalFields(run, node), ...changes, ...(run.repairDelivery ? clearRepairMarkers(run.config, node, run.repairDelivery) : staleRed(node))},
    `Checked branch ${branch} at ${sha} waits for target ${run.repository.targetBranch}. Run: ${runId}`));
  const commands = [...commandsFor(objects), ...resets];
  if (run.pendingDeliveryRequest) {
    require(isDeepStrictEqual(run.pendingDeliveryRequest.operations.map(row => row.command), commands),
      'Saved branch handoff differs from the checked publication; inspect its receipt');
  } else run.pendingDeliveryRequest = batchRequest(run, commands);
  persist();
  await writeOutcome(run, 'pendingDeliveryRequest', persist, refresh, nodes => {
    requireSizePublication(run, nodes, sha, branch);
    return commandsFor(nodes).map(command => ({command}));
  });
  const tasks = [];
  for (const node of objects) {
    const current = await api(run.config, run.joppaWorker, 'joppa_objects', {workspace: run.workspace, address: node.address,
      fields: ['revision', 'present', 'data']});
    const data = current.document?.data;
    require(current.address === node.address && current.historical === false && current.document.present === true &&
      !data.assignee && data.commit === sha && data.repository === run.repository.id &&
      isDeepStrictEqual(data.delivery, delivery) && (!run.repairDelivery ||
        Object.entries(clearRepairMarkers(run.config, node, run.repairDelivery)).every(([key, value]) => value === null ? !Object.hasOwn(data, key) : isDeepStrictEqual(data[key], value))) && Object.entries(run.config.pendingDeliveryData)
        .every(([key, value]) => value === null ? !Object.hasOwn(data, key) : isDeepStrictEqual(data[key], value)),
    'Joppa did not confirm the pending branch handoff for every Task');
    tasks.push({address: node.address, status: 'pending', revision: current.current_revision});
  }
  run.pendingDeliveryConfirmed = true;
  persist();
  result.pendingDelivery = true;
  result.status = branchSuccessStatus(run.config);
  result.tasks = tasks;
}
