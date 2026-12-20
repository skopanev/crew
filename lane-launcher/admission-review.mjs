// A confirmed review rejection consumes the first attempt. Only the remaining attempt can use a new kit.
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {contractDigest} from './joppa-common.mjs';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';
import {nodeAssignee} from './joppa-nodes.mjs';
import {laneAssignee} from './claim-files.mjs';
import {hash, need} from './group-repair.mjs';
import {read} from './initial-evidence.mjs';
import {exists} from './host-pressure.mjs';
import {rejectedImport} from './admission-size.mjs';
import {failedRepairChanges} from './repair-delivery.mjs';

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

function checkReview(proof, old) {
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
    record.expected_tree === old.tree && candidate.tree === old.tree && /^[a-f0-9]{40}$/.test(candidate.head) &&
    equal(reviewed.trim().split(/\s+/), [candidate.tree, candidate.head]) &&
    Object.values(reviews).some(row => row.verdict === 'REJECT' && row.tree === candidate.tree),
  'The rejection is not for the imported tree');
}

export async function reviewRejection(config, repo, node, prior, repair, options, query) {
  const saved = previousReviewNode(config, node), {id, reportHash} = options;
  const {root, raw, run, result, request, held, revision, dir, name, record, input, exchange} =
    rejectedImport(config, repo, node, prior, repair, options, saved);
  const {task, guards} = prior, {parent} = held, field = config.repairDelivery.attemptField;
  const attempt = node.document.data[field], save = request.operations[0].command;
  need(revision === prior.revision + 2 && revision + 1 === node.current_revision &&
    run.claim.assignee === laneAssignee(id) && request.workspace === config.workspace && request.request_id &&
    request.operations.length === 1 && save.op === 'save_object' && save.kind + ':' + save.id === task &&
    save.revision === revision && equal(save.data, {assignee: null, [field]: attempt}) &&
    run.repairFailureInfrastructure === false && run.releaseConfirmed === true && result.released && result.repairPending &&
    result.status === 'failed' && result.code === 2 && result.finishedAt && !result.held && !result.blocked &&
    !result.publicationUncertain && !result.cleanupError && !result.infrastructureFailure && !result.infrastructureHeld &&
    equal(result.tasks, [{address: task, revision: revision + 1, status: 'pending'}]) &&
    equal(guards[1], [parent.address, parent.revision]), 'Expected a confirmed first code failure on the same parent');
  const at = (address, revision) => query('joppa_objects', {address, revision, fields: CONTRACT_FIELDS});
  for (const rev of [revision - 1, revision]) {
    const row = await at(task, rev);
    need(row.address === task && row.document.present && row.document.revision === rev &&
      contractDigest(row) === held.digest && equal(row.document.data, rev === revision ?
        {...saved.document.data, assignee: run.claim.assignee} : saved.document.data), 'Task history changed');
  }
  const before = await at(parent.address, parent.revision), stop = await at(parent.address, parent.revision + 1);
  const tags = before.document.data.tags ?? [], tag = config.repairDelivery.exhaustedTag;
  need([before, stop].every((row, i) => row.address === parent.address && row.kind === 'ac' &&
    row.document.present && !nodeAssignee(row) && row.document.revision === parent.revision + i &&
    contractDigest(row) === parent.digest) && !tags.includes(tag) &&
    equal({...stop.document.data, tags: [...stop.document.data.tags].sort()},
      {...before.document.data, tags: [...tags, tag].sort()}), 'Expected only the parent stop');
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
    launchHash: hash(raw), request: request.request_id, parent, parentData: before.document.data};
  checkReview(proof, prior.admission);
  need(read(path.join(root, 'launch.json'), 0o077).equals(raw), 'The rejected launch changed');
  return proof;
}

export function checkReviewRejection(config, plan, prior, node, proof) {
  const next = plan.admission, old = prior.admission, {record, revision, parent} = proof;
  const saved = previousReviewNode(config, node), input = JSON.parse(proof.manifest);
  checkReview(proof, old);
  need(next.reviewRejection === hash(JSON.stringify(proof)) && hash(proof.report) === proof.reportHash &&
    !next.transition && !next.sizeRejection && !old.reviewRejection && next.limit === 2 && old.limit === 2 &&
    old.used === 0 && next.used === 1 && next.priority === old.priority && next.fix !== old.fix &&
    next.tree !== old.tree && next.bundleHash !== old.bundleHash && plan.base !== prior.base &&
    plan.target === prior.target && equal(plan.delivery, prior.delivery) && plan.repairContract === prior.repairContract &&
    proof.field === config.repairDelivery.attemptField && equal(proof.attempt, node.document.data[proof.field]) &&
    equal(prior.guards[1], [parent.address, parent.revision]) && equal(plan.guards[1], [parent.address, parent.revision + 2]) &&
    revision === prior.revision + 2 && revision + 1 === plan.revision && input.claim_revision === revision &&
    input.task === plan.task && input.workspace === plan.workspace && input.contract_digest === contractDigest(saved) &&
    input.base === prior.base && input.source_head === plan.delivery.head && input.branch === plan.delivery.branch &&
    input.target === plan.target && input.fix === old.fix && input.tree === old.tree && input.bundle_sha256 === old.bundleHash &&
    record.manifest_sha256 === hash(proof.manifest) && record.task === plan.task && record.target === prior.base,
  'The first review rejection or replacement changed');
}
