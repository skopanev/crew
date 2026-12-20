// An actual removal on the Task is distinct from a transfer to the parent.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {isDeepStrictEqual as equal} from 'node:util';
import {clearance} from './review-clearance.mjs';
import {priorityEdit} from './acceptance-identity.mjs';
import {api, contractDigest} from './joppa-common.mjs';
import {PARENT_DETAIL_FIELDS, requireCurrentParent} from './parent-state.mjs';
import {nodeAssignee, nodeStage, excludedNodeTag} from './joppa-nodes.mjs';
import {repairAttempts, repairCandidate, repairContract, repairParentReady, terminalTester} from './repair-delivery.mjs';
import {taskRepositoryChoice, withinTaskPaths} from './task-contract.mjs';
import {groupFolder, hash, need, plain, testerSource, verifyPins} from './group-repair.mjs';
import {returnSettings, applyReturn, returnChanges} from './group-return.mjs';
import {manifest, requireReviewedImport} from './review-return.mjs';
import {reviewGit} from './review-source.mjs';

const oid = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const text = value => typeof value === 'string' && value.trim().length > 0;
const version = n => Number.isSafeInteger(n) && n > 0;

async function removal(node, policy, revision, at) {
  need(version(revision) && revision > 1 && [revision, revision + 1].includes(node.current_revision),
    'Pin the exact removal and at most one later priority edit');
  const held = await at(revision - 1), after = await at(revision);
  let edit = null;
  if (revision !== node.current_revision) {
    if (Object.hasOwn(after.document.data, 'priority')) edit = priorityEdit(after, node);
    else {
      const {priority, ...original} = node.document.data;
      need(text(priority) && equal(original, after.document.data) && equal(after.relations, node.relations) &&
        contractDigest({...node, document: {...node.document, data: original}}) === contractDigest(after),
      'Only an initial priority assignment can follow this removal');
      edit = {from: null, to: priority};
    }
  }
  need(!nodeAssignee(held) && !nodeAssignee(after) && equal(after.document.data.tags, [policy.redTag]) &&
    equal(held.document.data, {...after.document.data, tags: [policy.redTag, policy.exhaustedTag]}) &&
    equal(held.relations, after.relations) && contractDigest(held) === contractDigest(after) &&
    digest(held.contract_hash) && held.contract_hash === after.contract_hash && after.contract_hash === node.contract_hash &&
    (edit || equal(after.document.data, node.document.data) && contractDigest(after) === contractDigest(node)),
  'The removal must change only the exhausted tag');
  return {revision, prior: contractDigest(held), edit};
}

async function secondPass(data, policy, revision, at, git, removed) {
  const attempt = data[policy.attemptField], {delivery, tester} = data;
  if (attempt.head === delivery.head) {
    need(revision === undefined, 'Unexpected second pass');
    return;
  }
  need(version(revision) && revision > 1 && revision < removed && tester.state === 'passed', 'Pin the second pass');
  const before = (await at(revision - 1)).document.data, after = (await at(revision)).document.data;
  need(before.tester.state === 'awaiting_verification' && before.tester.key === tester.key &&
    before[policy.attemptField].count === 1 && before.delivery.branch === delivery.branch &&
    before.delivery.head === attempt.head && before.commit === attempt.head && after.commit === delivery.head &&
    equal(after[policy.attemptField], attempt) && equal(after.tester, tester) && equal(after.delivery, delivery),
  'No matching second pass for this delivery');
  git('merge-base', '--is-ancestor', attempt.head, delivery.head);
}

