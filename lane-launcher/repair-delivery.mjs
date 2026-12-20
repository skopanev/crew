import {testerRepairReturn} from './tester-repair-return.mjs';
// A configured red pending branch keeps its Task and its reviewed scope during integration repair.
import {PARENT_DETAIL_FIELDS} from './parent-state.mjs';
import {groupEvidence, verifyPins, importRoute} from './group-repair.mjs';
import {deferConflictingRepair} from './repair-conflict.mjs';
import {readLanderInput} from '../planning-joppa/lander-input.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {contractDigest} from './joppa-common.mjs';
import {nodeStage, nodeAssignee} from './joppa-nodes.mjs';
import {taskRepositoryChoice} from './task-contract.mjs';
const need = (ok, message) => { if (!ok) throw Object.assign(new Error('DELIVERY_REPAIR: ' + message), {code: 'CANDIDATE_INVALID'}); };
const text = value => typeof value === 'string' && value.trim() === value && value.length > 0;
const data = node => node.document?.data ?? node.data ?? node;
const value = (node, key) => node.document?.data?.[key] ?? node.data?.[key] ?? node['data.' + key];
export const repairContract = (node, policy, omitTester = false) => {
  const authored = {...node.document.data};
  for (const key of ['delivery', 'priority', policy.attemptField, ...Object.keys(policy.redData)]) delete authored[key];
  if (omitTester) delete authored.tester;
  return contractDigest({...node, document: {...node.document, data: authored}});
};
// A later stopped job can reuse the same failed delivery. Claims still hash the complete Tester record.
const stoppedTester = tester => tester?.state === 'stuck' && tester.lease === null &&
  text(tester.key) && /^[a-f0-9]{64}$/.test(tester.key) && text(tester.stopped_token);

// A terminal result can keep an expired lease as part of its original receipt.
export const terminalTester = tester => ['passed', 'failed'].includes(tester?.state) &&
  (tester.lease == null || typeof tester.lease.expires_at === 'string' &&
    Date.parse(tester.lease.expires_at) <= Date.now() && /^[a-f0-9]{64}$/.test(tester.result_sha256));

function sameRepairContract(original, node, policy, expected, {input, state, name, config, actualArtifacts, liveParent}) {
  if (repairContract(original, policy) === expected) return true;
  const saved = original.document.data, {tester, delivery} = node.document.data;
  if (input.source !== 'tester' || state.source !== 'tester' || delivery.source !== 'tester' ||
      delivery.state !== 'repair' || delivery.run !== name || saved.commit !== delivery.head ||
      !isDeepStrictEqual(saved.delivery, delivery)) return false;
  if (saved.tester?.state === 'failed' && terminalTester(saved.tester) && stoppedTester(tester)) {
    return original.kind === node.kind && original.document.present && node.document.present && node.historical === false &&
      repairContract(original, policy, true) === repairContract(node, policy, true) &&
      testerRepairReturn(config, node, original, actualArtifacts, state.failed[node.address], state.repository, liveParent);
  }
  if (!stoppedTester(saved.tester) || !stoppedTester(tester) || name !== 'tester-' + saved.tester.stopped_token ||
      saved.tester.key === tester.key || saved.tester.stopped_token === tester.stopped_token) return false;
  if (original.kind !== node.kind || original.document.present !== true || node.document.present !== true ||
      node.historical !== false || !Number.isSafeInteger(original.current_revision) || original.current_revision < 1 ||
      !Number.isSafeInteger(node.current_revision) || node.current_revision <= original.current_revision) return false;
  return repairContract(original, policy, true) === repairContract(node, policy, true);
}

