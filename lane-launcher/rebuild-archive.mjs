// The archive is evidence of a refusal. It never grants permission to use a saved patch.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {hash, plain} from './group-repair.mjs';
import {repairSettings, repairContract, repairCandidate, terminalTester} from './repair-delivery.mjs';
import {taskRepositoryChoice} from './task-contract.mjs';

export const need = (ok, message) => {
  if (!ok) throw Object.assign(new Error('REBUILD: ' + message), {code: 'CANDIDATE_INVALID'});
};
export const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const oid = value => typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
export const text = value => typeof value === 'string' && value.trim().length > 0;
export const archiveRoot = policy => path.join(policy.historyFolder || policy.runsFolder + '-history', 'admission-returns');

function checked(file, expected) {
  const bytes = plain(file);
  need(digest(expected) && hash(bytes) === expected, 'Changed archive file ' + path.basename(file));
  return JSON.parse(bytes);
}

function decision(root, ref, config, address) {
  need(digest(ref?.receipt) && digest(ref.digest), 'Invalid archive reference');
  const dir = path.join(root, ref.receipt);
  const plan = checked(path.join(dir, 'plan.json'), ref.digest);
  const receipt = checked(path.join(dir, 'receipt.json'), ref.receipt);
  const recorded = checked(path.join(dir, 'decision.json'), plan.proof.logHash);
  const {original} = receipt, {admission, delivery} = plan;
  const {fix, tree, bundleHash, code, moduleHash} = admission;
  need(plan.schema === 1 && plan.workspace === config.workspace && plan.server === config.joppa.url &&
    plan.task === address && plan.proof.receiptHash === ref.receipt && original.address === address &&
    original.document.present === true && equal(original.document.data.delivery, delivery) &&
    original.document.data.commit === delivery.head && delivery.state === 'pending' &&
    equal(plan.pins, [{address, branch: delivery.branch, head: delivery.head}]) &&
    oid(plan.base) && plan.base === receipt.base && oid(fix) && oid(tree) && digest(bundleHash) &&
    equal(receipt.candidate, {fix, tree, bundleHash}) && equal(recorded, receipt.decision) &&
    recorded.allowed === false && recorded.task === address && recorded.revision === original.current_revision &&
    recorded.head === delivery.head && recorded.replacement === fix && text(code) && recorded.code === code &&
    digest(moduleHash) && recorded.moduleHash === moduleHash, 'Inconsistent admission decision');
  return {plan, original, recorded, receipt};
}

function rejection(folder, address, plan, repo, revision) {
  const stem = address.replace(':', '-');
  need(/^[\w-]+$/.test(stem) && path.isAbsolute(folder), 'Invalid review location');
  const matches = [];
  for (const name of fs.readdirSync(folder)) {
    if (!name.startsWith(stem + '.rejected-') || !name.endsWith('.json')) continue;
    const bytes = plain(path.join(folder, name)), row = JSON.parse(bytes);
    if (row.fix !== plan.admission.fix) continue;
    const {run, reserved, manifest_sha256: manifest} = row;
    need(row.schema === 1 && row.task === address && typeof run === 'string' && /^[\w-]+$/.test(run) &&
      name === stem + '.rejected-' + run + '.' + manifest + '.json' &&
      reserved === stem + '.reserved-' + run + '.json', 'Invalid rejection identity');
    const saved = checked(path.join(folder, reserved), manifest);
    const {head, branch, target} = plan.delivery, {fix, tree, bundleHash} = plan.admission;
    need(saved.schema === 1 && saved.task === address && saved.workspace === plan.workspace &&
      saved.repository === repo.id && saved.branch === branch && saved.source_head === head && saved.target === target &&
      saved.base === plan.base && saved.fix === fix && saved.tree === tree && saved.bundle_sha256 === bundleHash &&
      Number.isSafeInteger(saved.claim_revision) && saved.claim_revision > plan.revision && saved.claim_revision < revision &&
      row.source_head === head && row.base === plan.base && row.target === plan.base && row.target_branch === target &&
      row.fix_tree === tree && row.expected_tree === tree && row.candidate.tree === tree &&
      oid(row.candidate.head) && oid(row.repair_head), 'Reservation differs from the rejected candidate');
    const findings = [], seats = Object.keys(row.reviews).sort();
    for (const seat of seats) {
      const review = row.reviews[seat];
      need(text(seat) && review.tree === tree && Array.isArray(review.findings) &&
        review.verdict === (review.findings.length ? 'REJECT' : 'CLEAR'), 'Inconsistent review');
      for (const finding of review.findings) {
        need(text(finding.id) && text(finding.evidence) && text(finding.fix), 'Incomplete finding');
        findings.push({seat, finding});
      }
    }
    need(findings.length && new Set(findings.map(({seat, finding}) => JSON.stringify([seat, finding.id]))).size === findings.length,
      'Expected distinct rejection findings');
    matches.push({manifest, rejection: hash(bytes), run, seats, findings, candidate: row.candidate.head, repair: row.repair_head});
  }
  need(matches.length === 1, 'Expected one rejection with its reservation');
  return matches[0];
}

