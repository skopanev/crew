// Admit one corrected kit after a confirmed review rejection of a private Tester delivery.
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {laneAssignee} from './claim-files.mjs';
import {checkReview} from './admission-review.mjs';
import {hash, need, testerSource} from './group-repair.mjs';
import {read} from './initial-evidence.mjs';
import {stoppedTask} from './body-review.mjs';
import {contractDigest} from './joppa-common.mjs';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';
import {nodeAssignee} from './joppa-nodes.mjs';
import {failedRepairChanges, repairEvidence} from './repair-delivery.mjs';
import {checkNativeRepair, reviewLoop} from './review-loop.mjs';
import {rejectedKit, stopped} from './review-return.mjs';

function rejection(config, saved, repair, run, proof, reportHash, archived) {
  const kit = rejectedKit(config, saved, repair, run, proof, run.recoveryBase, reportHash, undefined, archived);
  const {name, artifact, report, record, feedback, claim, correction} = kit;
  const dir = path.join(run.runFolder, name), text = file => read(path.join(dir, file)).toString();
  checkNativeRepair(config, run, repair, dir, claim, JSON.parse(artifact('integration-repair-prepared.json')));
  const review = {record, report: report.toString(), feedback, reviewed: artifact('reviewed-tree.txt').toString(),
    journal: text('journal.jsonl'), outcome: JSON.parse(text('outcome.json')), log: text('steps/007-reject_gate/attempt-1-shell.txt')};
  checkReview(review, correction, correction.merged);
  return {report, previousKit: {bytes: kit.bytes, record}, rejected: {name, reportHash, manifestHash: record.manifest_sha256, bundleHash: correction.bundleHash,
    rejectedTree: correction.merged, rejectedFixTree: correction.tree, reviewHash: hash(JSON.stringify(review))}};
}

export async function inspectTester(config, node, parent, repo, pins, id, query, decision, archived) {
  const policy = config.repairDelivery, field = policy.attemptField;
  const {delivery, tester} = node.document.data, attempt = node.document.data[field], task = node.address;
  const owner = laneAssignee(id), file = path.join(config.stateDir, 'runs', id, 'launch.json');
  const launch = read(file, 0o077), previous = JSON.parse(launch);
  const loop = Object.hasOwn(pins, 'review_loop_sha256') || Object.hasOwn(pins, 'gate_sha256');
  const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  need(loop ? !Object.hasOwn(pins, 'rejection_sha256') && digest(pins.review_loop_sha256) && digest(pins.gate_sha256) :
    digest(pins.rejection_sha256), 'Pin exactly one type of review rejection');
  need(policy.maxAttempts === 2 && attempt.head === delivery.head && tester?.state === 'failed' &&
    delivery.source === 'tester' && delivery.state === 'repair' && delivery.exit_code === 1 &&
    typeof tester.lease?.token === 'string' && /^[\w-]+$/.test(tester.lease.token) &&
    delivery.run === 'tester-' + tester.lease.token && delivery.branch === 'ticket-' + delivery.run &&
    /^[a-f0-9]{64}$/.test(tester.key) &&
    previous.claim.assignee === owner && previous.deliveryBranch === delivery.branch &&
    previous.config.id === config.id && previous.config.sourceRoot === config.sourceRoot &&
    /^[a-f0-9]{40}$/.test(previous.recoveryBase), 'Expected an exhausted Tester repair and its rejected launch');
  const at = async (address, revision) => {
    const row = await query('joppa_objects', {address, revision, fields: CONTRACT_FIELDS});
    need(row.address === address && row.document.present && row.document.revision === revision, 'Missing release history');
    return {...row, current_revision: revision, historical: false};
  };
  // The rejection stopped the Task. Two later saves moved that tag to the AC.
  const stoppedNode = await stoppedTask(config, node, parent, repo, pins, id, previous, at, decision);
  const revision = stoppedNode.current_revision, data = stoppedNode.document.data;
  const saved = await at(task, revision - 3), held = await at(task, revision - 2), released = await at(task, revision - 1);
  const changes = {...failedRepairChanges(config, saved), tags: [...data.tags, policy.exhaustedTag]};
  need(!nodeAssignee(saved) && saved.document.data[field]?.count === 1 && equal(data, {...saved.document.data, [field]: changes[field]}) &&
    equal(held.document.data, {...saved.document.data, assignee: owner}) && contractDigest(held) === contractDigest(saved) &&
    equal(released.document.data, {...data, tags: changes.tags}) && contractDigest(released) === contractDigest(stoppedNode) &&
    contractDigest({...saved, document: {...saved.document, data}}) === contractDigest(stoppedNode), 'Different Task or attempt history');
  const repair = repairEvidence(config, saved);
  const prior = await at(parent.address, parent.current_revision - 1);
  const claimed = await claimedParent(prior, previous.claim.tasks[0].parent, loop, at);
  const ac = [parent.address, claimed.current_revision];
  // Older manual rejections had no planning return stage. The release below must change only the holder, tags and attempt.
  const frozen = {...policy};
  if (!Object.hasOwn(previous.config.repairDelivery, 'planStage') && !previous.repairPlanReturn) delete frozen.planStage;
  const {run, proof} = stopped({...config, repairDelivery: frozen}, file, released, saved, repair, changes, repo, ac, previous.recoveryBase);
  const parentTags = prior.document.data.tags ?? [];
  need(repair.run === delivery.run && equal(run.claim.ticket.integrationRepair, repair) &&
    run.repairFailureRequest.workspace === config.workspace && !nodeAssignee(prior) &&
    run.claim.tasks[0].parent.digest === contractDigest(claimed) && contractDigest(prior) === contractDigest(parent) &&
    (claimed === prior || equal(prior.relations, parent.relations)) &&
    Array.isArray(parentTags) && !parentTags.includes(policy.exhaustedTag) &&
    equal(parent.document.data, {...prior.document.data, tags: [...parentTags, policy.exhaustedTag]}),
  'Expected only the transfer of the Task stop to its original parent');
  const {report, previousKit, patch, rejected} = loop ? reviewLoop(config, run, pins.review_loop_sha256, pins.gate_sha256) :
    rejection(config, saved, repair, run, proof, pins.rejection_sha256, archived);
  const source = testerSource(config, delivery, repair.evidence);
  need(proof.launch === hash(launch) && pins.bundle_sha256 !== rejected.bundleHash &&
    ![rejected.rejectedTree, rejected.rejectedFixTree, source.sourceTree].includes(pins.fix_tree) &&
    pins.expected_tree === pins.fix_tree && pins.base === pins.target_head,
  'Supply a different correction on the pinned target');
  const testerProof = {...source, ...rejected, run: id, reason: repair.reason, launchHash: proof.launch,
    parentTags};
  if (claimed !== prior) testerProof.priorityChange = [claimed, prior].map(row => ({
    revision: row.current_revision, priority: row.document.data.priority, digest: contractDigest(row)}));
  return {log: report, previousKit, patch, tester: testerProof, roots: run.claim.ticket.paths};
}