function refusal(config, node, run, repo) {
  const {delivery, tester} = node.document.data, task = node.address, policy = config.repairDelivery;
  const privateSource = delivery.source === 'tester';
  const key = privateSource ? run : run.split('-').at(-1);
  const dirs = policy.evidenceFolders.map(root => path.join(root, key, 'artifacts')).filter(file => fs.existsSync(file));
  need(dirs.length === 1 && dirs[0].startsWith(fs.realpathSync(config.sourceRoot) + path.sep), 'Expected one retained refusal');
  const evidence = dirs[0], log = plain(path.join(evidence, 'lander.json')), state = JSON.parse(log);
  const input = plain(path.join(evidence, 'input.json')), items = JSON.parse(input).items.filter(row => row.address === task);
  const reason = state.failed[task], pin = {address: task, branch: delivery.branch, head: delivery.head};
  need(items.length === 1 && items[0].document.parent === node.document.parent &&
    items[0].document.data.tester.key === tester.key && items[0].document.data.delivery.head === delivery.head &&
    items[0].document.data.delivery.branch === delivery.branch && state.repository === repo.id &&
    state.target === delivery.target && equal(state.pins.filter(row => row.address === task), [pin]) && text(reason),
  'The refusal does not match the delivery');
  const proof = {reason, stateHash: hash(log), inputHash: hash(input), original: repairContract(items[0], policy)};
  if (privateSource) {
    need(delivery.state === 'repair' && tester.state === 'failed' && delivery.exit_code === 1 &&
      run === delivery.run && run === 'tester-' + tester.lease.token && delivery.branch === 'ticket-' + run &&
      reason.startsWith('TESTER_GATE_FAIL at ' + delivery.head), 'Different failed Tester job');
    const source = testerSource(config, delivery, evidence), gate = JSON.parse(plain(delivery.receipt));
    need(gate.execution_finished === true && gate.passed === false && gate.unchanged === true &&
      source.inputHash === proof.inputHash && source.stateHash === proof.stateHash, 'Unconfirmed gate failure');
    return {log, proof, source: {...source, reason, kind: 'historical_refusal', key: tester.key}};
  }
  const raw = plain(path.join(policy.historyFolder || policy.runsFolder + '-history', run + '.json'));
  const history = JSON.parse(raw);
  need(delivery.state === 'pending' && tester.state === 'passed' && ['MERGE_CONFLICT', 'BRANCH_GATE_FAIL'].includes(reason) &&
    history.schema === 1 && history.source === 'lander' && history.run_id === run &&
    history.workspace === config.workspace && history.server === config.joppa.url && history.repository === repo.id &&
    (Object.hasOwn(history, 'target') ? history.target === delivery.target :
      items[0].document.data.delivery.target === state.target) && history.publication_confirmed === true && history.tasks.includes(task) &&
    history.item_revisions[task] === items[0].current_revision + 1 && history.failed_tasks[task] === reason &&
    !history.landed_tasks.includes(task), 'Different Lander refusal');
  return {log, proof: {...proof, historyHash: hash(raw)}};
}

function correction(git, repo, pins, bundle) {
  const {source_head: head, target_head: base, fix, fix_tree: tree} = pins;
  need(oid(fix) && oid(tree) && pins.expected_tree === tree && pins.base === base &&
    hash(plain(bundle)) === pins.bundle_sha256, 'Pin the reviewed bundle and current merge tree');
  git('bundle', 'verify', bundle);
  const ref = git('bundle', 'unbundle', bundle);
  need(ref.startsWith(fix + ' refs/heads/') && !ref.includes('\n') &&
    git('show', '-s', '--format=%P', fix) === head + ' ' + base && git('rev-parse', fix + '^{tree}') === tree,
  'Expected the reviewed source and current target as the exact parents');
  git('check-ref-format', ref.slice(fix.length + 1));
  const files = a => git('diff', '--name-only', '--no-renames', '-z', a, fix);
  const [auto, ...conflicts] = git('merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', head, base);
  const changes = files(auto), delta = files(base);
  const allowed = name => !/[\s\\\uFFFD]/.test(name) && withinTaskPaths(name, repo.paths ?? ['.']);
  need(changes.length && delta.length && changes.every(allowed) && delta.every(allowed) &&
    conflicts.every(name => changes.includes(name)), 'Missing correction, unresolved conflict or change outside scope');
  git('diff', '--check', base, fix);
  return {base, fix, tree, merged: tree, bundleHash: pins.bundle_sha256};
}

