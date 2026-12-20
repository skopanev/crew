// Bind one replacement to the exhausted release and the exact rejected manual import.
import {addAcStops, repairStop, stopFields} from './ac-stop.mjs';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {contractDigest} from './joppa-common.mjs';
import {nodeAssignee} from './joppa-nodes.mjs';
import {taskRepositoryChoice} from './task-contract.mjs';
import {failedRepairChanges, repairEvidence, repairAttempts} from './repair-delivery.mjs';
import {hash, need, plain, groupFolder} from './group-repair.mjs';
import {hostWriterGone} from './host-cleanup.mjs';
import {confirmRefresh} from './target-refresh.mjs';
import {confirmLoop} from './review-loop.mjs';
import {checkReplacedImport} from './return-replacement.mjs';
import {read} from './initial-evidence.mjs';
import {exists} from './host-pressure.mjs';
import {laneAssignee} from './claim-files.mjs';
import {laneRunFolder} from './scope.mjs';
import {alive, liveRunDirectories} from './runtime.mjs';

export function files(config, task) {
  const dir = path.join(config.sourceRoot, '.medulla', 'manual-fixes'), key = task.replace(':', '-');
  need(/^task-[\w-]+$/.test(key) && fs.realpathSync(dir) === dir, 'Invalid manual fix location');
  const reserved = fs.readdirSync(dir).filter(name => name.startsWith(key + '.reserved-') && name.endsWith('.json'));
  return {dir, key, reserved, open: path.join(dir, key + '.json'), bundle: path.join(dir, key + '.bundle')};
}

export function manifest(config, node, revision, base, correction) {
  const data = node.document.data, repo = taskRepositoryChoice(config, data, {required: true});
  return {schema: 1, task: node.address, workspace: config.workspace, repository: repo.id, claim_revision: revision,
    contract_digest: contractDigest(node), branch: data.delivery.branch, source_head: data.delivery.head,
    target: data.delivery.target, base, fix: correction.fix, tree: correction.tree, bundle_sha256: correction.bundleHash};
}

// Before import only the open manifest is valid. Tester must supply the trusted launch after import.
export function requireReplacement(config, node, group, imported) {
  const {rejection, correction} = group.last, {previous, base} = rejection;
  const dir = groupFolder(config, previous.receipt, false), bytes = plain(path.join(dir, 'plan.json'));
  const prior = JSON.parse(bytes), revision = node.current_revision + (nodeAssignee(node) ? 0 : 1);
  const input = files(config, node.address);
  need(hash(bytes) === previous.digest && hash(plain(path.join(dir, 'receipt.json'))) === previous.receipt &&
    hash(plain(path.join(dir, 'gate.log'))) === prior.proof.logHash &&
    hash(read(input.bundle)) === correction.bundleHash, 'The replacement history or bundle changed');
  return requireImport(config, node, group, imported, input, revision, base, correction);
}

export function requireReviewedImport(config, node, group, imported, parent, workflow, readNode) {
  if (group.reviewed.tester?.kind === 'target_refresh') return confirmRefresh(config, node, parent, group, imported, checkedRun, workflow, readNode);
  const input = files(config, node.address), revision = node.current_revision + (nodeAssignee(node) ? 0 : 1);
  if (group.previous) checkReplacedImport(config, node, group, parent);
  if (group.reviewed.tester?.kind === 'review_loop') confirmLoop(config, node.address, group.reviewed.tester);
  else if (group.reviewed.tester && !group.reviewed.history && group.reviewed.tester.kind !== 'refresh_conflict') {
    const {name, manifestHash, bundleHash, reportHash} = group.reviewed.tester;
    const archive = path.join(input.dir, 'rejected', input.key, name);
    need(hash(read(path.join(archive, input.key + '.reserved-' + name + '.json'))) === manifestHash &&
      hash(read(path.join(archive, input.key + '.bundle'))) === bundleHash &&
      hash(read(path.join(input.dir, input.key + '.rejected-' + name + '.' + manifestHash + '.json'))) === reportHash,
    'The rejected kit archive or report changed');
  }
  need(hash(read(input.bundle)) === group.reviewed.bundleHash, 'The reviewed bundle changed');
  requireImport(config, node, group, imported, input, revision, group.reviewed.base, group.reviewed);
  if (group.reviewed.whole) return import('./whole-task-decision.mjs').then(m =>
    m.confirmWholeTask(config, node, parent, group, input, imported));
}

export function requireAdmissionImport(config, node, group, imported) {
  const input = files(config, node.address), revision = node.current_revision + (nodeAssignee(node) ? 0 : 1);
  need(hash(read(input.bundle)) === group.admission.bundleHash, 'The replacement bundle changed');
  return requireImport(config, node, group, imported, input, revision, group.base,
    {...group.admission, merged: group.admission.tree});
}

