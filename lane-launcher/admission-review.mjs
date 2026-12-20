// A confirmed review rejection consumes the first attempt. Only the remaining attempt can use a new kit.
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {contractDigest} from './joppa-common.mjs';
import {priorityEdit, currentContext} from './acceptance-identity.mjs';
import {PARENT_DETAIL_FIELDS} from './parent-state.mjs';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';
import {nodeAssignee} from './joppa-nodes.mjs';
import {laneAssignee} from './claim-files.mjs';
import {hash, need} from './group-repair.mjs';
import {read} from './initial-evidence.mjs';
import {exists} from './host-pressure.mjs';
import {rejectedIdentity, rejectedImport} from './admission-size.mjs';
import {repairEvidence, failedRepairChanges} from './repair-delivery.mjs';

export function previousReviewNode(config, node) {
  const prior = structuredClone(node), data = prior.document.data, field = config.repairDelivery.attemptField;
  const attempt = data[field];
  delete data[field];
  prior.current_revision -= 2;
  prior.revision = prior.document.revision = prior.current_revision;
  need(config.repairDelivery.maxAttempts === 2 && !nodeAssignee(node) &&
    equal(attempt, failedRepairChanges(config, prior)[field]), 'Expected the first spent repair attempt');
  return prior;
}

export function checkReview(proof, old, merged = old.tree) {
  const {record, report, journal, outcome, log, reviewed, feedback} = proof;
  const rows = journal.trim().split('\n').map(line => JSON.parse(line));
  const route = [['prepare', 'READY'], ['create_worktree', 'DELIVERY_REPAIR'], ['delivery_repair', 'MANUAL_FIX'],
    ['prepare_review', 'SNAPSHOT'], ['expert_review', '__done__'], ['expert_review_synthesis', 'REJECT'],
    ['reject_gate', 'VERIFICATION_FAILED'], ['notify_failure', '__default__']];
  need(rows.length === route.length && rows.every((row, i) => row.step === i + 1 &&
    row.kind === (i === 4 ? 'pool' : 'decision') && row.node === route[i][0] && row.signal === route[i][1] &&
    row.next === (route[i + 1]?.[0] ?? '__exit_fail__') && !row.timed_out && !row.fallback && !row.harness &&
    (i === 4 || row.attempts === 1 && row.rc === 0)) && rows[6].log_dir === 'steps/007-reject_gate' &&
    feedback.node === rows[5].node && feedback.signal === 'REJECT' && feedback.message === rows[5].message &&
    log.includes('<signal:VERIFICATION_FAILED>' + rows[6].message + '</signal:VERIFICATION_FAILED>') &&
    outcome.outcome === 'failed' && outcome.exit_code === 2 && outcome.steps === rows.length &&
    record.run.endsWith('-' + outcome.run_id), 'Missing the terminal review rejection');
  const {candidate, reviews, ...imported} = JSON.parse(report);
  need(equal(imported, record) && record.fix === old.fix && record.fix_tree === old.tree &&
    record.expected_tree === merged && candidate.tree === merged && /^[a-f0-9]{40}$/.test(candidate.head) &&
    equal(reviewed.trim().split(/\s+/), [candidate.tree, candidate.head]) &&
    Object.values(reviews).some(row => row.verdict === 'REJECT' && row.tree === candidate.tree),
  'The rejection is not for the imported tree');
}

export function reviewPause(config, node, ac, run, historical) {
  try { return pausedRelease(config, node, ac, run, historical); }
  catch (cause) {
    throw Object.assign(new Error('Cannot confirm the paused admission release: ' + cause.message, {cause}),
      {code: 'REVIEW_PAUSE_INVALID'});
  }
}

