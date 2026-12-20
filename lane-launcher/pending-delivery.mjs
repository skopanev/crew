// A checked branch waits for target integration. It does not complete its Tasks.
import path from 'node:path';
import {plain} from './group-repair.mjs';
import {requireSizePublication, requireTesterPass} from './size-handoff.mjs';
import {isDeepStrictEqual} from 'node:util';
import {api, batchRequest, contractDigest} from './joppa-common.mjs';
import {writeOutcome} from './outcome-write.mjs';
import {saveNode} from './joppa-nodes.mjs';
import {clearRepairMarkers, repairAttempts, repairCandidate, repairSettings} from './repair-delivery.mjs';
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

// The coordinator verifies the runner failure. Bind its explicit retest to the same candidate and the confirmed queue receipt.
export function retestChanges(run, objects, sha, branch, retest) {
  const {config, repairDelivery: repair, claim} = run, policy = repairSettings(config);
  const [node] = objects, data = node.document.data, delivery = data.delivery;
  const attempt = data[policy.attemptField], key = data.tester?.key;
  // The host claim includes the lease. The frozen candidate excludes the Tester record.
  const authored = {...data};
  delete authored.tester;
  const frozen = contractDigest({...node, document: {...node.document, data: authored}});
  require(objects.length === 1 && claim.tasks.length === 1 && claim.tasks[0].address === node.address &&
    claim.tasks[0].digest === contractDigest(node) && policy.maxAttempts === 2 && repairAttempts(config, node) === 2 &&
    /^[a-f0-9]{40}$/.test(attempt.head) && attempt.branch && data.commit === sha && branch &&
    isDeepStrictEqual(retest, {task: node.address, key, commit: sha, branch, attempt}) &&
    isDeepStrictEqual(repair, claim.ticket?.integrationRepair) && !Object.hasOwn(repair ?? {}, 'group') &&
    !Object.hasOwn(delivery ?? {}, 'group_return') && !Object.hasOwn(delivery ?? {}, 'admission_return') &&
    (repair ? repairCandidate(config, node) && delivery.branch === repair.branch && delivery.head === repair.head &&
      delivery.target === repair.target && repair.target === run.repository.targetBranch &&
      (delivery.state === 'pending' || delivery.state === 'repair' && delivery.source === 'tester') : delivery == null),
  'Expected one unchanged Tester candidate with its exhausted repair budget');
  const {job, candidate} = requireTesterPass(run, node, sha, branch);
  const read = name => JSON.parse(plain(path.join(job, name)));
  const audit = read('retest-audit.json');
  require(audit.address === node.address && audit.commit === sha && audit.tree === candidate.tree &&
    candidate.tasks[0].digest === frozen && audit.contract === frozen && audit.replacement === key &&
    isDeepStrictEqual(audit.preserved_repair_attempt, attempt) &&
    /^[a-f0-9]{64}$/.test(audit.previous) && audit.previous !== key, 'Different retest audit');
  const receipt = read('retest-from-' + audit.previous + '.json');
  const command = receipt.arguments.operations[0].command, saved = receipt.result.results[0].object;
  require(receipt.status === 'confirmed' && command.op === 'save_object' && command.kind + ':' + command.id === node.address &&
    isDeepStrictEqual(command.data[policy.attemptField], attempt) && command.data.stage === 'to_test' &&
    command.data.tester?.key === key && command.data.tester.state === 'queued' &&
    command.data.tester.manifest_sha256 === data.tester.manifest_sha256 && saved.address === node.address &&
    saved.revision > command.revision && node.current_revision > saved.revision,
  'Missing confirmed retest admission');
  return {...removeRed(policy, data), [policy.attemptField]: attempt};
}

export async function recordPendingDelivery({run, objects, sha, branch, runId, persist, result, refresh, resets = [], retest}) {
  validatePendingDelivery(run.config);
  requireSizePublication(run, objects, sha, branch);
  require(!run.completionRequest, 'An earlier branch completion request needs recovery before pending delivery');
  const saved = run.pendingDeliveryRequest?.operations[0]?.command.data.delivery;
  const delivery = {state: 'pending', branch, head: sha, target: run.repository.targetBranch, run: runId,
    ...(saved ? saved.pushed_at ? {pushed_at: saved.pushed_at} : {} : {pushed_at: new Date().toISOString()})};
  const changes = {...run.config.pendingDeliveryData, assignee: undefined, commit: sha,
    repository: run.repository.id, delivery};
  const markers = (node, nodes) => {
    if (retest !== undefined) return retestChanges(run, nodes, sha, branch, retest);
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
    {...overtimeTerminalFields(run, node), ...changes, ...markers(node, nodes)},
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
    const matches = patch => Object.entries(patch).every(([key, value]) =>
      value === null ? !Object.hasOwn(data, key) : isDeepStrictEqual(data[key], value));
    require(current.address === node.address && current.historical === false && current.document.present === true &&
      !data.assignee && data.commit === sha && data.repository === run.repository.id &&
      isDeepStrictEqual(data.delivery, delivery) && (!run.repairDelivery && retest === undefined || matches(markers(node, objects))) &&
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
