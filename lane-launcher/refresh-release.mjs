// A failed setup can release a clean refresh before any correction or reviewer runs.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {laneAssignee} from './claim-files.mjs';
import {laneRunFolder} from './scope.mjs';
import {read} from './initial-evidence.mjs';
import {nodeAssignee} from './joppa-nodes.mjs';
import {contractDigest} from './joppa-common.mjs';
import {need, plain} from './group-repair.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const receiptAt = (folder, revision) => JSON.parse(plain(path.join(folder, 'infra-' + revision + '.json')));
const openRevision = node => node.current_revision - (nodeAssignee(node) ? 1 : 0);

export function refreshReleases(config, node, folder, plan, marker) {
  const first = plan.revision + 1, open = openRevision(node), data = node.document.data;
  if (first === open) return true;
  const count = data.infra_failures, steps = (open - first) / 2;
  if (plan.reviewed.tester?.kind !== 'target_refresh' || !Number.isSafeInteger(steps) || steps < 1 ||
      !Number.isSafeInteger(count) || count < steps || count >= 3 || plan.stage !== data.stage ||
      !equal(data.tags, [config.repairDelivery.redTag]) || !equal(plan.attempt, data[config.repairDelivery.attemptField]) ||
      plan.attempt?.count !== 2 || config.repairDelivery.maxAttempts !== 2) return false;
  const requests = new Set();
  for (let i = 0; i < steps; i++) {
    const released = open - i * 2;
    if (!fs.existsSync(path.join(folder, 'infra-' + released + '.json'))) return false;
    const saved = receiptAt(folder, released);
    if (!uuid.test(saved.request) || requests.has(saved.request) || !equal(saved, {task: node.address, digest: marker.digest,
      request: saved.request, claim: released - 1, released, contract: contractDigest(node),
      count: count - i, attempt: plan.attempt})) return false;
    requests.add(saved.request);
  }
  return true;
}

