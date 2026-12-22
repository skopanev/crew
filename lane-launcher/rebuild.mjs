// Only a trusted workflow can submit these operations. There is no operator return command.
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {admissionAllowed, admissionSettings} from '../planning-joppa/configured-admission.mjs';
import {matchesData, selectedMatches} from '../planning-joppa/flow-selection.mjs';
import {normalizeSlots} from '../planning-joppa/slots.mjs';
import {hash, plain, verifyPins} from './group-repair.mjs';
import {repositoryGit} from './publication-guard.mjs';
import {excludedNodeTag, nodeAssignee, nodeStage, saveNode} from './joppa-nodes.mjs';
import {PARENT_DETAIL_FIELDS, requireCurrentParent} from './parent-state.mjs';
import {repairContract} from './repair-delivery.mjs';
import {archiveRoot, digest, need, oid, readRejection, text} from './rebuild-archive.mjs';
import {checkHandoff, handoffBatch} from './rebuild-handoff.mjs';
export {readRejection};

export const rebuilding = node => {
  const d = node.document.data.delivery;
  return d?.state === 'rebuild' || Object.hasOwn(d ?? {}, 'rebuild');
};

// Order, notifications and the engine directory do not affect admission.
function scope({engine, workflow, order, repeatNotify, ...settings}) {
  const bundled = typeof engine === 'string' && path.isAbsolute(engine) &&
    typeof workflow === 'string' && workflow.startsWith(engine + path.sep) && path.normalize(workflow) === workflow;
  return hash(JSON.stringify([1, settings, bundled ? 'bundled' : 'external',
    bundled ? workflow.slice(engine.length + 1) : workflow]));
}

function rules(config, evidence) {
  const policy = config.repairDelivery, {originalLanderHash: snapshot, lander} = policy.rebuild;
  need(digest(snapshot) && path.isAbsolute(lander), 'Expected configured rule sources');
  const bytes = plain(path.join(archiveRoot(policy), snapshot + '.json'));
  need(hash(bytes) === snapshot, 'Original rules changed');
  const profiles = [bytes, plain(lander)].map(source => {
    const settings = JSON.parse(source), scopeHash = scope(settings);
    delete settings.repeatNotify;
    const base = normalizeSlots(settings);
    const matches = (base.inputs ?? [{}]).map((slot, input) => ({...base, ...slot, input, inputs: undefined}))
      .filter(profile => matchesData(evidence.original.document.data, profile.selection));
    const [profile] = matches;
    need(matches.length === 1 && profile.workspace === config.workspace && profile.url === config.joppa.url,
      'Expected one admission profile in the current workspace');
    const file = admissionSettings(profile);
    need(file && !excludedNodeTag(evidence.original, profile.exclude_tags), 'Missing admission rule or excluded source');
    return {profile, scopeHash, moduleHash: hash(plain(file))};
  });
  const [original] = profiles, {plan, recorded} = evidence;
  need(original.scopeHash === plan.admission.scopeHash && original.moduleHash === recorded.moduleHash &&
    recorded.input === original.profile.input && recorded.file === original.profile.admission_module, 'Original admission scope does not match');
  return profiles;
}

const fingerprints = profiles => profiles.map(({scopeHash, moduleHash}) => ({scopeHash, moduleHash}));

// Check both profiles even if they reference the same executable module.
async function replay(config, evidence, read, candidate, live) {
  const profiles = rules(config, evidence);
  for (const {profile} of profiles) {
    const {original, recorded} = evidence, detail = {};
    const row = {...original, revision: original.current_revision, parent: original.document.parent,
      title: original.document.data.title || original.address};
    need(await selectedMatches({call: read}, profile, row), 'Delivery is outside the configured profile');
    need(!await admissionAllowed(row, profile, read, detail) && detail.reasonCode === recorded.code && !detail.threshold,
      'Admission no longer reproduces the original refusal');
    if (!candidate) continue;
    const control = structuredClone(live), data = control.document.data;
    control.revision = live.current_revision;
    control.parent = live.document.parent;
    control.title = data.title || live.address;
    data.stage = original.document.data.stage;
    delete data.assignee;
    data.delivery = {state: 'pending', head: candidate.commit, branch: candidate.branch, target: evidence.plan.target};
    data.commit = candidate.commit;
    delete data.tester;
    control.data = data;
    need(!excludedNodeTag(control, profile.exclude_tags) && await selectedMatches({call: read}, profile, control) &&
      await admissionAllowed(control, profile, read), 'Admission refused the new candidate');
  }
  const stamps = fingerprints(profiles);
  need(equal(stamps, fingerprints(rules(config, evidence))), 'Admission rules changed during replay');
  return stamps;
}

