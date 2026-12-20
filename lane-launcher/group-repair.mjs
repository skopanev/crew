// A compatibility return authorizes one member of a rejected group. It is not a branch failure.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {repositoryGit} from './publication-guard.mjs';
import {contractDigest} from './joppa-common.mjs';
import {nodeAssignee} from './joppa-nodes.mjs';
import {checkPrevious} from './return-replacement.mjs';

export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const need = (condition, message) => {
  if (!condition) throw Object.assign(new Error('GROUP_RETURN: ' + message), {code: 'CANDIDATE_INVALID'});
};
export const plain = file => {
  need(fs.realpathSync(file) === file && fs.lstatSync(file).isFile(), 'Expected a regular evidence file');
  return fs.readFileSync(file);
};

export function groupFolder(config, receipt, admission) {
  need(/^[a-f0-9]{64}$/.test(receipt), 'Invalid group receipt');
  const policy = config.repairDelivery;
  const root = path.resolve(policy.historyFolder || policy.runsFolder + '-history');
  need(root.startsWith(fs.realpathSync(config.sourceRoot) + path.sep) && fs.realpathSync(root) === root,
    'History must be a private directory under the source root');
  return path.join(root, admission ? 'admission-returns' : 'group-returns', receipt);
}

export async function verifyPins(config, repo, group) {
  const names = [group.target, ...group.pins.map(pin => pin.branch)];
  need(new Set(names).size === names.length && names.every(name => typeof name === 'string' &&
    name.length && !/[\s*?\[\]\\]/.test(name)), 'Ambiguous or shared delivery branch');
  const refs = names.map(name => 'refs/heads/' + name);
  const output = await repositoryGit(config, repo, ['ls-remote', '--refs', 'origin', ...refs]);
  // A failed Tester branch exists only in its private bundle. Check its absence on origin.
  if (group.reviewed?.tester) {
    need(group.pins.length === 1 && names[1] === 'ticket-' + group.reviewed.tester.sourceRun, 'Wrong Tester branch');
    refs.pop();
  }
  const expected = [group.base, ...group.pins.map(pin => pin.head)];
  need(isDeepStrictEqual(output.split('\n').sort(), refs.map((ref, i) => expected[i] + '\t' + ref).sort()),
    'Target or participating branch changed');
}

// Only a confirmed infrastructure release can advance the exact pair of allowed revisions.
export function groupReleaseRecord(run, claim, node, reply) {
  const {group_return, admission_return} = node.document.data.delivery;
  const marker = admission_return ?? group_return;
  const request = run.repairFailureRequest;
  const command = request.operations[0].command;
  const saved = reply.results[0].object, revision = node.current_revision;
  need(run.repairFailureInfrastructure === true && marker?.digest === run.repairDelivery.group.digest &&
    claim.address === node.address && claim.revision === command.revision && revision === claim.revision + 1 &&
    saved.address === claim.address && saved.revision === revision && command.data.assignee === null &&
    claim.digest === contractDigest(node) && !nodeAssignee(node), 'Unconfirmed infrastructure release');
  const folder = groupFolder(run.config, marker.receipt, admission_return);
  need(fs.realpathSync(folder) === folder && hash(plain(path.join(folder, 'plan.json'))) === marker.digest,
    'The approved plan is unavailable');
  const file = path.join(folder, 'infra-' + revision + '.json');
  const bytes = JSON.stringify({task: claim.address, digest: marker.digest, request: request.request_id,
    claim: claim.revision, released: revision, contract: claim.digest,
    count: command.data.infra_failures, attempt: node.document.data[run.config.repairDelivery.attemptField]});
  return {file, bytes};
}

