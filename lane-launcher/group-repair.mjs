// A compatibility return authorizes one member of a rejected group. It is not a branch failure.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {repositoryGit} from './publication-guard.mjs';
import {nodeAssignee} from './joppa-nodes.mjs';

export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const need = (condition, message) => {
  if (!condition) throw Object.assign(new Error('GROUP_RETURN: ' + message), {code: 'CANDIDATE_INVALID'});
};
export const plain = file => {
  need(fs.realpathSync(file) === file && fs.lstatSync(file).isFile(), 'Expected a regular evidence file');
  return fs.readFileSync(file);
};

export function groupFolder(config, receipt) {
  need(/^[a-f0-9]{64}$/.test(receipt), 'Invalid group receipt');
  const policy = config.repairDelivery;
  const root = path.resolve(policy.historyFolder || policy.runsFolder + '-history');
  need(root.startsWith(fs.realpathSync(config.sourceRoot) + path.sep) && fs.realpathSync(root) === root,
    'History must be a private directory under the source root');
  return path.join(root, 'group-returns', receipt);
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

export function groupEvidence(config, node, contract) {
  const {group_return: marker, ...delivery} = node.document.data.delivery;
  const folder = groupFolder(config, marker?.receipt);
  const bytes = plain(path.join(folder, 'plan.json'));
  need(hash(bytes) === marker.digest, 'Reviewed plan changed');
  const plan = JSON.parse(bytes);
  const expected = plan.revision + (nodeAssignee(node) ? 2 : 1);
  need(plan.workspace === config.workspace && plan.server === config.joppa.url &&
    plan.task === node.address && plan.repairContract === contract && plan.revision > 0 &&
    node.current_revision === expected && isDeepStrictEqual(delivery, plan.delivery) &&
    plan.proof.receiptHash === marker.receipt && hash(plain(path.join(folder, 'receipt.json'))) === marker.receipt &&
    hash(plain(path.join(folder, 'gate.log'))) === plan.proof.logHash,
  'The group return expired or no longer matches this Task');
  return {branch: delivery.branch, head: delivery.head, target: delivery.target, reason: 'GROUP_PREPUSH_FAILED',
    run: plan.run, evidence: config.laneRuntime === 'host' ? folder :
      path.join('/workspace', path.basename(config.sourceRoot), path.relative(config.sourceRoot, folder)),
    group: {base: plan.base, target: plan.target, pins: plan.pins, digest: marker.digest}};
}