export function readRejection(config, node) {
  const policy = repairSettings(config), opts = policy?.rebuild;
  need(opts && node.document.present === true && Number.isSafeInteger(node.current_revision), 'Missing rebuild settings or Task');
  const {address, document: {data, parent}} = node, {tester, delivery} = data;
  const repo = taskRepositoryChoice(config, data, {required: true});
  need(repo && data.repository === repo.id && repairCandidate(config, node) && !data.assignee &&
    data.stage === config.joppa.filter.data.stage && !Object.hasOwn(delivery, 'group_return') &&
    delivery.head === data.commit && oid(data.commit) && delivery.target === repo.targetBranch &&
    tester?.state === 'passed' && terminalTester(tester) && [tester.key, tester.manifest_sha256, tester.result_sha256].every(digest),
  'Expected the original unassigned red delivery and terminal Tester record');
  const root = archiveRoot(policy), ref = delivery.admission_return;
  const {plan, original, receipt, recorded} = decision(root, ref, config, address);
  const {admission, revision} = plan, attempt = data[policy.attemptField];
  const before = original.document.data.implements, after = data.implements;
  const added = [];
  if (!equal(before, after)) {
    need(Array.isArray(before) && Array.isArray(after) && after.length > before.length &&
      new Set(after).size === after.length && after.every(text) &&
      equal(after.filter(id => before.includes(id)), before), 'Test links must be a strict extension');
    added.push(...after.filter(id => !before.includes(id)));
  }
  const comparable = added.length ? {...node, document: {...node.document, data: {...data, implements: before}}} : node;
  need(equal(delivery, {...plan.delivery, admission_return: ref}) && original.document.parent === parent &&
    equal(tester, original.document.data.tester) && data.priority === original.document.data.priority &&
    repairContract(original, policy) === plan.repairContract && repairContract(comparable, policy) === plan.repairContract &&
    digest(admission.scopeHash) && admission.config === opts.lander && plan.target === delivery.target &&
    Number.isSafeInteger(revision) && node.current_revision > revision && admission.limit === policy.maxAttempts &&
    Number.isSafeInteger(admission.used) && admission.used >= 0 && attempt?.count === admission.used + 1 &&
    attempt.count < policy.maxAttempts && attempt.branch === delivery.branch && attempt.head === delivery.head,
  'Source, contract or repair budget changed');
  const prior = [];
  let entry = {plan, receipt};
  while (entry.plan.admission.previous) {
    const {previous, previousLanderHash} = entry.plan.admission, saved = entry.receipt.previousNode;
    const earlier = decision(root, previous, config, address);
    need(saved.address === address && saved.current_revision === entry.plan.revision &&
      equal(saved.document.data.delivery, {...plan.delivery, admission_return: previous}) &&
      earlier.plan.revision < entry.plan.revision && earlier.plan.landerHash === (previousLanderHash ?? entry.plan.landerHash) &&
      equal(earlier.original, original) && earlier.plan.admission.code === admission.code, 'Broken refusal history');
    prior.push(earlier.plan.admission);
    entry = earlier;
  }
  need(entry.plan.revision === original.current_revision, 'Missing initial decision');
  const review = rejection(opts.rejections, address, plan, repo, node.current_revision);
  return {plan, original, recorded, prior, review, repo, added};
}