function pausedRelease(config, node, ac, run, historical) {
  const {claim, result, repairFailureRequest: request, repairDelivery: repair} = run;
  const held = claim.tasks[0], parent = held.parent, group = repair.group;
  const data = node.document.data, delivery = data.delivery, field = config.repairDelivery.attemptField;
  const original = previousReviewNode(config, node);
  const excluded = config.joppa.filter.data_none?.['delivery.branch'];
  const verified = repairEvidence(config, original);
  const planBytes = read(path.join(verified.evidence, 'plan.json')), plan = JSON.parse(planBytes);
  const repo = config.repositories.find(item => item.id === node.document.data.repository);
  rejectedIdentity(config, repo, node, plan, verified, original, run, claim.runId);
  const command = request.operations[0].command;
  const edited = ac.current_revision !== parent.revision;
  const claimed = edited ? historical : ac;
  const change = edited ? priorityEdit(claimed, ac) : null;
  need(hash(planBytes) === group.digest && plan.revision + 2 === held.revision &&
    equal(plan.guards, [[node.address, plan.revision], [ac.address, parent.revision]]) &&
    config.laneRuntime === 'host' && claim.assignee === laneAssignee(claim.runId) &&
    delivery.head === data.commit && delivery.branch === repair.branch && repair.head === delivery.head &&
    Array.isArray(excluded) && excluded.includes(delivery.branch) && node.historical === false && node.document.present &&
    node.address === held.address && node.current_revision === held.revision + 1 &&
    equal(delivery.admission_return, {digest: group.digest, receipt: group.receipt}) &&
    group.admission.used === 0 && group.admission.limit === 2 &&
    !exists(path.join(repair.evidence, 'infra-' + node.current_revision + '.json')) &&
    ac.kind === 'ac' && ac.historical === false && ac.document.present && !nodeAssignee(ac) &&
    parent.address === node.document.parent && ac.address === parent.address && claimed.document.revision === parent.revision &&
    contractDigest(claimed) === parent.digest && equal(claimed.document.data, claim.ticket.parentContext.data) &&
    !ac.document.data.tags?.some(tag => config.joppa.excludeTags.includes(tag)) &&
    run.repairFailureInfrastructure === false && run.releaseConfirmed && result.released && result.repairPending &&
    result.status === 'failed' && result.code === 2 && result.finishedAt && !result.held && !result.blocked &&
    !result.publicationUncertain && !result.cleanupError && !result.infrastructureFailure && !result.infrastructureHeld &&
    equal(result.tasks, [{address: node.address, revision: node.current_revision, status: 'pending'}]) &&
    request.workspace === config.workspace && request.request_id && request.operations.length === 1 &&
    command.op === 'save_object' && command.kind + ':' + command.id === node.address && command.revision === held.revision &&
    equal(command.data, {assignee: null, [field]: data[field]}), 'Expected a paused first rejection with the original free parent');
  return {task: node.address, revision: node.current_revision, branch: delivery.branch, digest: group.digest,
    parent: parent.address, parentRevision: ac.current_revision, ...(change && {priorityEdit: change}), request: request.request_id, attempt: data[field]};
}

export async function reviewRejection(config, repo, node, prior, repair, options, query) {
  const saved = previousReviewNode(config, node), {id, reportHash} = options;
  const {root, raw, run, request, held, revision, dir, name, record, input, exchange} =
    rejectedImport(config, repo, node, prior, repair, options, saved);
  const {task} = prior, {parent} = held, field = config.repairDelivery.attemptField;
  const attempt = node.document.data[field];
  const before = await query('joppa_objects', {address: parent.address, fields: PARENT_DETAIL_FIELDS});
  const previous = before.current_revision === parent.revision ? before : await query('joppa_objects',
    {address: parent.address, revision: parent.revision, fields: [...CONTRACT_FIELDS, 'contract_hash', 'current_revision']});
  need(before.parent_changed === false && await currentContext(before, parent, run.claim, async () => previous),
    'The admission parent contract changed');
  const pause = reviewPause(config, node, before, run, previous);
  const at = (address, revision) => query('joppa_objects', {address, revision, fields: CONTRACT_FIELDS});
  for (const rev of [revision - 1, revision]) {
    const row = await at(task, rev);
    need(row.address === task && row.document.present && row.document.revision === rev &&
      contractDigest(row) === held.digest && equal(row.document.data, rev === revision ?
        {...saved.document.data, assignee: run.claim.assignee} : saved.document.data), 'Task history changed');
  }
  const folder = path.join(config.sourceRoot, '.medulla', 'manual-fixes'), key = task.replace(':', '-');
  const archive = path.join(folder, 'rejected', key, name);
  need(path.resolve(options.reserved) === path.join(archive, record.reserved) &&
    !exists(path.join(folder, record.reserved)) && !exists(path.join(folder, key + '.json')) &&
    !exists(path.join(folder, key + '.bundle')) && hash(read(path.join(archive, key + '.bundle'))) === prior.admission.bundleHash,
  'Retire the rejected kit before replacement');
  const report = read(path.join(folder, key + '.rejected-' + name + '.' + record.manifest_sha256 + '.json'));
  need(hash(report) === reportHash && report.equals(Buffer.from(JSON.stringify({...record, candidate: exchange.candidate,
    reviews: exchange.reviews}, null, 2) + '\n')), 'The rejection report changed');
  const archived = file => {
    const bytes = read(path.join(archive, 'run', file));
    need(bytes.equals(read(path.join(dir, file))), 'The archived evidence differs from the original run');
    return bytes.toString();
  };
  for (const file of ['claim.json', 'manual-fix.json', 'exchange.json', 'integration-repair-prepared.json'])
    archived('artifacts/' + file);
  const proof = {id, revision, attempt, field, record, manifest: input.toString(), report: report.toString(), reportHash,
    journal: archived('journal.jsonl'), outcome: JSON.parse(archived('outcome.json')), feedback: exchange.feedback,
    log: archived('steps/007-reject_gate/attempt-1-shell.txt'), reviewed: archived('artifacts/reviewed-tree.txt'),
    launchHash: hash(raw), request: request.request_id, parent, pause, parentData: before.document.data};
  checkReview(proof, prior.admission);
  need(read(path.join(root, 'launch.json'), 0o077).equals(raw), 'The rejected launch changed');
  return proof;
}

