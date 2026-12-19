// A compatibility return authorizes one member of a rejected group. It is not a branch failure.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {repositoryGit} from './publication-guard.mjs';
import {contractDigest} from './joppa-common.mjs';
import {nodeAssignee} from './joppa-nodes.mjs';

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
  const expected = [group.base, ...group.pins.map(pin => pin.head)];
  need(isDeepStrictEqual(output.split('\n').sort(), refs.map((ref, i) => expected[i] + '\t' + ref).sort()),
    'Target or participating branch changed');
}

// Only a confirmed infrastructure release can advance the exact pair of allowed revisions.
export function recordGroupRelease(run, claim, node, reply) {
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
  try { fs.writeFileSync(file, bytes, {mode: 0o600, flag: 'wx'}); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  need(plain(file).toString() === bytes, 'Different infrastructure release already recorded');
}

function confirmedRevision(config, node, folder, plan, marker) {
  const first = plan.revision + 1, open = node.current_revision - (nodeAssignee(node) ? 1 : 0);
  if (!Number.isSafeInteger(node.current_revision) || !Number.isSafeInteger(first)) return false;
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

export function groupEvidence(config, node, contract) {
  const {group_return, admission_return, ...delivery} = node.document.data.delivery;
  need(!Object.hasOwn(node.document.data.delivery, 'group_return') ||
    !Object.hasOwn(node.document.data.delivery, 'admission_return'), 'Ambiguous return evidence');
  const marker = admission_return ?? group_return;
  const folder = groupFolder(config, marker?.receipt, admission_return);
  const bytes = plain(path.join(folder, 'plan.json'));
  need(hash(bytes) === marker.digest, 'Reviewed plan changed');
  const plan = JSON.parse(bytes);
  const admission = plan.admission;
  need(Boolean(admission) === Boolean(admission_return) && plan.workspace === config.workspace && plan.server === config.joppa.url &&
    plan.task === node.address && plan.repairContract === contract && plan.revision > 0 &&
    confirmedRevision(config, node, folder, plan, marker) && isDeepStrictEqual(delivery, plan.delivery) &&
    plan.proof.receiptHash === marker.receipt && hash(plain(path.join(folder, 'receipt.json'))) === marker.receipt &&
    hash(plain(path.join(folder, admission ? 'decision.json' : 'gate.log'))) === plan.proof.logHash,
  'The group return expired or no longer matches this Task');
  return {branch: delivery.branch, head: delivery.head, target: delivery.target, reason: admission ? admission.code : 'GROUP_PREPUSH_FAILED',
    run: plan.run, evidence: config.laneRuntime === 'host' ? folder :
      path.join('/workspace', path.basename(config.sourceRoot), path.relative(config.sourceRoot, folder)),
    group: {base: plan.base, target: plan.target, pins: plan.pins, digest: marker.digest,
      ...(plan.last ? {last: plan.last} : {}),
      ...(admission ? {admission, receipt: marker.receipt} : {})}};
}