function requireImport(config, node, group, imported, input, revision, base, correction) {
  const expected = manifest(config, node, revision, base, correction);
  if (imported === undefined) {
    need(!input.reserved.length && equal(JSON.parse(read(input.open)), expected),
      'Expected the reviewed replacement for this claim');
    return;
  }
  need(imported?.phase === 'imported' && !exists(input.open) && input.reserved.length === 1,
    'Expected one imported replacement and no open manifest');
  const {artifact, name, repair, task} = checkedRun(config, node, group, imported, revision, expected);
  need(input.reserved[0] === input.key + '.reserved-' + name + '.json', 'Different replacement reservation');
  const raw = read(path.join(input.dir, input.reserved[0]));
  const record = JSON.parse(artifact('manual-fix.json'));
  need(equal(JSON.parse(raw), expected) &&
    record.schema === 1 && record.run === name && record.reserved === input.reserved[0] && record.task === task &&
    record.manifest_sha256 === hash(raw) && record.base === base && record.source_head === repair.head &&
    record.target_branch === repair.target && record.target === group.base && record.fix === correction.fix &&
    record.fix_tree === correction.tree && record.expected_tree === correction.merged &&
    hash(artifact('manual-fix.bundle')) === correction.bundleHash, 'The imported replacement changed');
}

function checkedRun(config, node, group, imported, revision, expected) {
  const {run, artifacts} = imported, claim = run.claim, task = node.address, id = claim.runId;
  const held = claim.tasks[0], repair = run.repairDelivery;
  need(config.laneRuntime === 'host' && run.config.laneRuntime === 'host' && run.workspace === config.workspace &&
    run.config.id === config.id && run.config.joppa.url === config.joppa.url && run.task === task &&
    node.document.present === true && node.revision === revision && claim.claimed === true && claim.workspace === config.workspace &&
    claim.assignee === laneAssignee(id) && nodeAssignee(node) === claim.assignee &&
    claim.tasks.length === 1 && held.address === task && held.revision === revision && held.digest === contractDigest(node) &&
    run.repository.id === expected.repository && run.deliveryBranch === expected.branch && run.recoveryBase === group.base &&
    repair.branch === expected.branch && repair.head === expected.source_head && repair.target === expected.target &&
    equal(repair.group, group) && equal(claim.ticket.integrationRepair, repair), 'Different replacement claim');
  const root = path.join(laneRunFolder(config.stateDir, config.id), 'runs', id);
  const native = path.dirname(artifacts), name = path.basename(native), control = run.hostStartup.control;
  const launch = JSON.parse(read(path.join(root, 'launch.json'), 0o077));
  need(run.config.stateDir === path.dirname(path.dirname(root)) && run.config.sourceRoot === config.sourceRoot &&
    equal(launch, run) && claim.address === task && claim.revision === revision && claim.digest === held.digest &&
    node.document.revision === revision && node.historical === false &&
    run.repository.path === taskRepositoryChoice(config, node.document.data, {required: true}).path &&
    path.dirname(control) === root && path.basename(control).startsWith('host-control-') &&
    run.runFolder === path.join(control, 'runs') && /^[\w-]+$/.test(name) &&
    artifacts === path.join(run.runFolder, name, 'artifacts') && fs.realpathSync(artifacts) === artifacts, 'Different replacement run');
  const artifact = file => read(path.join(artifacts, file));
  const {run_dir, joppa_url, excluded_tags, ...saved} = JSON.parse(artifact('claim.json'));
  need(run_dir === native && joppa_url === config.joppa.url && equal(saved, claim) &&
    equal(excluded_tags, run.config.joppa.excludeTags ?? []), 'Different imported claim');
  return {artifact, name, repair, task};
}