export function repairSettings(config) {
  const policy = config.repairDelivery;
  if (policy === undefined) return null;
  need(policy && typeof policy === 'object' && !Array.isArray(policy) &&
    ['redTag', 'runsFolder', 'parentStage', 'returnStage', 'defectTaskStage', 'attemptField', 'exhaustedTag'].every(key => text(policy[key])) &&
    (policy.planStage === undefined || text(policy.planStage) && ![policy.returnStage, policy.parentStage].includes(policy.planStage)) &&
    Number.isSafeInteger(policy.maxAttempts) && policy.maxAttempts > 0 &&
    path.isAbsolute(policy.runsFolder) && (policy.historyFolder === undefined || text(policy.historyFolder) && path.isAbsolute(policy.historyFolder)) && policy.redData && typeof policy.redData === 'object' && !Array.isArray(policy.redData) &&
    (policy.evidenceFolders === undefined || Array.isArray(policy.evidenceFolders) && policy.evidenceFolders.length > 0 &&
      policy.evidenceFolders.every(folder => text(folder) && path.isAbsolute(folder))),
  'configure repair stages, markers, evidence folder and attempt limit');
  need(!Object.keys(policy.redData).some(key => ['stage', 'assignee', 'commit', 'delivery', 'repository', 'tags'].includes(key)),
    'redData cannot change lifecycle fields');
  need(config.delivery === 'branch', 'repair needs branch delivery');
  need(!['stage', 'assignee', 'commit', 'delivery', 'repository', 'tags', ...Object.keys(policy.redData)].includes(policy.attemptField) &&
    config.joppa.excludeTags?.includes(policy.exhaustedTag), 'the attempt field must be separate and exhaustedTag must be excluded');
  return policy;
}

export function repairCandidate(config, node) {
  const policy = repairSettings(config), tags = value(node, 'tags'), delivery = value(node, 'delivery');
  return Boolean(policy && Array.isArray(tags) && tags.includes(policy.redTag) &&
    text(delivery?.branch) && Object.entries(policy.redData).every(([key, expected]) => value(node, key) === expected));
}

export function repairParentReady(config, node) {
  const policy = repairSettings(config);
  return !policy || nodeStage(node) === policy.parentStage;
}

