// A complete preview, an independent review and a separate operator decision bind one delivery.
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual as equal} from 'node:util';
import {api} from './joppa-common.mjs';
import {taskRepositoryChoice} from './task-contract.mjs';
import {PARENT_DETAIL_FIELDS, requireCurrentParent} from './parent-state.mjs';
import {nodeAssignee} from './joppa-nodes.mjs';
import {groupFolder, hash, need, plain, verifyPins} from './group-repair.mjs';
import {applyReturn, returnChanges, returnSettings} from './group-return.mjs';
import {inspectReviewed} from './reviewed-conflict.mjs';
import {checkClearance, reviewComment} from './review-clearance.mjs';
import {files as manualFiles, manifest} from './review-return.mjs';
import {repairContract} from './repair-delivery.mjs';
import {previousPlan} from './return-replacement.mjs';
import {bytes} from './host-pressure.mjs';

const engine = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const text = value => typeof value === 'string' && value.trim() && value.trim() === value;
const fields = ['kind', 'preview_file', 'subjectHash', 'review_node', 'review_id', 'clearance_sha256'];

function decisionInput(raw) {
  const d = JSON.parse(raw);
  const patch = Object.hasOwn(d, 'test_review_sha256'), signed = Object.hasOwn(d, 'operator_id');
  const keys = fields.concat(patch ? ['test_review_sha256'] : [], signed ? ['operator_id', 'operator_sha256'] : []);
  need(equal(Object.keys(d).sort(), keys.sort()) && d.kind === 'whole_task_decision' &&
    text(d.preview_file) && /^[\w-]+\.json$/.test(d.preview_file) && digest(d.subjectHash) &&
    /^bug:[\w-]+$/.test(d.review_node) && text(d.review_id) && digest(d.clearance_sha256) &&
    (!patch || digest(d.test_review_sha256)) &&
    (!signed || text(d.operator_id) && d.operator_id !== d.review_id && digest(d.operator_sha256)),
  'Expected the exact whole Task decision fields');
  return d;
}

function checkSettings(file, {config, lander, configHash, landerHash}) {
  const roles = config.wholeTaskDecision;
  need(roles?.landerFile === file && file.startsWith(config.sourceRoot + path.sep) &&
    config.engine === engine && lander.engine === engine &&
    hash(plain(file)) === landerHash && hash(plain(lander.repair_budget)) === configHash,
  'Use the final pinned engine and unchanged Lander and dispatcher settings');
}

async function approvals({config, worker}, d, report, pins) {
  const {reviewer, operator} = config.wholeTaskDecision;
  const {subjectHash, subject} = report;
  need(report.status === 'REVIEW_REQUIRED' && report.applicable === false && subjectHash === d.subjectHash &&
    [reviewer, operator].every(role => text(role?.actor) && text(role?.alias)) && reviewer.alias !== operator.alias &&
    (!subject.merges.testPatch || pins.review_node === d.review_node && ![d.review_id, d.operator_id].includes(pins.review_id) &&
      operator.alias !== subject.merges.testPatch.reviewer), 'Use independent roles and the current full preview');
  const row = await reviewComment(config, worker, d);
  need(row.actor === reviewer.actor && row.alias === reviewer.alias, 'Different whole Task reviewer');
  checkClearance(row, subjectHash, Buffer.from(JSON.stringify(report, null, 2) + '\n'));
  if (!d.operator_id) return false;
  const decision = await reviewComment(config, worker, {review_node: d.review_node,
    review_id: d.operator_id, clearance_sha256: d.operator_sha256});
  need(decision.actor === operator.actor && decision.alias === operator.alias && Date.parse(decision.at) > Date.parse(row.at) &&
    equal(JSON.parse(decision.text), {decision: 'APPROVE_RETURN', operator: operator.alias,
      subjectHash, clearance_sha256: d.clearance_sha256}), 'Missing separate operator approval of this review');
  return true;
}