// The operator archives the old inputs only after approval and before releasing the parent.
export function testerReviewPause(config, node, ac, run) {
  const repair = repairEvidence(config, node), group = repair.group, tester = group?.reviewed?.tester;
  need(run.claim.assignee === laneAssignee(run.claim.runId), 'Different rejected worker');
  const raw = read(path.join(config.stateDir, 'runs', run.claim.runId, 'launch.json'), 0o077);
  need(tester && !tester.kind && tester.run === run.claim.runId && run.task === node.address && equal(JSON.parse(raw), run) &&
    hash(raw) === tester.launchHash && node.historical === false && node.document.present && !nodeAssignee(node) &&
    ac.historical === false && ac.document.present && !nodeAssignee(ac) && contractDigest(ac) === group.parentDigest &&
    equal([ac.address, ac.current_revision], group.reviewParent) &&
    equal(ac.document.data.tags, [...tester.parentTags, config.repairDelivery.exhaustedTag]),
  'Archive only the approved rejected launch while its parent is stopped');
  const {name, reportHash, manifestHash, bundleHash} = tester;
  return {task: node.address, revision: node.current_revision, parent: ac.address, parentRevision: ac.current_revision,
    digest: group.digest, run: tester.run, name, reportHash, manifestHash, bundleHash};
}

// A loop can span one priority edit before the stop. Verify the claim against its own revision.
async function claimedParent(prior, held, loop, at) {
  const {address, revision} = held;
  need(address === prior.address && Number.isSafeInteger(revision) && revision > 0, 'Invalid claimed parent');
  if (revision === prior.current_revision) return prior;
  need(loop && revision + 1 === prior.current_revision, 'Unexpected parent revision gap');
  const claimed = await at(address, revision);
  const old = claimed.document.data, data = prior.document.data;
  need([old.priority, data.priority].every(value => typeof value === 'string' && value.trim()) &&
    old.priority !== data.priority && equal(data, {...old, priority: data.priority}) &&
    equal(claimed.relations, prior.relations) && equal(claimed.document.links, prior.document.links) &&
    contractDigest({...claimed, document: {...claimed.document, data}}) === contractDigest(prior),
  'Expected exactly one parent priority change');
  return claimed;
}