async function inspect(file, run, ac, review) {
  const {config, policy, worker, failed, configHash, landerHash} = returnSettings(file);
  const receipt = plain(path.resolve(review)), pins = JSON.parse(receipt);
  const {task, task_revision: revision, ac_revision: parentRevision, removal_revision: removed,
    source_head: head, branch, target, target_head: base} = pins;
  need(pins.kind === 'historical_refusal' && pins.status === 'review_only' && /^[\w-]+$/.test(run) &&
    /^task:[\w-]+$/.test(task) && /^ac:[\w-]+$/.test(ac) && version(revision) && version(parentRevision) &&
    !['previous_return', 'gate_sha256', 'rejection_sha256', 'review_loop_sha256', 'body_review_sha256'].some(k => Object.hasOwn(pins, k)) &&
    oid(head) && oid(base) && config.laneRuntime === 'host' && config.deferredOutcome?.module &&
    config.deferredOutcome.artifact === 'tester-offer.json', 'Expected a single historical review');
  const read = (address, rev) => api(config, worker, 'joppa_objects', {workspace: config.workspace, address,
    ...(rev ? {revision: rev} : {}), fields: PARENT_DETAIL_FIELDS});
  const node = await read(task), parent = await read(ac);
  for (const [row, address, rev] of [[node, task, revision], [parent, ac, parentRevision]]) {
    requireCurrentParent(row);
    need(row.address === address && row.current_revision === rev && row.historical === false &&
      row.document.present && !nodeAssignee(row) && !excludedNodeTag(row, config.joppa.excludeTags),
    'The Task or parent changed or remains held');
  }
  const at = async rev => {
    const row = await read(task, rev);
    need(row.address === task && row.document.revision === rev && row.document.present && row.document.parent === ac,
      'Missing historical Task revision');
    return row;
  };
  const data = node.document.data, {delivery, tester} = data, attempt = data[policy.attemptField];
  const repo = taskRepositoryChoice(config, data, {required: true});
  need(node.document.parent === ac && repairParentReady(config, parent) && equal(data.tags, [policy.redTag]) &&
    nodeStage(node) === failed.stage && repairCandidate(config, node) && policy.maxAttempts === 2 &&
    repairAttempts(config, node) === 2 && attempt.branch === branch && oid(attempt.head) && terminalTester(tester) &&
    digest(tester.key) && digest(tester.result_sha256) && repo.id === pins.repository && repo.targetBranch === target &&
    delivery.target === target && delivery.head === head && delivery.branch === branch && data.commit === head &&
    !Object.hasOwn(delivery, 'group_return') && !Object.hasOwn(delivery, 'admission_return'), 'Expected an exhausted delivery');
  const history = await removal(node, policy, removed, at);
  const {log, proof, source} = refusal(config, node, run, repo);
  const subject = {workspace: config.workspace, server: config.joppa.url, run, task, revision, ac, parentRevision,
    parentDigest: contractDigest(parent), parentTags: parent.document.data.tags ?? [], contract: contractDigest(node),
    history, attempt, delivery, tester: tester.key, result: tester.result_sha256, proof, repository: repo.id, base};
  const refs = [{address: task, branch, head}];
  await verifyPins(config, repo, {target, base, pins: refs, reviewed: {tester: source}});
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'history-review-'));
  let reviewed;
  try {
    const git = reviewGit(tmp, repo, head, source, true);
    git('rev-parse', '--verify', base + '^{commit}');
    git('rev-parse', '--verify', head + '^{commit}');
    await secondPass(data, policy, pins.pass_revision, at, git, removed);
    if (pins.pass_revision) subject.passRevision = pins.pass_revision;
    if (!Object.hasOwn(pins, 'fix')) return {report: {decision: 'MANUAL_REVIEW', subject, digest: hash(JSON.stringify(subject))}};
    need(pins.bundle === task.replace(':', '-') + '.bundle' && proof.original === repairContract(node, policy),
      'The original contract or bundle name changed');
    const bundle = path.resolve(path.dirname(review), pins.bundle);
    fs.writeFileSync(path.join(tmp, 'fix.bundle'), plain(bundle), {flag: 'wx', mode: 0o600});
    reviewed = correction(git, repo, pins, path.join(tmp, 'fix.bundle'));
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
  if (source) reviewed.tester = {...source, parentTags: subject.parentTags};
  const subjectHash = hash(JSON.stringify({subject, reviewed}));
  if (!pins.clearance_sha256) return {report: {decision: 'REVIEW_REQUIRED', subject, reviewed, subjectHash}};
  const auth = await clearance(config, worker, review, pins, subjectHash);
  if (source) reviewed.tester.proofHash = subjectHash;
  reviewed.history = {subjectHash, approval: auth, parentTags: subject.parentTags, reason: proof.reason};
  const plan = {schema: 1, workspace: config.workspace, server: config.joppa.url, run, task, revision,
    delivery, repairContract: repairContract(node, policy), target, base, pins: refs, configHash, landerHash,
    proof: {receiptHash: hash(receipt), logHash: hash(log), subject}, stage: data.stage, attempt,
    parentDigest: subject.parentDigest, guards: [[task, revision], [ac, parentRevision]], changes: {}, reviewed};
  const raw = JSON.stringify(plan), digestValue = hash(raw);
  const folder = groupFolder(config, plan.proof.receiptHash, false);
  return {config, worker, repo, node, parent, members: [node], plan, folder, receipt, log, digest: digestValue, bytes: raw};
}

export async function historicalReview(file, run, ac, review, expected) {
  const info = await inspect(file, run, ac, review);
  if (info.report) {
    need(expected === undefined, 'The evidence report cannot authorize a return');
    return {dryRun: true, ...info.report};
  }
  const {plan, node, config, digest} = info, next = structuredClone(node);
  const {delivery} = returnChanges(plan, digest);
  next.document.data.delivery = Object.fromEntries(Object.entries(delivery).sort(([a], [b]) => a.localeCompare(b)));
  next.current_revision++;
  const kit = manifest(config, next, next.current_revision + 1, plan.base, plan.reviewed);
  info.recheck = async () => {
    need((await inspect(file, run, ac, review)).digest === digest, 'The historical approval changed');
    requireReviewedImport(config, next, {reviewed: plan.reviewed}, undefined, info.parent);
  };
  if (expected) {
    await api(config, info.worker, 'joppa_tree', {workspace: config.workspace});
    await api(config, info.worker, 'joppa_help', {workspace: config.workspace});
    await info.recheck();
  }
  return {...await applyReturn(info, expected), manifest: kit};
}
