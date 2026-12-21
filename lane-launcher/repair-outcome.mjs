import {confirmStops, publishStops, laneStops, repairStop} from './ac-stop.mjs';
// Preserve the pending branch. Return the parent for a defect or an exhausted deadline.
import fs from 'node:fs';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';
import {recordGroupRelease} from './group-repair.mjs';
import {repairGate, gateSummary} from './repair-gate.mjs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {api, batchRequest, claimTasks, sameContract} from './joppa-common.mjs';
import {save} from './runtime.mjs';
import {nodeAssignee, nodeStage, saveNode} from './joppa-nodes.mjs';
import {heldBy} from './joppa-claims.mjs';
import {writerGone, checkoutPath} from './retained-checkout.mjs';
import {repairSettings, repairCandidate, repairParentReady, checkRepairAttempt, failedRepairChanges} from './repair-delivery.mjs';
import {failureRequest, failureOrigin, infrastructureSave, infrastructureStop, INFRA_HOLD_TAG} from './failure-exit.mjs';
import {overtimeTerminalFields} from './overtime-policy.mjs';
const need = (ok, message) => { if (!ok) throw new Error('DELIVERY_REPAIR: ' + message); };
const SCOPE_KEYS = ['restriction', 'evidence', 'required_change'];

// Only an expert SCOPE_MISMATCH with a complete scope proof shows a plan defect. Other findings keep the repair path.
export function expertScope(artifacts, origin, claim, source) {
  const file = artifacts && path.join(artifacts, 'exchange.json');
  if (origin.signal !== 'SCOPE_MISMATCH' || origin.node !== 'expert_review_synthesis' || !file || !fs.existsSync(file)) return null;
  if (!fs.lstatSync(file).isFile()) return null;
  let exchange;
  try { exchange = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error instanceof SyntaxError) return null; throw error; }
  if (!exchange || typeof exchange !== 'object') return null;
  const {tasks, candidate, delivery_repair: repair, reviews} = exchange;
  if (tasks?.length !== 1 || tasks[0]?.address !== claim.address || tasks[0].revision !== claim.revision ||
      !['branch', 'head', 'target'].every(key => source[key] && repair?.[key] === source[key]) ||
      !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(candidate?.tree)) return null;
  const proofs = Object.entries(reviews ?? {}).filter(([, review]) => review?.verdict === 'SCOPE_MISMATCH');
  if (!proofs.length || !proofs.every(([, review]) => review.tree === candidate.tree &&
      Array.isArray(review.findings) && review.findings.some(item => item?.severity === 'HIGH') &&
      review.scope && Object.keys(review.scope).length === SCOPE_KEYS.length &&
      SCOPE_KEYS.every(key => typeof review.scope[key] === 'string' && review.scope[key].trim()))) return null;
  return proofs.map(([seat, review]) => ({seat, ...review.scope}));
}