function wholePlan(settings, info, receipt, log) {
  const {config, configHash, landerHash, policy} = settings;
  const {node, preview: {subjectHash, subject}} = info;
  const {run, task, revision, target, targetHead: base, head, branch, ac, acRevision, attempt, instruction, merges} = subject;
  const data = node.document.data, previousKey = data.tester.key;
  const body = data.body.replace(instruction.before, () => instruction.after);
  need(hash(body) === instruction.proposedBodyHash && digest(previousKey) && attempt.count === 2 &&
    merges.tree && merges.fix && digest(merges.bundleHash), 'The complete body, bundle and original Tester result are required');
  const changed = {...node, document: {...node.document, data: {...data, body}}};
  need(taskRepositoryChoice(config, changed.document.data, {required: true}).id === subject.repository,
    'The proposed instruction changes the repository');
  const reviewed = {base, fix: merges.fix, tree: merges.tree, merged: merges.tree, bundleHash: merges.bundleHash,
    whole: {subjectHash, previousKey}};
  return {schema: 1, workspace: config.workspace, server: config.joppa.url, run, task, revision,
    delivery: data.delivery, repairContract: repairContract(changed, policy), target, base, pins: [{address: task, head, branch}],
    proof: {receiptHash: hash(receipt), logHash: hash(log)}, guards: [[task, revision], [ac, acRevision],
      ...[instruction.policy, instruction.test].map(ref => [ref.address, ref.revision])],
    configHash, landerHash, parentDigest: subject.acDigest, stage: data.stage, attempt, changes: {body}, reviewed};
}

async function inspect(file, run, ac, decision, saved) {
  const receipt = saved?.receipt ?? bytes(path.resolve(decision)), d = decisionInput(receipt);
  const settings = returnSettings(file), {config, worker} = settings;
  checkSettings(file, settings);
  const review = path.join(path.dirname(decision), d.preview_file);
  const info = await inspectReviewed(file, run, ac, review, true, d.test_review_sha256, saved?.replay);
  const {preview, node, parent, repo} = info;
  need(preview && preview.subject.configHash === settings.configHash && preview.subject.landerHash === settings.landerHash,
    'The preview or its configuration changed');
  const pins = JSON.parse(info.receipt);
  need(pins.kind === 'whole_task_preview', 'Expected a whole Task preview');
  const ok = await approvals(settings, d, preview, pins);
  checkSettings(file, settings);
  if (!ok) return {report: {dryRun: true, applicable: false, status: 'OPERATOR_REQUIRED', subjectHash: d.subjectHash}};
  const patch = saved?.replay.patch ?? (pins.test_path ? bytes(path.join(path.dirname(review), pins.bundle + '.evidence')) : null);
  need(!patch || hash(patch) === pins.patch_sha256, 'The separate Test evidence changed');
  const log = Buffer.from(JSON.stringify({input: info.receipt.toString('base64'), patch: patch?.toString('base64')}));
  const plan = wholePlan(settings, info, receipt, log), raw = JSON.stringify(plan);
  const folder = groupFolder(config, plan.proof.receiptHash, false);
  const members = [node, ...plan.guards.slice(2).map(([address, current_revision]) =>
    ({kind: address.split(':')[0], address, current_revision}))];
  // Replay uses the original Task and parent. The caller checks their live successors separately.
  for (const [address, revision] of plan.guards.slice(saved ? 2 : 0)) {
    const row = await api(config, worker, 'joppa_objects', {workspace: config.workspace, address, fields: PARENT_DETAIL_FIELDS});
    requireCurrentParent(row);
    need(row.address === address && row.historical === false && row.document.present &&
      row.current_revision === revision && row.document.revision === revision, 'A reviewed revision changed');
  }
  await verifyPins(config, repo, plan);
  checkSettings(file, settings);
  return {config, worker, repo, node, parent, plan, members, receipt, log, folder, digest: hash(raw), bytes: raw,
    conflicts: preview.subject.merges.current,
    checkSettings: () => checkSettings(file, settings)};
}

export async function wholeTaskDecision(file, run, ac, decision, expected) {
  file = path.resolve(file);
  const info = await inspect(file, run, ac, decision);
  if (info.report) {
    need(expected === undefined, 'Independent review cannot authorize a return');
    return info.report;
  }
  const {config, worker, node, plan, digest} = info;
  const next = structuredClone(node), changes = returnChanges(plan, digest);
  Object.assign(next.document.data, changes);
  next.document.data.delivery = Object.fromEntries(Object.entries(changes.delivery).sort(([a], [b]) => a.localeCompare(b)));
  const kit = manifest(config, next, plan.revision + 2, plan.base, plan.reviewed);
  info.recheck = async () => {
    need((await inspect(file, run, ac, decision)).digest === digest, 'The whole Task decision changed');
    const input = manualFiles(config, plan.task);
    need(!input.reserved.length && equal(JSON.parse(bytes(input.open)), kit) &&
      hash(bytes(input.bundle)) === kit.bundle_sha256, 'Stage this exact manifest and bundle before the return');
  };
  if (expected !== undefined) {
    need(expected === digest, 'Confirm the final plan digest');
    for (const tool of ['joppa_tree', 'joppa_help']) await api(config, worker, tool, {workspace: config.workspace});
  }
  return {...await applyReturn(info, expected), manifest: kit};
}

