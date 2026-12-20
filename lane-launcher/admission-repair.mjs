// Recheck the configured decision on the original delivery. A general pause cannot identify a branch.
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {contractDigest} from './joppa-common.mjs';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';
import {previousReviewNode, checkReviewRejection} from './admission-review.mjs';
import {checkSizeRejection} from './admission-size.mjs';
import {admissionAllowed, admissionSettings} from '../planning-joppa/configured-admission.mjs';
import {normalizeSlots} from '../planning-joppa/slots.mjs';
import {selectedMatches} from '../planning-joppa/flow-selection.mjs';
import {excludedNodeTag} from './joppa-nodes.mjs';
import {groupEvidence, groupFolder, hash, need, plain} from './group-repair.mjs';

// Pin every setting except queue order, notifications and the runtime location.
// A bundled workflow must keep its path inside the runtime.
export function admissionScope(lander) {
  const {engine, workflow, order, repeatNotify, ...settings} = lander;
  const local = typeof engine === 'string' && path.isAbsolute(engine) &&
    typeof workflow === 'string' && workflow.startsWith(engine + path.sep) &&
    path.normalize(workflow) === workflow;
  return hash(JSON.stringify([1, settings, local ? 'bundled' : 'external',
    local ? workflow.slice(engine.length + 1) : workflow]));
}

function checkScope(config, plan, currentHash, scope, snapshot) {
  const {admission, landerHash} = plan;
  if (admission.scopeHash !== undefined) {
    need(admission.scopeHash === scope, 'The admission settings changed');
  } else if (landerHash !== currentHash) {
    // Older plans contain only the full digest. Require the exact original bytes.
    need(/^[a-f0-9]{64}$/.test(landerHash), 'Invalid original Lander digest');
    const root = path.dirname(groupFolder(config, plan.proof.receiptHash, true));
    const bytes = snapshot ?? plain(path.join(root, landerHash + '.json'));
    need(hash(bytes) === landerHash && admissionScope(JSON.parse(bytes)) === scope,
      'The original Lander file or admission settings changed');
  }
}

export async function refusal(lander, node, read, code, replacement, expected) {
  const config = normalizeSlots(lander);
  const profiles = [];
  for (const [input, entry] of (config.inputs ?? [{}]).entries()) {
    const profile = {...config, ...entry, inputs: undefined, input};
    if (!excludedNodeTag(node, profile.exclude_tags) && await selectedMatches({call: read}, profile, node)) profiles.push(profile);
  }
  need(profiles.length === 1, 'Expected exactly one matching admission profile');
  const profile = profiles[0], file = admissionSettings(profile);
  need(file && /^[A-Z][A-Z0-9_]{0,79}$/.test(code), 'Supply a configured admission module and a specific reason');
  const moduleHash = hash(plain(file));
  if (expected) need(expected.file === file && expected.moduleHash === moduleHash && expected.input === profile.input,
    'The admission module or input changed');
  const row = {...node, revision: node.current_revision, parent: node.document.parent,
    title: node.document.data.title || node.address};
  const detail = {};
  need(!await admissionAllowed(row, profile, read, detail) && detail.reasonCode === code && !detail.threshold,
    'The original delivery has no matching admission refusal');
  const control = structuredClone(row);
  control.document.data.delivery.head = replacement;
  need(await admissionAllowed(control, profile, read), 'Admission also refuses the replacement head');
  need(hash(plain(file)) === moduleHash, 'Admission module changed during selection');
  return {file, moduleHash, input: profile.input, code, allowed: false, task: node.address, revision: row.revision,
    head: node.document.data.delivery.head, replacement};
}

function loadDecision(config, node, group) {
  const folder = groupFolder(config, group.receipt, true);
  const bytes = plain(path.join(folder, 'plan.json'));
  need(hash(bytes) === group.digest, 'The return plan changed');
  const plan = JSON.parse(bytes), source = plain(path.join(folder, 'receipt.json'));
  const decision = plain(path.join(folder, 'decision.json'));
  need(hash(source) === group.receipt && hash(decision) === plan.proof.logHash, 'Admission proof changed');
  const receipt = JSON.parse(source), recorded = JSON.parse(decision), {admission} = plan;
  const {original, previousNode, previousDecision} = receipt;
  const {fix, tree, bundleHash} = admission;
  const consistent = equal(receipt.decision, recorded) && receipt.base === plan.base &&
    equal(receipt.candidate, {fix, tree, bundleHash}) && recorded.replacement === fix &&
    recorded.head === plan.delivery.head && recorded.code === admission.code && recorded.moduleHash === admission.moduleHash &&
    recorded.task === plan.task && recorded.revision === original.current_revision;
  const data = node.document.data;
  need(Object.hasOwn(admission, 'reviewRejection') === Object.hasOwn(receipt, 'reviewProof') &&
    (!Object.hasOwn(admission, 'reviewRejection') || admission.previous && !admission.transition &&
      !admission.sizeRejection && !group.reviewed && /^[a-f0-9]{64}$/.test(admission.reviewRejection) &&
      receipt.reviewProof?.field === config.repairDelivery.attemptField), 'Invalid review replacement marker');
  need(original.address === node.address && equal(original.document.data.delivery, plan.delivery) &&
    data.priority === original.document.data.priority &&
    equal(data[config.repairDelivery.attemptField], admission.reviewRejection ? receipt.reviewProof.attempt : original.document.data[config.repairDelivery.attemptField]) &&
    config.repairDelivery.maxAttempts === admission.limit, 'The admission scope or budget changed');
  need(Object.hasOwn(admission, 'sizeRejection') === Object.hasOwn(receipt, 'sizeProof') &&
    (!Object.hasOwn(admission, 'sizeRejection') || admission.previous && !admission.transition &&
      /^[a-f0-9]{64}$/.test(admission.sizeRejection)), 'Invalid size replacement marker');
  return {original, previousNode, previousDecision, plan, recorded, consistent, sizeProof: receipt.sizeProof, reviewProof: receipt.reviewProof};
}