export function repairEvidence(config, node, liveParent) {
  const policy = repairSettings(config);
  need(repairCandidate(config, node), 'the Task no longer has its configured red pending marker');
  const delivery = data(node).delivery, repo = taskRepositoryChoice(config, data(node), {required: true});
  const tester = data(node).tester;
  if (tester != null) need(stoppedTester(tester) || terminalTester(tester),
    'the Tester job is active or has no confirmed terminal state');
  if (delivery.group_return?.reviewed !== true) checkRepairAttempt(config, node);
  need(repo && delivery.target === repo.targetBranch && delivery.head === data(node).commit &&
    /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(delivery.head), 'the saved branch head, commit and target must match');
  const source = fs.realpathSync(config.sourceRoot), matches = [];
  const expected = repairContract(node, policy);
  if (Object.hasOwn(delivery, 'group_return') || Object.hasOwn(delivery, 'admission_return')) return groupEvidence(config, node, expected);
  let contractChanged = false;
  // Medulla removes old run folders. The Lander keeps the evidence of a red pending Task in the evidence folders.
  const history = path.join(policy.historyFolder || policy.runsFolder + '-history', 'evidence');
  for (const [index, folder] of [policy.runsFolder, ...(policy.evidenceFolders ?? []), history].entries()) {
    if (index && !fs.existsSync(folder)) continue;
    const root = fs.realpathSync(folder);
    need(root.startsWith(source + path.sep), 'the evidence root must be inside the configured read-only source root');
    // The Lander removes the entry of a landed Task while it writes. A folder that goes on the way is skipped.
    const evidenceOf = name => {
      const artifacts = path.join(root, name, 'artifacts'), stateFile = path.join(artifacts, 'lander.json');
      if (!fs.existsSync(stateFile)) return null;
      const actualArtifacts = fs.realpathSync(artifacts);
      need(actualArtifacts.startsWith(root + path.sep), 'the evidence folder escapes its configured root');
      if (!fs.lstatSync(stateFile).isFile()) return null;
      let input, state;
      try { input = readLanderInput(artifacts)?.assignment; state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
      catch { return null; }
      const original = (input?.items || [input?.selected]).find(item => item?.address === node.address);
      if (!original || original.document?.data?.delivery?.branch !== delivery.branch ||
          original.document.data.delivery.head !== delivery.head || state.repository !== repo.id || state.target !== delivery.target ||
          !state.failed?.[node.address] || !state.pins?.some(pin => pin.address === node.address && pin.head === delivery.head && pin.branch === delivery.branch)) return null;
      if (!sameRepairContract(original, node, policy, expected, {input, state, name, config, actualArtifacts, liveParent})) {
        contractChanged = true;
        return null;
      }
      const relative = path.relative(source, artifacts).split(path.sep).join('/');
      return {branch: delivery.branch, head: delivery.head, target: delivery.target,
        reason: state.failed[node.address], run: name,
        evidence: config.laneRuntime === 'host' ? actualArtifacts : '/workspace/' + path.basename(source) + '/' + relative,
        at: fs.statSync(stateFile).mtimeMs};
    };
    for (const entry of fs.readdirSync(root, {withFileTypes: true})) {
      // A folder of the Lander in the making starts with a dot.
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
      let match;
      try { match = evidenceOf(entry.name); }
      catch (error) { if (error.code !== 'ENOENT') throw error; continue; }
      if (match) matches.push(match);
    }
  }
  need(matches.length > 0, contractChanged ? 'the original Task contract changed after its branch failed' :
    'no saved Lander failure matches this exact Task and branch head');
  matches.sort((a, b) => b.at - a.at);
  const {at, ...selected} = matches[0];
  return selected;
}

export function attachDeliveryRepair(run, object) {
  if (!repairCandidate(run.config, object)) return;
  const repair = repairEvidence(run.config, object);
  run.repairDelivery = repair;
  run.deliveryBranch = repair.branch;
  run.claim.ticket = {...run.claim.ticket, integrationRepair: repair};
}

export async function validateRepairTask(config, object, read, expected, imported, workflow) {
  if (imported !== undefined) need(!imported?.run?.releaseConfirmed && !['declined', 'confirmed'].includes(imported?.run?.deferredOutcome?.state),
    'a released claim cannot authorize an import');
  return validate(config, object, read, expected, imported, workflow);
}

// A declined offer can only prove the historical import. The caller must still check the live revision at admission.
export async function validateDeclinedReplacement(config, node, read, {run, artifacts, checkout}) {
  const {declinedProof} = await import('./declined-replacement.mjs');
  const {claimed, proof} = await declinedProof(config, node, read, run, artifacts, checkout);
  await validate(config, claimed, read, run.repairDelivery, {phase: 'imported', run, artifacts});
  return proof;
}

async function validate(config, object, read, expected, imported, workflow) {
  const route = importRoute(expected?.group);
  if (imported !== undefined) need(imported?.phase === 'imported' && route,
    'an imported replacement requires the original repair');
  if (expected) need(repairCandidate(config, object) && object.document.data.delivery.branch === expected.branch &&
    object.document.data.delivery.head === expected.head, 'the frozen repair marker or branch changed');
  if (!repairCandidate(config, object)) return;
  const held = stoppedTester(data(object).tester) && data(object).tester.cause === 'GATE_INFRA exit 1' && !data(object).delivery.group_return;
  const liveParent = held && await read('joppa_objects', {address: object.document.parent, fields: PARENT_DETAIL_FIELDS});
  const repair = repairEvidence(config, object, liveParent);
  if (imported) need(isDeepStrictEqual(expected, repair), 'the imported repair differs from the original claim');
  if (expected?.group || repair.group) {
    if (expected) need(expected.group?.digest === repair.group?.digest, 'the group return changed during the claim');
    if (repair.group.sizeParent && expected) need(isDeepStrictEqual(expected.group, repair.group),
      'the frozen size return changed during the claim');
    if (repair.group.reviewed) need(!expected || isDeepStrictEqual(expected, repair), 'The reviewed claim changed');
    if (repair.group.last) {
      const {confirmLast} = await import('./last-member.mjs');
      await confirmLast(config, object, repair.group, read);
      if (repair.group.last.rejection) {
        const {requireReplacement} = await import('./review-return.mjs');
        requireReplacement(config, object, repair.group, imported);
      }
    }
    if (repair.group.admission) {
      const {confirmAdmission} = await import('./admission-repair.mjs');
      await confirmAdmission(config, object, repair.group, read);
      if (repair.group.admission.sizeRejection || repair.group.admission.reviewRejection) {
        const {requireAdmissionImport} = await import('./review-return.mjs');
        requireAdmissionImport(config, object, repair.group, imported);
      }
    }
    await verifyPins(config, taskRepositoryChoice(config, data(object), {required: true}), repair.group);
  }
  // Dispatch preflight and the worker both check before the claim. Never interrupt a held repair.
  if (!expected && !repair.group?.reviewed && repair.reason === 'MERGE_CONFLICT')
    await deferConflictingRepair(config, taskRepositoryChoice(config, data(object), {required: true}), repair);
  const parent = held ? liveParent : await read('joppa_objects', {address: object.document.parent,
    fields: repair.group?.reviewed ? PARENT_DETAIL_FIELDS : ['revision', 'present', 'computed', 'data.assignee', 'data.stage']});
  if (repair.group?.reviewed) need(parent?.current_revision === repair.group.reviewParent[1] + (repair.group.reviewed.history ? 0 : 1) &&
    parent.address === repair.group.reviewParent[0] && contractDigest(parent) === repair.group.parentDigest &&
    isDeepStrictEqual(parent.document.data.tags ?? [], repair.group.reviewed.history?.parentTags ?? repair.group.reviewed.tester?.parentTags ?? []), 'Expected only the approved parent release');
  if (repair.group?.sizeParent) need(isDeepStrictEqual(repair.group.sizeParent, [parent?.address, parent?.current_revision]),
    'the parent revision of the refreshed size return changed');
  need(parent?.address === object.document.parent && parent.historical === false &&
    parent.document?.present === true && !nodeAssignee(parent) && repairParentReady(config, parent),
  'the acceptance parent is not in its configured implementation stage or is held');
  if (repair.group?.reviewed) {
    const {requireReviewedImport} = await import('./review-return.mjs');
    await requireReviewedImport(config, object, repair.group, imported, parent, workflow, read);
  }
}

export function clearRepairMarkers(config, node, repair) {
  const policy = repairSettings(config);
  if (!policy) return {};
  const changes = failedRepairChanges(config, node, repair);
  if (Array.isArray(data(node).tags)) changes.tags = data(node).tags.filter(tag => tag !== policy.redTag);
  for (const [key, expected] of Object.entries(policy.redData)) if (data(node)[key] === expected) changes[key] = null;
  return changes;
}

export function repairAttempts(config, node) {
  const policy = repairSettings(config), previous = data(node)[policy.attemptField];
  if (previous == null) return 0;
  need(previous && typeof previous === 'object' && !Array.isArray(previous) && Number.isSafeInteger(previous.count) && previous.count >= 0 &&
    (previous.branch === undefined && previous.head === undefined || text(previous.branch) && text(previous.head)),
  'the saved repair attempt count is invalid');
  return previous.count;
}

export function checkRepairAttempt(config, node) {
  const policy = config.repairDelivery, saved = data(node)[policy.attemptField];
  need(repairAttempts(config, node) < policy.maxAttempts, 'the repair attempt limit is reached for this Task');
  need(saved?.branch === undefined || saved.branch === data(node).delivery?.branch,
    'the repair attempt belongs to a different branch');
}

export function failedRepairChanges(config, node, repair) {
  if (repair?.group?.reviewed) {
    const field = config.repairDelivery.attemptField, attempt = data(node)[field];
    need(attempt?.count === config.repairDelivery.maxAttempts && isDeepStrictEqual(attempt, repair.group.attempt) &&
      data(node).delivery?.group_return?.digest === repair.group.digest, 'The approved repair budget changed');
    return {[field]: attempt};
  }
  const policy = repairSettings(config), delivery = data(node).delivery, count = repairAttempts(config, node) + 1;
  return {[policy.attemptField]: {branch: delivery.branch, head: delivery.head, count}};
}