async function currentParent(config, node, read) {
  const address = node.document.parent;
  need(text(address) && node.historical === false && node.document.present === true, 'Expected a current Task with a parent');
  const parent = await read('joppa_objects', {address, fields: PARENT_DETAIL_FIELDS});
  const fresh = await read('joppa_objects', {address: node.address, fields: PARENT_DETAIL_FIELDS});
  need(fresh.address === node.address && fresh.historical === false && fresh.current_revision === node.current_revision &&
    equal(fresh.document, node.document), 'Task changed during verification');
  requireCurrentParent(fresh);
  requireCurrentParent(parent);
  need(parent.address === address && parent.historical === false && parent.document.present === true &&
    !nodeAssignee(parent) && nodeStage(parent) === config.repairDelivery.parentStage, 'Task or parent is held');
  return parent;
}

async function parentFor(config, node, read) {
  const parent = await currentParent(config, node, read);
  need(![node, parent].some(item => excludedNodeTag(item, config.joppa.excludeTags)), 'Task or parent is held');
  return parent;
}

async function addedTests(read, node, {added}) {
  if (!added.length) return [];
  need(added.length <= 97, 'Too many changes for a guarded rebuild');
  const {types} = (await read('joppa_tree', {})).schema;
  const tests = [];
  for (const address of added) {
    const test = await read('joppa_objects', {address, fields: PARENT_DETAIL_FIELDS});
    need(test.address === address && test.historical === false && test.document.present === true &&
      types[test.kind]?.role === 'test' && !nodeAssignee(test) && test.document.parent === node.document.parent,
    'Unknown, held or unrelated test');
    requireCurrentParent(test);
    tests.push(test);
  }
  return tests;
}
const versions = tests => tests.map(({address, current_revision: revision}) => ({address, revision}));

function marker(config, source, evidence, stamps, tests) {
  const {plan, review} = evidence, {data} = source.document;
  const proof = hash(JSON.stringify([config.workspace, source.address, source.current_revision, source.document.parent,
    data.delivery.admission_return.digest, plan.repairContract, data[config.repairDelivery.attemptField].count,
    review.manifest, review.rejection, stamps, versions(tests)]));
  return {state: 'rebuild', rebuild: proof, source_revision: source.current_revision,
    source_branch: plan.delivery.branch, source_head: plan.delivery.head, target: plan.target};
}

function checkClosure(decision, expected, review) {
  const {closed, tests} = decision;
  need(Array.isArray(tests) && tests.length === expected.length &&
    expected.every(test => tests.some(row => row.address === test.address &&
      row.revision === test.revision && text(row.evidence))), 'Missing review of an added test');
  need(Array.isArray(closed) && closed.length === review.findings.length &&
    review.findings.every(({seat, finding}) => closed.some(row => row.seat === seat &&
      row.id === finding.id && text(row.evidence))), 'Every rejection finding needs closure evidence');
}

// Only guard the current revisions and attach a note. Never open the held Task for selection.
export async function prepareRebuildHandoff(config, address, read, approval) {
  const input = structuredClone(approval);
  const source = await read('joppa_objects', {address, fields: PARENT_DETAIL_FIELDS});
  need(source.address === address && !nodeAssignee(source), 'Task changed or assigned');
  const evidence = readRejection(config, source);
  const parent = await currentParent(config, source, read), tests = await addedTests(read, source, evidence);
  checkClosure(input.review, versions(tests), evidence.review);
  await checkHandoff(config, source, parent, tests, evidence, input, read);
  // Selection and admission require an active parent. Only bind the rule versions here.
  const stamps = fingerprints(rules(config, evidence));
  return handoffBatch(config, source, parent, tests, input, stamps);
}