export function recordGroupRelease(run, claim, node, reply) {
  const {file, bytes} = groupReleaseRecord(run, claim, node, reply);
  try { fs.writeFileSync(file, bytes, {mode: 0o600, flag: 'wx'}); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  need(plain(file).toString() === bytes, 'Different infrastructure release already recorded');
}

function confirmedRevision(config, node, folder, plan, marker) {
  const first = plan.revision + 1, open = node.current_revision - (nodeAssignee(node) ? 1 : 0);
  if (!Number.isSafeInteger(node.current_revision) || !Number.isSafeInteger(first)) return false;
  if (plan.reviewed) return open === first;
  if (open === first && !plan.last) return true;
  const data = node.document.data, contract = contractDigest(node);
  let count = data.infra_failures;
  if (!Number.isSafeInteger(count) || count < 1 || open < first || (open - first) % 2 !== 0 ||
      data.stage !== plan.changes.stage || !isDeepStrictEqual(data.tags, plan.changes.tags)) return false;
  for (let revision = open; revision > first; revision -= 2) {
    const file = path.join(folder, 'infra-' + revision + '.json');
    if (!fs.existsSync(file)) return false;
    const saved = JSON.parse(plain(file));
    if (saved.task !== node.address || saved.digest !== marker.digest || !saved.request ||
        saved.claim !== revision - 1 || saved.released !== revision || saved.contract !== contract ||
        count < 1 || saved.count !== count ||
        !isDeepStrictEqual(saved.attempt, data[config.repairDelivery.attemptField])) return false;
    count--;
  }
  return !plan.last || count === plan.last.infra;
}

// Follow each refresh to the first approved refusal. A new receipt cannot replace missing history.
function checkSizeHistory(config, plan) {
  while (plan.sizeRefresh) {
    const {previous, tree} = plan.sizeRefresh;
    const folder = groupFolder(config, previous.receipt, false);
    const bytes = plain(path.join(folder, 'plan.json')), prior = JSON.parse(bytes);
    need(plan.sizeRefusal && !plan.admission && !plan.last && tree === plan.proof.tree &&
      isDeepStrictEqual(plan.checkedPins, plan.pins) && prior.sizeRefusal && !prior.admission && !prior.last &&
      prior.revision < plan.revision && prior.base !== plan.base && hash(bytes) === previous.digest &&
      prior.proof.receiptHash === previous.receipt && hash(plain(path.join(folder, 'receipt.json'))) === previous.receipt &&
      hash(plain(path.join(folder, 'gate.log'))) === prior.proof.logHash &&
      ['delivery', 'pins', 'task', 'target', 'repairContract', 'workspace', 'server'].every(key =>
        isDeepStrictEqual(plan[key], prior[key])), 'The original size return or its evidence changed');
    plan = prior;
  }
}

// A claim must identify one import path. A malformed marker must never fall back to ordinary work.
export function importRoute(group) {
  const admission = group?.admission, last = group?.last;
  const routes = [[group, 'reviewed'], [last, 'rejection'], [admission, 'sizeRejection'], [admission, 'reviewRejection']]
    .filter(([owner, key]) => owner && Object.hasOwn(owner, key));
  if (!routes.length) return false;
  const [[owner, key]] = routes, value = owner[key];
  need(routes.length === 1 && (owner === admission ? !last && typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) :
    !admission && (owner === last || !last) && value && typeof value === 'object' && !Array.isArray(value)),
  'Invalid or ambiguous import evidence');
  return true;
}

export function testerSource(config, delivery, evidence) {
  need(config.repairDelivery.evidenceFolders.some(root => path.join(root, delivery.run, 'artifacts') === evidence) &&
    evidence.startsWith(fs.realpathSync(config.sourceRoot) + path.sep) &&
    delivery.log === path.join(evidence, 'gate.log') && delivery.receipt === path.join(evidence, 'receipt.json'),
  'The Tester evidence directory changed');
  const file = name => plain(path.join(evidence, name));
  const receipt = file('receipt.json'), gate = JSON.parse(receipt), failed = gate.checks.at(-1);
  const input = file('input.json'), state = file('lander.json');
  need(JSON.parse(input).source === 'tester' && JSON.parse(state).source === 'tester' &&
    gate.base === delivery.head && failed.command === delivery.command && failed.exit_code === delivery.exit_code &&
    failed.sha256 === hash(file('gate.log')),
  'Different Tester failure');
  return {evidence, sourceRun: delivery.run, sourceHash: hash(file('source.bundle')), sourceTree: gate.tree,
    receiptHash: hash(receipt), inputHash: hash(input), stateHash: hash(state)};
}

