// Recheck the configured decision on the original delivery. A general pause cannot identify a branch.
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {admissionAllowed, admissionSettings} from '../planning-joppa/configured-admission.mjs';
import {normalizeSlots} from '../planning-joppa/slots.mjs';
import {selectedMatches} from '../planning-joppa/flow-selection.mjs';
import {excludedNodeTag} from './joppa-nodes.mjs';
import {groupEvidence, groupFolder, hash, need, plain} from './group-repair.mjs';

export async function refusal(lander, node, read, code, replacement) {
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
  const {original, previousNode} = JSON.parse(source), {admission} = plan;
  const data = node.document.data;
  need(original.address === node.address && equal(original.document.data.delivery, plan.delivery) &&
    data.priority === original.document.data.priority &&
    equal(data[config.repairDelivery.attemptField], original.document.data[config.repairDelivery.attemptField]) &&
    config.repairDelivery.maxAttempts === admission.limit, 'The admission scope or budget changed');
  return {original, previousNode, plan, recorded: JSON.parse(decision)};
}

// Each refresh retains the exact open revision, including any confirmed infrastructure releases.
function checkHistory(config, current) {
  while (current.plan.admission.previous) {
    const {plan, original, previousNode} = current;
    const {previous} = plan.admission;
    need(previousNode.current_revision === plan.revision && previousNode.address === plan.task &&
      equal(previousNode.document.data.delivery.admission_return, previous), 'Invalid previous admission reference');
    const {group} = groupEvidence(config, previousNode, plan.repairContract);
    current = loadDecision(config, previousNode, group);
    const prior = current.plan;
    need(prior.revision < plan.revision && prior.landerHash === plan.landerHash && prior.base !== plan.base &&
      prior.admission.code === plan.admission.code && prior.admission.moduleHash === plan.admission.moduleHash &&
      equal(prior.pins, plan.pins) && equal(current.original, original), 'The previous admission scope changed');
  }
  need(current.original.current_revision === current.plan.revision, 'Invalid original admission revision');
}

export async function confirmAdmission(config, node, group, read) {
  const current = loadDecision(config, node, group);
  checkHistory(config, current);
  const {original, plan, recorded} = current, {admission} = plan;
  const settings = plain(admission.config);
  need(hash(settings) === plan.landerHash, 'The admission configuration changed');
  need(recorded.moduleHash === admission.moduleHash && hash(plain(recorded.file)) === recorded.moduleHash, 'The admission module changed');
  const replay = await refusal(JSON.parse(settings), original, read, admission.code, admission.fix);
  need(equal(replay, recorded), 'Admission no longer confirms the original decision');
  return {original, plan};
}