export async function finishRepairFailure(run, stateFile, result, objects, artifacts) {
  const policy = repairSettings(run.config), claims = claimTasks(run);
  need(policy && run.repairDelivery && objects.length === 1 && claims.length === 1, 'failure needs one repair claim');
  need(!result.publicationUncertain && !result.cleanupError && (!run.launchPgid || writerGone(run, checkoutPath(run))),
    'publication or stopped writers remain unconfirmed');
  // Failure releases the claim against the saved branch. It does not read or change the repair checkout.
  const read = (tool, args) => api(run.config, run.joppaWorker, tool, {workspace: run.workspace, ...args});
  const task = objects[0], source = run.repairDelivery;
  need(repairCandidate(run.config, task) && task.document.data.delivery.head === source.head &&
    task.document.data.delivery.branch === source.branch, 'the saved branch identity changed during repair');
  need(!Object.hasOwn(source.group ?? {}, 'reviewed'), 'archived review cannot release a claim');
  const origin = run.repairFailureRequest ? {} : failureOrigin(result, artifacts);
  const gate = run.repairFailureRequest ? run.repairGate : repairGate(run, result, artifacts, origin);
  if (gate) {
    run.repairGate = result.gateFailure = gate;
    result.error = gateSummary(gate);
  }
  // Only an explicit finding can consume a repair attempt.
  const terminal = run.overtimeRecord?.requeued === false;
  const findingSignal = ['AC_DEFECT', 'GATE_FAIL', 'GATE_REPAIR_LIMIT', 'REVIEW_LOOP', 'SCOPE_MISMATCH',
    'REQUIREMENT_GATE_FAIL', 'VERIFICATION_FAILED', 'NOTHING_DONE'].includes(origin.signal);
  const infrastructure = run.repairFailureRequest ? run.repairFailureInfrastructure === true :
    !terminal && (!findingSignal || ['OOM', 'MISSING_TOOL', 'INFRA', 'STARTUP'].includes(gate?.cause));
  const scope = run.repairFailureRequest || infrastructure || terminal || !policy.planStage ? null : expertScope(artifacts, origin, claims[0], source);
  const defect = !infrastructure && (origin.signal === 'AC_DEFECT' || Boolean(scope));
  const file = artifacts && path.join(artifacts, 'failure.txt');
  const finding = gate ? gateSummary(gate) : run.repairFailureRequest ? '' : (file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : origin.message || result.error || 'Repair did not finish').slice(0, 2500);
  if (!run.repairFailureRequest) {
    need(heldBy(run, task), 'only this run can release its repair claim');
    checkRepairAttempt(run.config, task);
    run.repairFailureInfrastructure = infrastructure;
    run.repairPlanReturn = Boolean(scope);
    const stage = defect || terminal ? policy.defectTaskStage : task.document.data.stage;
    need(infrastructure || defect || terminal || typeof stage === 'string' && stage.length &&
      [run.config.joppa.filter.data.stage].flat().includes(stage), 'repair needs the configured implementation stage');
    const commands = [infrastructure
      ? infrastructureSave(task, origin.signal, finding, run.config.infrastructureHoldTag)
      : saveNode(task, {...overtimeTerminalFields(run, task), assignee: undefined, ...(terminal ? {} : failedRepairChanges(run.config, task, source)),
        stage}, 'Release this repair claim and preserve the original pending branch.')];
    const update = commands[0].data;
    const stop = infrastructure
      ? infrastructureStop(task, origin.signal || 'LANE_STARTUP_FAILED', update.infra_failures, run.config.infrastructureHoldTag)
      : repairStop(task, policy, update[policy.attemptField]?.count);
    const parentStage = scope && !terminal ? policy.planStage : policy.returnStage;
    if (defect || terminal) {
      const parent = await read('joppa_objects', {address: task.document.parent, fields: [...CONTRACT_FIELDS, 'computed']});
      const schema = (await read('joppa_tree', {})).schema, field = schema.types?.[parent.kind]?.fields?.stage;
      need(schema.types[task.kind]?.fields?.stage?.values?.includes(policy.defectTaskStage) &&
        (schema.types[task.kind]?.fields?.stage?.from ?? 'own') === 'own' && parent.address === task.document.parent && parent.historical === false && parent.document?.present === true &&
        !nodeAssignee(parent) && repairParentReady(run.config, parent) && schema.types[parent.kind].role === 'ac' &&
        (field?.from ?? 'own') === 'own' && field?.values?.includes(parentStage) &&
        claims[0].parent?.address === parent.address && sameContract(parent, claims[0].parent, run.claim),
      'the acceptance parent changed or its configured return stage is not editable');
      const request = await failureRequest(run, [task], finding,
        {parent, changes: update, stop, ...(scope ? {parentStage} : {})});
      // Preserve the complete finding on both nodes, including long reviewer reports.
      if (scope) {
        const parts = JSON.stringify(scope).match(/.{1,1800}/gsu);
        need(request.operations.length + 2 * parts.length <= 100, 'the scope proof exceeds one atomic batch');
        for (const target of [task, parent]) for (const [index, part] of parts.entries()) {
          const id = ['repair-scope', target.kind, task.address.split(':')[1], task.current_revision, index + 1].join('-');
          const text = 'SCOPE_MISMATCH ' + task.address + ' (' + (index + 1) + '/' + parts.length + ') ' + part;
          request.operations.push({command: {op: 'note', target: target.address, id, text}});
        }
      }
      run.repairFailureRequest = request;
    }
    run.repairFailureRequest ||= batchRequest(run, await laneStops(run, commands, [stop]));
    if (gate) run.repairFailureRequest.operations.push({command: {
      op: 'note', target: task.address, id: 'repair-gate-' + task.current_revision, text: finding,
    }});
    save(stateFile, run);
  }
  const reply = await publishStops(run, 'repairFailureRequest', () => save(stateFile, run));
  const stopped = await confirmStops(run, run.repairFailureRequest);
  const fields = infrastructure && source.group ? [...CONTRACT_FIELDS, 'computed'] : ['revision', 'present', 'data', 'computed'];
  const confirmed = await read('joppa_objects', {address: task.address, fields});
  const savedChanges = run.repairFailureRequest.operations.find(({command}) =>
    command.op === 'save_object' && command.kind + ':' + command.id === task.address).command.data;
  need(confirmed?.address === task.address && confirmed.historical === false && confirmed.document?.present === true &&
    !nodeAssignee(confirmed) && confirmed.document.data.stage === (savedChanges.stage ?? task.document.data.stage) &&
    repairCandidate(run.config, confirmed) &&
    isDeepStrictEqual(confirmed.document.data[policy.attemptField], Object.hasOwn(savedChanges, policy.attemptField)
      ? savedChanges[policy.attemptField] : task.document.data[policy.attemptField]) &&
    confirmed.document.data.delivery.head === source.head && confirmed.document.data.delivery.branch === source.branch,
  'the release did not confirm the original red pending branch');
  if (infrastructure) need(nodeStage(confirmed) === savedChanges.stage && confirmed.document.data.infra_failures === savedChanges.infra_failures &&
    (!savedChanges.tags || isDeepStrictEqual(confirmed.document.data.tags, savedChanges.tags)),
  'the infrastructure counter and hold tag were not confirmed');
  const parentSave = run.repairFailureRequest.operations.map(row => row.command).find(command =>
    command.op === 'save_object' && command.kind + ':' + command.id !== task.address && command.data.stage);
  if (parentSave) {
    const parent = await read('joppa_objects', {address: parentSave.kind + ':' + parentSave.id,
      fields: ['revision', 'present', 'data.stage']});
    need(parent.document?.data?.stage === (run.repairPlanReturn ? policy.planStage : policy.returnStage) &&
      confirmed.document.data.stage === policy.defectTaskStage,
      'the acceptance and Task return were not confirmed');
  }
  if (infrastructure && source.group && !savedChanges.tags) recordGroupRelease(run, claims[0], confirmed, reply);
  run.releaseConfirmed = true;
  result.released = true; result.repairPending = true; result.held = false; result.blocked = false;
  if (infrastructure) {
    result.infrastructureFailure = true;
    result.infrastructureHeld = stopped.has(task.address) || confirmed.document.data.tags?.includes(run.config.infrastructureHoldTag ?? INFRA_HOLD_TAG) === true;
  }
  result.tasks = [{address: task.address, revision: confirmed.current_revision,
    status: result.infrastructureHeld ? 'infra_hold' : parentSave ? 'returned' : 'pending'}];
  save(stateFile, run);
}