export function groupEvidence(config, node, contract) {
  const {group_return, admission_return, ...delivery} = node.document.data.delivery;
  need(!Object.hasOwn(node.document.data.delivery, 'group_return') ||
    !Object.hasOwn(node.document.data.delivery, 'admission_return'), 'Ambiguous return evidence');
  const marker = admission_return ?? group_return;
  const folder = groupFolder(config, marker?.receipt, admission_return);
  const bytes = plain(path.join(folder, 'plan.json'));
  need(hash(bytes) === marker.digest, 'Reviewed plan changed');
  const plan = JSON.parse(bytes);
  importRoute(plan);
  const admission = plan.admission, policy = config.repairDelivery;
  need((marker.reviewed === true) === Boolean(plan.reviewed), 'Inconsistent manual review marker');
  const tester = plan.reviewed?.tester;
  if (plan.reviewed) {
    const data = node.document.data, refresh = tester?.kind === 'target_refresh', conflict = tester?.kind === 'refresh_conflict';
    const pins = JSON.parse(plain(path.join(folder, 'receipt.json')));
    need(refresh === (pins.kind === 'target_refresh') && conflict === (pins.kind === 'refresh_conflict') &&
      Object.hasOwn(plan, 'previous') === Object.hasOwn(pins, 'previous_return') && (!conflict || Boolean(plan.previous)),
    'Inconsistent target refresh marker');
    if (plan.previous) {
      need(pins.previous_return === plan.previous.digest && pins.task_revision === plan.revision, 'Different replaced return');
      checkPrevious(config, plan);
    }
    if (refresh) {
      need(pins.task_revision === plan.revision && !plan.proof.bodyReview &&
        pins.tester_key === data.tester.key && tester.key === pins.tester_key && tester.sourceHash === pins.source_sha256 &&
        /^[a-f0-9]{64}$/.test(tester.proofHash) && /^ticket-tester-[\w-]+$/.test(plan.attempt.branch) &&
        isDeepStrictEqual(plan.reviewed, {base: plan.base, merged: pins.expected_tree, tester}) &&
        isDeepStrictEqual(tester, {kind: 'target_refresh', key: pins.tester_key, proofHash: tester.proofHash,
          reason: tester.reason, parentTags: tester.parentTags, ...testerSource(config, delivery, tester.evidence)}),
      'Different target refresh or Tester key');
    }
    if (Object.hasOwn(plan.reviewed, 'tester')) {
      need(tester && data.tester?.state === 'failed' && delivery.state === 'repair' && delivery.source === 'tester' &&
        delivery.run === 'tester-' + data.tester.lease?.token && delivery.branch === 'ticket-' + delivery.run &&
        delivery.head === plan.attempt.head && policy.maxAttempts === 2 && (refresh || conflict ? tester.sourceRun : tester.run) === plan.run &&
        (refresh || conflict || !Object.hasOwn(tester, 'kind') || tester.kind === 'review_loop' && tester.reviewHash === plan.proof.logHash &&
          !tester.manifestHash && !tester.bundleHash && !tester.rejectedFixTree) &&
        (refresh || isDeepStrictEqual(tester, {...tester, ...testerSource(config, delivery, tester.evidence)})),
      'The failed Tester delivery or original evidence changed');
    } else need(data.tester?.state === 'passed' && delivery.state === 'pending', 'Expected a passed Tester delivery');
    need(!admission && !plan.last && !plan.sizeRefusal && !plan.sizeRefresh && config.laneRuntime === 'host' &&
      config.deferredOutcome?.module && config.deferredOutcome.artifact === 'tester-offer.json' &&
      isDeepStrictEqual(marker, {digest: hash(bytes), receipt: plan.proof.receiptHash, reviewed: true}) &&
      isDeepStrictEqual(plan.pins, [{address: node.address, head: delivery.head, branch: delivery.branch}]) &&
      plan.target === delivery.target && plan.guards[1][0] === node.document.parent && plan.stage === data.stage &&
      isDeepStrictEqual(data.tags, [policy.redTag]) &&
      (refresh || conflict || plan.attempt?.branch === delivery.branch) && plan.attempt.count === policy.maxAttempts &&
      isDeepStrictEqual(data[policy.attemptField], plan.attempt), 'The reviewed conflict, budget or Tester handoff changed');
  }
  if (plan.sizeRefresh) {
    checkSizeHistory(config, plan);
    const policy = config.repairDelivery;
    need(plan.sizeRefresh.limit === policy.maxAttempts &&
      plan.sizeRefresh.used === (node.document.data[policy.attemptField]?.count ?? 0),
    'The size repair budget changed');
  }
  if (plan.sizeRefusal) need(config.deferredOutcome?.module && config.deferredOutcome.artifact === 'tester-offer.json' &&
    plan.pins.length === 1 && plan.pins[0].address === node.address && plan.pins[0].head === delivery.head &&
    plan.pins[0].branch === delivery.branch && plan.proof.base === plan.base && plan.proof.early === true &&
    plan.sizeRefusal.length && plan.sizeRefusal.every(row => row.base === plan.base && row.proofBase === plan.base &&
      isDeepStrictEqual(row.contributors, [delivery.head])) &&
    plan.checkedPins.some(pin => isDeepStrictEqual(pin, plan.pins[0])) &&
    isDeepStrictEqual(plan.proof.heads, plan.checkedPins.map(pin => pin.head).sort()), 'The single delivery or its Tester handoff changed');
  need(Boolean(admission) === Boolean(admission_return) && plan.workspace === config.workspace && plan.server === config.joppa.url &&
    plan.task === node.address && plan.repairContract === contract && plan.revision > 0 &&
    confirmedRevision(config, node, folder, plan, marker) && isDeepStrictEqual(delivery, plan.delivery) &&
    plan.proof.receiptHash === marker.receipt && hash(plain(path.join(folder, 'receipt.json'))) === marker.receipt &&
    hash(plain(path.join(folder, admission ? 'decision.json' : 'gate.log'))) === plan.proof.logHash,
  'The group return expired or no longer matches this Task');
  return {branch: delivery.branch, head: delivery.head, target: delivery.target,
    reason: tester ? tester.reason : plan.reviewed ? 'MERGE_CONFLICT' : admission ? admission.code : 'GROUP_PREPUSH_FAILED',
    run: tester ? delivery.run : plan.run,
    evidence: tester ? tester.evidence : config.laneRuntime === 'host' ? folder :
      path.join('/workspace', path.basename(config.sourceRoot), path.relative(config.sourceRoot, folder)),
    group: {base: plan.base, target: plan.target, pins: plan.pins, digest: marker.digest,
      ...(plan.reviewed ? {reviewed: plan.reviewed, attempt: plan.attempt, reviewParent: plan.guards[1],
        parentDigest: plan.parentDigest} : {}),
      ...(plan.previous ? {previous: plan.previous} : {}),
      ...(plan.sizeRefusal ? {sizeRefusal: true} : {}),
      ...(plan.sizeRefresh ? {sizeParent: plan.guards[1]} : {}),
      ...(plan.last ? {last: plan.last} : {}),
      ...(admission ? {admission, receipt: marker.receipt} : {})}};
}