export function approvedParent(node, proof) {
  const {parent, parentData, pause} = proof, edit = pause.priorityEdit;
  if (node.address !== parent.address || node.current_revision !== pause.parentRevision ||
      !equal(node.document.data, parentData)) return false;
  if (!edit) return contractDigest(node) === parent.digest;
  const prior = {...node, document: {...node.document, revision: parent.revision, data: {...parentData, priority: edit.from}}};
  return edit.previousDigest === parent.digest && equal(edit, priorityEdit(prior, node));
}

export function checkReviewRejection(config, plan, prior, node, proof) {
  const next = plan.admission, old = prior.admission, {record, revision, parent} = proof;
  const saved = previousReviewNode(config, node), input = JSON.parse(proof.manifest);
  checkReview(proof, old);
  const edit = proof.pause.priorityEdit, guard = edit ? parent.revision + 1 : parent.revision;
  if (edit) need(edit.revision === guard && edit.previousDigest === parent.digest &&
    edit.currentDigest !== parent.digest && edit.from !== edit.to && edit.to === proof.parentData.priority &&
    /^[a-f0-9]{64}$/.test(edit.contract_hash) && edit.parent, 'Different admission priority proof');
  need(next.reviewRejection === hash(JSON.stringify(proof)) && hash(proof.report) === proof.reportHash &&
    !next.transition && !next.sizeRejection && !old.reviewRejection && next.limit === 2 && old.limit === 2 &&
    old.used === 0 && next.used === 1 && next.priority === old.priority && next.fix !== old.fix &&
    next.tree !== old.tree && next.bundleHash !== old.bundleHash && plan.base !== prior.base &&
    plan.target === prior.target && equal(plan.delivery, prior.delivery) && plan.repairContract === prior.repairContract &&
    proof.field === config.repairDelivery.attemptField && equal(proof.attempt, node.document.data[proof.field]) &&
    equal(prior.guards[1], [parent.address, parent.revision]) && equal(plan.guards[1], [parent.address, guard]) &&
    equal(proof.pause, {task: plan.task, revision: plan.revision, branch: plan.delivery.branch, digest: next.previous.digest,
      parent: parent.address, parentRevision: guard, ...(edit && {priorityEdit: edit}), request: proof.request, attempt: proof.attempt}) &&
    revision === prior.revision + 2 && revision + 1 === plan.revision && input.claim_revision === revision &&
    input.task === plan.task && input.workspace === plan.workspace && input.contract_digest === contractDigest(saved) &&
    input.base === prior.base && input.source_head === plan.delivery.head && input.branch === plan.delivery.branch &&
    input.target === plan.target && input.fix === old.fix && input.tree === old.tree && input.bundle_sha256 === old.bundleHash &&
    record.manifest_sha256 === hash(proof.manifest) && record.task === plan.task && record.target === prior.base,
  'The first review rejection or replacement changed');
  const folder = path.join(config.sourceRoot, '.medulla', 'manual-fixes'), key = plan.task.replace(':', '-');
  need(/^[\w-]+$/.test(record.run) && record.reserved === key + '.reserved-' + record.run + '.json',
    'Invalid archived reservation name');
  const archive = path.join(folder, 'rejected', key, record.run);
  const report = path.join(folder, key + '.rejected-' + record.run + '.' + record.manifest_sha256 + '.json');
  need(read(path.join(archive, record.reserved)).equals(Buffer.from(proof.manifest)) &&
    hash(read(path.join(archive, key + '.bundle'))) === old.bundleHash && hash(read(report)) === proof.reportHash &&
    equal(JSON.parse(read(path.join(archive, 'run', 'artifacts', 'manual-fix.json'))), record),
  'The archived reservation, import, bundle or rejection report changed');
}