function failedSetup(config, owner, group, receipt) {
  const id = owner?.split(':').at(-1);
  need(uuid.test(id) && laneAssignee(id) === owner, 'Invalid historical refresh owner');
  const root = path.join(laneRunFolder(config.stateDir, config.id), 'runs', id);
  const launch = JSON.parse(read(path.join(root, 'launch.json'), 0o077));
  const {claim, result, repairFailureRequest: release, claimRequest: start} = launch;
  const {task, released, count, request, contract} = receipt, held = claim.tasks[0];
  const command = (batch, revision, data) => {
    const saved = batch.operations[0].command;
    return batch.workspace === config.workspace && batch.operations.length === 1 && saved.op === 'save_object' &&
      saved.kind + ':' + saved.id === task && saved.revision === revision && equal(saved.data, data);
  };
  need(launch.workspace === config.workspace && launch.config.joppa.url === config.joppa.url &&
    launch.config.id === config.id && launch.config.sourceRoot === config.sourceRoot && launch.task === task &&
    launch.taskRevision === released - 2 && launch.recoveryBase === group.base && launch.repairFailureInfrastructure === true &&
    launch.releaseConfirmed === true && claim.runId === id && claim.claimed === true && claim.assignee === owner &&
    claim.tasks.length === 1 && held.address === task && held.revision === released - 1 && held.digest === contract &&
    equal([held.parent.address, held.parent.revision], [group.reviewParent[0], group.reviewParent[1] + 1]) &&
    equal(launch.repairDelivery.group, group) && equal(claim.ticket.integrationRepair, launch.repairDelivery) &&
    uuid.test(start.request_id) && start.request_id !== request && command(start, released - 2, {assignee: owner}) &&
    release.request_id === request && command(release, released - 1,
      {assignee: null, stage: config.repairDelivery.parentStage, infra_failures: count}) &&
    result.status === 'failed' && result.code === 2 && result.finishedAt && result.released === true &&
    result.infrastructureFailure === true && result.infrastructureHeld === false && result.repairPending === true &&
    !result.held && !result.blocked && !result.cleanupError && !result.publicationUncertain &&
    equal(result.tasks, [{address: task, revision: released, status: 'pending'}]) &&
    !fs.existsSync(path.join(root, 'worker.lock')), 'Unconfirmed setup failure or changed release');

  const control = launch.hostStartup.control;
  need(path.dirname(control) === root && path.basename(control).startsWith('host-control-') &&
    launch.runFolder === path.join(control, 'runs') && fs.realpathSync(launch.runFolder) === launch.runFolder,
  'Different refresh run folder');
  const names = fs.readdirSync(launch.runFolder), name = names[0];
  need(names.length === 1 && /^[\w-]+$/.test(name), 'Expected one native run');
  const dir = path.join(launch.runFolder, name), art = path.join(dir, 'artifacts');
  const json = file => JSON.parse(plain(path.join(dir, file)));
  const journal = plain(path.join(dir, 'journal.jsonl')).toString().trim().split('\n').map(line => JSON.parse(line));
  const outcome = json('outcome.json'), origin = json('artifacts/origin.json');
  const {mergeHead, ...prepared} = json('artifacts/integration-repair-prepared.json');
  const {run_dir, joppa_url, excluded_tags, ...native} = json('artifacts/claim.json');
  need(run_dir === dir && joppa_url === config.joppa.url && equal(native, claim) &&
    equal(excluded_tags, launch.config.joppa.excludeTags ?? []) && equal(prepared, {...launch.repairDelivery, targetHead: group.base, conflicts: []}) &&
    /^[a-f0-9]{40}$/.test(mergeHead) && outcome.outcome === 'failed' && outcome.exit_code === 2 && outcome.steps === 3 &&
    name.endsWith('-' + outcome.run_id) && origin.node === 'create_worktree' && origin.signal === 'MANUAL_FIX_MISMATCH' &&
    equal(journal.map(row => [row.node, row.signal, row.next]), [['prepare', 'READY', 'create_worktree'],
      ['create_worktree', 'MANUAL_FIX_MISMATCH', 'notify_failure'], ['notify_failure', '__default__', '__exit_fail__']]) &&
    !fs.readdirSync(art).some(file => /^(manual-fix\.|tester-offer\.|reviewed-tree\.)/.test(file)),
  'The previous run advanced beyond refresh setup');
  const fixes = path.join(config.sourceRoot, '.medulla', 'manual-fixes'), key = task.replace(':', '-');
  if (fs.existsSync(fixes)) need(fs.realpathSync(fixes) === fixes && !fs.readdirSync(fixes).some(file =>
    file.startsWith(key + '.reserved-') || ['done', 'rejected'].some(state => file.startsWith(key + '.' + state + '-' + name + '.'))),
  'The previous refresh used a correction');
}

export async function confirmRefreshHistory(config, node, folder, group, first, at) {
  const open = openRevision(node);
  need(open >= first && (open - first) % 2 === 0 && open - first <= 4, 'Invalid refresh revision');
  const owners = new Set();
  for (let revision = open; revision > first; revision -= 2) {
    const receipt = receiptAt(folder, revision), before = await at(node.address, revision - 2);
    const held = await at(node.address, revision - 1), owner = nodeAssignee(held);
    const data = before.document.data, current = node.document.data;
    const unassigned = value => ({...value, assignee: null});
    need(!nodeAssignee(before) && owner && !owners.has(owner) && [before, held].every(row =>
      row.document.parent === node.document.parent && equal(row.relations, node.relations) &&
      contractDigest(row) === contractDigest(node)) && equal(held.document.data, {...data, assignee: owner}) &&
      equal(unassigned({...data, infra_failures: current.infra_failures}), unassigned(current)) &&
      (data.infra_failures ?? 0) + 1 === receipt.count, 'Unexpected Task history during refresh setup');
    owners.add(owner);
    failedSetup(config, owner, group, receipt);
  }
  return open + 1;
}
