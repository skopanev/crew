// A checked branch waits for target integration. It does not complete its Tasks.
import {isDeepStrictEqual} from 'node:util';
import {api, batchRequest} from './joppa-common.mjs';
import {writeOutcome, confirmedOutcome} from './outcome-write.mjs';
import {rebuildPublication, guardRebuild} from './rebuild-publication.mjs';
import {saveNode} from './joppa-nodes.mjs';
import {requireCurrentRepair, clearRepairMarkers} from './repair-delivery.mjs';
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

function removeRed(policy, data) {
  const out = {};
  if (Array.isArray(data.tags) && data.tags.includes(policy.redTag)) out.tags = data.tags.filter(tag => tag !== policy.redTag);
  for (const [key, value] of Object.entries(policy.redData)) if (data[key] === value) out[key] = null;
  return out;
}

export async function recordPendingDelivery({run, objects, sha, branch, runId, persist, result, refresh, resets = [], retest}) {
  require(retest === undefined, 'Unsupported retest request. Use the normal Tester queue.');
  validatePendingDelivery(run.config);
  requireCurrentRepair(run);
  require(!run.completionRequest, 'An earlier branch completion request needs recovery before pending delivery');
  const saved = run.pendingDeliveryRequest?.operations[0]?.command.data.delivery;
  const delivery = {state: 'pending', branch, head: sha, target: run.repository.targetBranch, run: runId,
    ...(saved ? saved.pushed_at ? {pushed_at: saved.pushed_at} : {} : {pushed_at: new Date().toISOString()})};
  const changes = {...run.config.pendingDeliveryData, assignee: undefined, commit: sha,
    repository: run.repository.id, delivery};
  if (saved && run.claim?.ticket?.rebuild) {
    const read = (tool, args) => api(run.config, run.joppaWorker, tool, {...args, workspace: run.workspace});
    if (await confirmedOutcome(run, read, result, sha, branch, runId, true)) {
      persist();
      return;
    }
  }
  const replacement = await rebuildPublication(run, objects, sha, branch);
  const markers = node => {
    const previous = node.document?.data?.delivery ?? node.data?.delivery ?? {};
    require(!Object.hasOwn(previous, 'group_return') && !Object.hasOwn(previous, 'admission_return'),
      'Archived returns cannot authorize publication');
    if (replacement) {
      require(node.address === replacement.node.address && node.current_revision === replacement.node.current_revision &&
        isDeepStrictEqual(node.document.data, replacement.node.document.data), 'Recheck the rebuilt candidate after a change');
      return replacement.patch;
    }
    if (run.repairDelivery) {
      const patch = clearRepairMarkers(run.config, node, run.repairDelivery), policy = run.config.repairDelivery;
      require(!policy || patch[policy.attemptField].count <= policy.maxAttempts, 'Repair budget exceeded');
      return patch;
    }
    // Ordinary delivery removes stale markers only for a new head.
    const policy = run.config.repairDelivery, data = node.document?.data ?? node.data ?? {};
    return policy && data.delivery?.head !== sha ? removeRed(policy, data) : {};
  };
  const commandsFor = nodes => nodes.map(node => saveNode(node,
    {...overtimeTerminalFields(run, node), ...changes, ...markers(node)},
    `Checked branch ${branch} at ${sha} waits for target ${run.repository.targetBranch}. Run: ${runId}`));
  const commands = [...commandsFor(objects), ...guardRebuild(replacement, resets)];
  if (run.pendingDeliveryRequest) {
    require(isDeepStrictEqual(run.pendingDeliveryRequest.operations.map(row => row.command), commands),
      'Saved branch handoff differs from the checked publication; inspect its receipt');
  } else run.pendingDeliveryRequest = batchRequest(run, commands);
  persist();
  await writeOutcome(run, 'pendingDeliveryRequest', persist, replacement ? undefined : refresh, nodes => commandsFor(nodes).map(command => ({command})));
  const tasks = [];
  for (const node of objects) {
    const current = await api(run.config, run.joppaWorker, 'joppa_objects', {workspace: run.workspace, address: node.address,
      fields: ['revision', 'present', 'data']});
    const data = current.document?.data;
    const matches = patch => Object.entries(patch).every(([key, value]) =>
      value === null ? !Object.hasOwn(data, key) : isDeepStrictEqual(data[key], value));
    require(current.address === node.address && current.historical === false && current.document.present === true &&
      !data.assignee && data.commit === sha && data.repository === run.repository.id &&
      isDeepStrictEqual(data.delivery, delivery) && (replacement ? matches(replacement.patch) : !run.repairDelivery || matches(markers(node))) &&
      matches(run.config.pendingDeliveryData),
    'Joppa did not confirm the pending branch handoff for every Task');
    tasks.push({address: node.address, status: 'pending', revision: current.current_revision});
  }
  run.pendingDeliveryConfirmed = true;
  persist();
  result.pendingDelivery = true;
  result.status = branchSuccessStatus(run.config);
  result.tasks = tasks;
}