// Each refresh retains the exact open revision, including any confirmed infrastructure releases.
function checkHistory(config, current, currentHash, scope, snapshot) {
  const firstHash = current.plan.landerHash, controls = [];
  checkScope(config, current.plan, currentHash, scope, snapshot);
  while (current.plan.admission.previous) {
    const {plan, original, previousNode, previousDecision, consistent, sizeProof, reviewProof} = current;
    const {previous, transition} = plan.admission;
    need(previousNode.current_revision === plan.revision && previousNode.address === plan.task &&
      equal(previousNode.document.data.delivery.admission_return, previous), 'Invalid previous admission reference');
    const source = reviewProof ? previousReviewNode(config, previousNode) : previousNode;
    const {group} = groupEvidence(config, source, plan.repairContract);
    current = loadDecision(config, source, group);
    const prior = current.plan;
    if (plan.admission.reviewRejection) {
      need(consistent && current.consistent, 'Both review receipts must match their decisions');
      checkReviewRejection(config, plan, prior, previousNode, reviewProof);
      controls.push({original: current.original, code: prior.admission.code, fix: prior.admission.fix, expected: current.recorded});
    }
    if (plan.admission.sizeRejection) {
      need(consistent && current.consistent, 'Both correction receipts must match their decisions');
      checkSizeRejection(plan, prior, previousNode, sizeProof);
      controls.push({original: current.original, code: prior.admission.code, fix: prior.admission.fix, expected: current.recorded});
    }
    // A transition links only an original plan. Its own settings are not reproduced. Its module decision is.
    if (transition) need(consistent && current.consistent && equal(Object.keys(transition).sort(), ['moduleHash', 'settings']) && transition.settings === 'unreproduced' &&
      prior.admission.moduleHash === transition.moduleHash && !prior.admission.previous && prior.admission.scopeHash === undefined &&
      !current.previousNode && plan.admission.scopeHash !== undefined && previousDecision?.moduleHash === plan.admission.moduleHash &&
      equal({...previousDecision, moduleHash: transition.moduleHash}, current.recorded), 'Invalid admission transition');
    if (transition) controls.push({original: current.original, code: prior.admission.code, fix: prior.admission.fix, expected: previousDecision});
    else checkScope(config, prior, currentHash, scope, prior.landerHash === firstHash ? snapshot : undefined);
    need(prior.revision < plan.revision && (plan.admission.sizeRejection || prior.base !== plan.base) && prior.admission.config === plan.admission.config &&
      (plan.admission.previousLanderHash === undefined ? prior.landerHash === plan.landerHash :
        plan.admission.previousLanderHash === prior.landerHash) &&
      prior.admission.code === plan.admission.code && (transition || prior.admission.moduleHash === plan.admission.moduleHash) &&
      equal(prior.pins, plan.pins) && equal(current.original, original), 'The previous admission scope changed');
  }
  need(current.original.current_revision === current.plan.revision, 'Invalid original admission revision');
  return controls;
}

// The current module must repeat the original decision with its original correction.
// Check the path, settings, module file and input before the module runs.
export async function originalDecision(config, node, group, read, file, settings) {
  const {original, previousNode, plan, recorded, consistent} = loadDecision(config, node, group), {admission} = plan;
  need(consistent, 'The original receipt, admission decision and correction do not agree');
  need(!admission.previous && admission.scopeHash === undefined && !previousNode && original.current_revision === plan.revision &&
    recorded.moduleHash === admission.moduleHash && admission.config === path.resolve(file) &&
    hash(plain(admission.config)) === settings.landerHash, 'Only an original plan without a scope digest can change its module');
  const expected = {...recorded, moduleHash: hash(plain(recorded.file))};
  const previous = await refusal(settings.lander, original, read, admission.code, admission.fix, expected);
  need(equal(previous, expected) && hash(plain(admission.config)) === settings.landerHash,
    'The current module does not repeat the original decision');
  return {original, plan, previous};
}

export async function confirmAdmission(config, node, group, read, snapshot) {
  const current = loadDecision(config, node, group);
  const {original, plan, recorded} = current, {admission} = plan;
  const settings = plain(admission.config), landerHash = hash(settings), lander = JSON.parse(settings);
  need(recorded.moduleHash === admission.moduleHash && hash(plain(recorded.file)) === recorded.moduleHash, 'The admission module changed');
  if (admission.reviewRejection) {
    const parent = await read('joppa_objects', {address: node.document.parent, fields: CONTRACT_FIELDS});
    need(parent.address === plan.guards[1][0] && parent.current_revision === plan.guards[1][1] &&
      parent.document.present && contractDigest(parent) === current.reviewProof.parent.digest &&
      equal(parent.document.data, current.reviewProof.parentData), 'The approved parent changed');
  }
  if (snapshot) need(hash(snapshot) === plan.landerHash, 'The original Lander file changed');
  const controls = checkHistory(config, current, landerHash, admissionScope(lander), snapshot);
  const replay = await refusal(lander, original, read, admission.code, admission.fix, recorded);
  need(equal(replay, recorded), 'Admission no longer confirms the original decision');
  // Each transition repeats its original control with the module that approved it.
  for (const item of controls) need(equal(await refusal(lander, item.original, read, item.code, item.fix, item.expected), item.expected),
    'The original admission control no longer passes');
  need(hash(plain(admission.config)) === landerHash, 'The admission configuration changed during replay');
  return {original, plan, landerHash, consistent: current.consistent};
}