export async function rebuildOperations(config, address, read) {
  const node = await read('joppa_objects', {address, fields: PARENT_DETAIL_FIELDS});
  need(node.address === address && !nodeAssignee(node), 'Task changed or assigned');
  const evidence = readRejection(config, node), {plan, review, repo} = evidence;
  const parent = await parentFor(config, node, read), tests = await addedTests(read, node, evidence);
  const stamps = await replay(config, evidence, read);
  const target = await repositoryGit(config, repo, ['ls-remote', '--refs', 'origin', 'refs/heads/' + plan.target]);
  const base = target.split('\t')[0];
  need(oid(base), 'Missing current target');
  await verifyPins(config, repo, {...plan, base});
  const delivery = marker(config, node, evidence, stamps, tests), policy = config.repairDelivery;
  const patch = Object.fromEntries(Object.keys(policy.redData).map(key => [key, null]));
  const reason = 'Rebuild rejected delivery on a fresh branch. Retain the source branch and repair budget.';
  const id = 'rebuild-' + delivery.rebuild;
  const operations = [
    {command: saveNode(node, {...patch, delivery, tester: null, commit: null,
      tags: node.document.data.tags.filter(tag => tag !== policy.redTag)}, reason)},
    {command: saveNode(parent, {}, 'Guard the parent revision for the rebuild.')},
    ...tests.map(test => ({command: saveNode(test, {}, 'Guard the added test revision.')})),
    {command: {op: 'note', target: address, id, text: JSON.stringify({source_revision: node.current_revision,
      refusal: plan.admission.code, rejection: review.rejection, reservation: review.manifest, rules: stamps, base})}},
  ];
  return {request_id: hash(JSON.stringify([config.workspace, operations])), operations};
}

// Load the prior revision. Never trust a copied review or a Task-supplied path.
export async function rebuildContext(config, node, read) {
  const {address, document: {data}} = node, {delivery} = data, revision = delivery.source_revision;
  need(Number.isSafeInteger(revision) && revision > 0 && revision < node.current_revision, 'Invalid source revision');
  const saved = await read('joppa_objects', {address, revision, fields: PARENT_DETAIL_FIELDS});
  need(saved.address === address && saved.document.revision === revision && saved.document.parent === node.document.parent,
    'Wrong source revision');
  const source = {...saved, current_revision: revision}, policy = config.repairDelivery;
  const evidence = readRejection(config, source), {plan, review} = evidence;
  const stamps = fingerprints(rules(config, evidence));
  const tests = await addedTests(read, node, evidence);
  need(equal(delivery, marker(config, source, evidence, stamps, tests)) && !data.commit &&
    equal(data[policy.attemptField], saved.document.data[policy.attemptField]) &&
    data.priority === saved.document.data.priority && !data.tags?.includes(policy.redTag) &&
    Object.keys(policy.redData).every(key => !Object.hasOwn(data, key)) &&
    repairContract(node, policy, true) === repairContract(source, policy, true), 'Rebuild source, rules or contract changed');
  const ticket = {proof: delivery.rebuild, refusal: plan.admission.code, rejection: review.rejection,
    source: plan.delivery.head, findings: review.findings, tests: versions(tests)};
  return {ticket, source, evidence, stamps, tests};
}

export async function checkRebuildCandidate(config, node, candidate, exchange, read) {
  const {ticket, source, evidence, stamps, tests: added} = await rebuildContext(config, node, read);
  const {plan, review, prior, repo} = evidence, {commit, branch, tree, base} = candidate;
  const parent = await parentFor(config, node, read);
  need(candidate.repository === repo.id && [base, commit, tree].every(oid) && text(branch) &&
    ![plan.delivery.branch, plan.target].includes(branch) &&
    ![base, plan.delivery.head, review.candidate, review.repair].includes(commit) &&
    [plan.admission, ...prior].every(old => old.fix !== commit && old.tree !== tree),
  'Expected a fresh candidate and branch');
  await repositoryGit(config, repo, ['check-ref-format', 'refs/heads/' + branch]);
  need(exchange.candidate?.head === commit && exchange.candidate.tree === tree &&
    exchange.rebuild?.proof === ticket.proof && exchange.rebuild.base === base &&
    exchange.rebuild.branch === branch && review.seats.every(seat => Object.hasOwn(exchange.reviews, seat)) &&
    Object.values(exchange.reviews).every(row => row.verdict === 'CLEAR' && row.tree === tree &&
      Array.isArray(row.findings) && !row.findings.length), 'Missing independent review of the new tree');
  checkClosure(exchange.rebuild, ticket.tests, review);
  need(equal(await replay(config, evidence, read, candidate, node), stamps), 'Admission rules drifted');
  await verifyPins(config, repo, {...plan, base});
  return {source, ticket, guards: [parent, ...added]};
}

export async function checkRebuildClaim(run, node, count, read) {
  if (!rebuilding(node)) return;
  need(count === 1 && !node.document.data.tester, 'Rebuild one Task without a previous Tester job');
  return (await rebuildContext(run.config, node, read)).ticket;
}