function sameRow(row, original, revision, data) {
  need(row.address === original.address && row.document.present && row.document.revision === revision &&
    row.document.parent === original.document.parent && equal(row.document.data, data) &&
    equal(row.document.links, original.document.links) && equal(row.relations, original.relations),
  'Unexpected whole Task return revision or content');
}

// Reconstruct the original preview at the recorded stop. Read the policy, Test and approvals again.
export async function confirmWholeTask(config, task, ac, group, input, imported) {
  const marker = task.document.data.delivery.group_return;
  const {plan} = previousPlan(config, marker);
  const folder = groupFolder(config, marker.receipt, false), file = config.wholeTaskDecision?.landerFile;
  need(file && hash(plain(file)) === plan.landerHash && group.digest === marker.digest &&
    equal(plan.reviewed, group.reviewed) && !plan.previous, 'Different whole Task plan');
  const log = JSON.parse(plain(path.join(folder, 'gate.log')));
  const worker = config.joppa.workers[0];
  const read = async (address, revision) => {
    const row = await api(config, worker, 'joppa_objects', {workspace: config.workspace, address, fields: PARENT_DETAIL_FIELDS,
      ...(revision ? {revision} : {})});
    need(row.address === address && row.document.present && (!revision || row.document.revision === revision),
      'Missing whole Task history');
    requireCurrentParent(row);
    return revision ? {...row, current_revision: revision, historical: false} : row;
  };
  const original = await read(task.address, plan.revision), parent = await read(ac.address, plan.guards[1][1]);
  const snapshots = new Map([[task.address, original], [ac.address, parent]]);
  const replay = {snapshots, receipt: Buffer.from(log.input, 'base64'), bundle: bytes(input.bundle),
    patch: log.patch ? Buffer.from(log.patch, 'base64') : undefined};
  const receipt = path.join(folder, 'receipt.json');
  const verified = await inspect(file, plan.run, ac.address, receipt, {receipt: plain(receipt), replay});
  need(verified.digest === marker.digest && equal(verified.plan, plan) &&
    verified.config.id === config.id && verified.config.sourceRoot === config.sourceRoot &&
    verified.config.engine === config.engine && verified.config.workspace === config.workspace &&
    verified.config.joppa.url === config.joppa.url && equal(verified.config.repairDelivery, config.repairDelivery) &&
    equal(verified.repo, taskRepositoryChoice(config, task.document.data, {required: true})) &&
    equal(verified.config.wholeTaskDecision, config.wholeTaskDecision), 'Different approval, configuration or inputs');
  const released = {...parent.document.data};
  delete released.tags;
  const {tags, ...actual} = ac.document.data;
  need(equal(tags ?? [], []) && equal(released, actual) && !nodeAssignee(ac), 'Only the reviewed stop can be released');
  sameRow(ac, parent, parent.current_revision + 1, ac.document.data);
  const returned = {...original.document.data, ...returnChanges(plan, marker.digest)};
  const open = plan.revision + 1, owner = nodeAssignee(task);
  if (owner) sameRow(await read(task.address, open), original, open, returned);
  sameRow(task, original, owner ? open + 1 : open, owner ? {...returned, assignee: owner} : returned);
  if (imported) {
    const prepared = JSON.parse(bytes(path.join(imported.artifacts, 'integration-repair-prepared.json')));
    need(equal(prepared, {...imported.run.repairDelivery, targetHead: plan.base, conflicts: prepared.conflicts}) &&
      equal(prepared.conflicts.sort(), verified.conflicts), 'Different prepared whole Task conflicts');
  }
  for (const row of [task, ac]) {
    const live = await read(row.address);
    need(live.historical === false && live.current_revision === row.current_revision, 'Stale whole Task claim');
    sameRow(live, row, row.current_revision, row.document.data);
  }
  await verifyPins(config, verified.repo, plan);
  verified.checkSettings();
}