export function stopped(config, launch, node, saved, repair, changes, repo, parent = repair.group.last.parent, base = repair.group.base) {
  const raw = read(launch, 0o077), run = JSON.parse(raw), dir = path.dirname(launch), id = path.basename(dir);
  const {result, claim, discardCheckout: checkout, repairFailureRequest: request} = run;
  const task = node.address, revision = node.current_revision, held = claim.tasks[0];
  need(launch === path.join(config.stateDir, 'runs', id, 'launch.json') && run.task === task &&
    run.workspace === config.workspace && run.config.joppa.url === config.joppa.url &&
    run.config.laneRuntime === 'host' && run.config.stateDir === config.stateDir &&
    config.laneRuntime === 'host' && run.config.worktreeRoot === config.worktreeRoot &&
    equal(run.config.repairDelivery, config.repairDelivery) && equal(run.repairDelivery, repair) &&
    run.repository.path === repo.path && run.repository.id === repo.id && run.repository.targetBranch === repair.target &&
    run.recoveryBase === base && claim.runId === id && claim.claimed && claim.workspace === config.workspace &&
    claim.tasks.length === 1 && held.address === task && held.revision === revision - 1 &&
    held.digest === contractDigest(saved) && equal([held.parent.address, held.parent.revision], parent),
  'The rejected claim does not match the previous plan');
  const command = request.operations[0].command;
  need(request.request_id && request.operations.length === (changes.tags ? 1 : 3) && command.op === 'save_object' &&
    command.kind + ':' + command.id === task && command.revision === held.revision &&
    equal(command.data, {assignee: null, ...changes}) && run.repairFailureInfrastructure === false &&
    run.releaseConfirmed && result.finishedAt && result.status === 'failed' && result.code === 2 &&
    result.released && result.repairPending && !result.blocked && !result.held && !result.infrastructureFailure &&
    !result.infrastructureHeld && !result.publicationUncertain && !result.cleanupError &&
    equal(result.tasks, [{address: task, revision, status: 'pending'}]), 'Expected a confirmed code failure release');
  need(!alive(run.worker?.pid) && checkout.removed && checkout.path === run.hostCheckout.checkout && !exists(checkout.path) &&
    !exists(path.join(dir, 'worker.lock')) && path.dirname(run.hostStartup.control) === dir &&
    run.runFolder === path.join(run.hostStartup.control, 'runs') && hostWriterGone(run), 'The rejected worker is active');
  for (const other of liveRunDirectories(config.stateDir)) {
    const file = path.join(other, 'launch.json');
    if (other === dir || !exists(file)) continue;
    const entry = JSON.parse(plain(file));
    if (entry.task === task || entry.claim?.address === task ||
        [entry.tasks, entry.claim?.tasks].some(list => list?.some(t => t === task || t.address === task)))
      need(!alive(entry.worker?.pid) && entry.result?.finishedAt && !entry.result.held && !entry.result.publicationUncertain &&
        !exists(path.join(other, 'worker.lock')), 'Competing launch');
  }
  return {run, proof: {id, launch: hash(raw), request: request.request_id, contract: held.digest, parent: held.parent.digest}};
}

// A replacement can use the original parent only after a separate, exact reversal of its stop tag.
export async function reviewedStop(query, run, saved, policy, changes) {
  const {claim, repairFailureRequest: request} = run;
  const {address, revision, digest} = claim.tasks[0].parent;
  need(saved.document.parent === address && run.acStopRequired === true && request.workspace === run.workspace &&
    Number.isSafeInteger(revision) && revision > 0 && changes[policy.attemptField].count === policy.maxAttempts,
  'Missing exhausted parent claim');
  const at = r => query('joppa_objects', {address, revision: r, fields: CONTRACT_FIELDS});
  const before = await at(revision), stopped = await at(revision + 1);
  const current = await query('joppa_objects', {address, fields: stopFields});
  const tags = before.document.data.tags ?? [];
  need(Array.isArray(tags) && !tags.includes(policy.exhaustedTag) &&
    [before, stopped, current].every(parent => parent.address === address && parent.kind === 'ac' &&
      parent.document.present && !nodeAssignee(parent) && contractDigest(parent) === digest) &&
    before.document.revision === revision && stopped.document.revision === revision + 1 &&
    current.historical === false && [revision + 1, revision + 2].includes(current.current_revision),
  'Unexpected parent history');
  const expected = await addAcStops([], [repairStop(saved, policy, policy.maxAttempts)], claim.runId,
    () => ({...before, current_revision: revision, historical: false}));
  const [save] = expected;
  const held = {...before.document.data, tags: save.data.tags};
  const restored = current.current_revision === revision + 2;
  need(equal(request.operations.slice(1), expected.map(command => ({command}))) &&
    equal(stopped.document.data, held) &&
    equal({...current.document.data, tags: current.document.data.tags ?? []}, restored ? {...before.document.data, tags} : held),
  'Unconfirmed parent stop or recovery');
  return [address, current.current_revision];
}