export async function confirmLast(config, node, group, query) {
  const {last, pins, target} = group, {parent, archived, previous} = last;
  const folder = groupFolder(config, previous.receipt, false);
  const bytes = plain(path.join(folder, 'plan.json')), prior = JSON.parse(bytes);
  need(hash(bytes) === previous.digest && !prior.last && !prior.admission && prior.task === node.address &&
    isDeepStrictEqual(prior.pins, pins) && prior.target === target && prior.base !== group.base &&
    hash(plain(path.join(folder, 'receipt.json'))) === previous.receipt &&
    hash(plain(path.join(folder, 'gate.log'))) === prior.proof.logHash &&
    hash(plain(path.join(folder, 'infra-' + last.revision + '.json'))) === last.release,
  'The original group history changed');
  const data = node.document.data, selected = pins.find(p => p.address === node.address);
  need(pins.length === 7 && archived.length === 6 && new Set(pins.map(p => p.address)).size === 7 &&
    selected?.head === data.delivery.head && selected.branch === data.delivery.branch &&
    parent[0] === node.document.parent && isDeepStrictEqual(data[config.repairDelivery.attemptField], last.attempt) &&
    config.repairDelivery.maxAttempts === last.limit,
  'The selected delivery, repair budget or attempt count changed');
  const result = await query('joppa_objects', {address: [...archived, parent].map(([id]) => id).join(','),
    all_versions: true, fields: ['revision', 'archived', 'parent_changed', 'stage', 'assignee', 'delivery', 'commit']});
  need(result.items.length === 7 && !result.next_cursor, 'Incomplete group read');
  for (const [address, revision] of [...archived, parent]) {
    const row = result.items.find(item => item.address === address);
    need(row?.revision === revision && !row.assignee && row.parent_changed === false, 'Group revision or owner changed');
    if (address === parent[0]) {
      need(!row.archived && row.stage === config.repairDelivery.parentStage, 'The parent changed');
      continue;
    }
    const pin = pins.find(p => p.address === address);
    need(pin && pin !== selected && row.archived === true && row.stage === 'done' && row.commit === pin.head &&
      row.delivery?.target === target && row.delivery.branch === pin.branch && row.delivery.head === pin.head,
    'An archived delivery changed');
  }
}