export async function rejectionProof(settings, launch, node, prior, repo, reportHash, query) {
  const {config, policy} = settings, data = node.document.data, field = policy.attemptField;
  const task = node.address, previous = data.delivery.group_return, old = prior.last;
  need(old && !old.rejection && !prior.admission && prior.revision + 3 === node.current_revision &&
    !nodeAssignee(node) && !node.parent_changed && !node.blocked && data.infra_failures === old.infra &&
    repairAttempts(config, node) === policy.maxAttempts && !prior.changes.tags.includes(policy.exhaustedTag),
  'Expected the first exhausted release of the last member');
  const saved = structuredClone(node);
  saved.current_revision -= 2;
  Object.assign(saved.document.data, {tags: prior.changes.tags, [field]: old.attempt});
  const changes = failedRepairChanges(config, saved);
  if (data.tags?.includes(policy.exhaustedTag))
    changes.tags = [...new Set([...prior.changes.tags, policy.exhaustedTag])];
  const repair = repairEvidence(config, saved);
  need(equal(data.tags, changes.tags ?? prior.changes.tags) && equal(data[field], changes[field]) &&
    !exists(path.join(repair.evidence, 'infra-' + node.current_revision + '.json')), 'Unexpected release changes');
  const {run, proof} = stopped(config, launch, node, saved, repair, changes, repo);
  if (!changes.tags) proof.stopParent = await reviewedStop(query, run, saved, policy, changes);
  need(old.correction, 'Missing the previous correction');
  const {base, packet} = rejectedKit(config, saved, repair, run, proof, prior.base, reportHash, old.correction);
  const rejection = {...proof, previous, base, reportHash, packet: hash(packet), field, attempt: data[field]};
  return {repair, saved, rejection, packet, roots: run.claim.ticket.paths};
}

// archived names the run of a rejected kit that an approved return moved to the rejected archive.
export function rejectedKit(config, saved, repair, run, proof, target, reportHash, correction, archived) {
  const task = saved.address, {dir, key, reserved: live, open, bundle: liveBundle} = files(config, task);
  const folder = archived ? path.join(dir, 'rejected', key, archived) : dir;
  const reserved = archived ? [key + '.reserved-' + archived + '.json'] : live, bundle = path.join(folder, key + '.bundle');
  need(archived ? /^[\w-]+$/.test(archived) && !live.length && fs.realpathSync(folder) === folder :
    !exists(open) && live.length === 1 && bundle === liveBundle, 'Expected only the rejected reservation');
  const raw = read(path.join(folder, reserved[0])), original = JSON.parse(raw), base = original.base;
  const name = reserved[0].slice(key.length + '.reserved-'.length, -5), digest = hash(raw);
  const artifact = file => read(path.join(run.runFolder, name, 'artifacts', file));
  need(/^[\w-]+$/.test(name), 'Invalid rejected run name');
  const record = JSON.parse(artifact('manual-fix.json'));
  const keepPacket = Boolean(correction);
  correction ??= {fix: record.fix, tree: record.fix_tree, merged: record.expected_tree, bundleHash: original.bundle_sha256};
  need(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(base) &&
    equal(original, manifest(config, saved, saved.current_revision + 1, base, correction)), 'Rejected manifest changed');
  const report = read(path.join(dir, key + '.rejected-' + name + '.' + digest + '.json'));
  const json = file => JSON.parse(artifact(file + '.json'));
  const claim = json('claim'), origin = json('origin');
  const {candidate, reviews, feedback} = json('exchange'), bytes = artifact('manual-fix.bundle');
  need(claim.runId === proof.id && claim.assignee === run.claim.assignee && claim.workspace === config.workspace && claim.tasks.length === 1 &&
    claim.tasks[0].address === task && claim.tasks[0].revision === original.claim_revision &&
    claim.tasks[0].digest === proof.contract && equal(claim.ticket.integrationRepair, repair) &&
    hash(bytes) === correction.bundleHash && bytes.equals(read(bundle)) &&
    record.schema === 1 && record.run === name && record.reserved === reserved[0] && record.task === task &&
    record.manifest_sha256 === digest && record.base === base && record.source_head === repair.head &&
    record.target_branch === repair.target && record.target === target && record.fix === correction.fix &&
    record.fix_tree === correction.tree && record.expected_tree === correction.merged,
  'The rejected import differs from the approved correction');
  need(hash(report) === reportHash && equal(JSON.parse(report), {...record, candidate, reviews}) &&
    origin.node === 'reject_gate' && origin.signal === 'VERIFICATION_FAILED' &&
    feedback.node === 'expert_review_synthesis' && feedback.signal === 'REJECT' &&
    candidate.tree === record.expected_tree && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(candidate.head) &&
    equal(artifact('reviewed-tree.txt').toString().trim().split(/\s+/), [candidate.tree, candidate.head]) &&
    Object.values(reviews).some(r => r.verdict === 'REJECT' && r.tree === candidate.tree), 'Unconfirmed review rejection');
  const packet = keepPacket && JSON.stringify({manifest: raw.toString(), report: report.toString(), bundle: bytes.toString('base64')});
  return {base, packet, name, artifact, report, record, feedback, claim, correction, bytes};
}
