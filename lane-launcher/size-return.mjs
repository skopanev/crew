// An explicit preview and atomic marker update for an already returned single delivery.
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual as equal} from 'node:util';
import {api} from './joppa-common.mjs';
import {closeJoppaClients} from './joppa-api.mjs';
import {nodeAssignee, nodeStage} from './joppa-nodes.mjs';
import {PARENT_DETAIL_FIELDS, requireCurrentParent} from './parent-state.mjs';
import {taskRepositoryChoice} from './task-contract.mjs';
import {repairAttempts, repairEvidence, terminalTester} from './repair-delivery.mjs';
import {applyReturn, prepareReturn, returnSettings} from './group-return.mjs';
import {groupFolder, hash, need, plain, verifyPins} from './group-repair.mjs';
import {repositoryGit} from './publication-guard.mjs';
import {checkSize} from './size-check.mjs';

async function inspect(file, task, revision, digest) {
  const settings = returnSettings(file);
  const {config, worker, lander, failed} = settings;
  const query = (tool, args) => api(config, worker, tool, {...args, workspace: config.workspace});
  for (const tool of ['joppa_tree', 'joppa_help']) await query(tool);
  const node = await query('joppa_objects', {address: task, fields: PARENT_DETAIL_FIELDS});
  const data = node.document.data, previous = data.delivery?.group_return;
  need(node.address === task && node.kind === 'task' && node.historical === false && node.document.present &&
    node.current_revision === revision && nodeAssignee(node) === null && nodeStage(node) === failed.stage &&
    data.delivery?.state === 'pending' && previous?.digest === digest &&
    (data.tester == null || data.tester.state === 'passed' && terminalTester(data.tester)),
  'Expected the exact unassigned size repair and previous plan digest');
  requireCurrentParent(node);
  const repair = repairEvidence(config, node);
  const folder = groupFolder(config, previous.receipt, false), bytes = plain(path.join(folder, 'plan.json'));
  const prior = JSON.parse(bytes), {pins, target} = prior;
  const selected = taskRepositoryChoice(config, data, {required: true});
  const repo = lander.repositories.find(item => item.id === selected.id);
  need(hash(bytes) === digest && repair.group.sizeRefusal && !prior.last && !prior.admission &&
    target === repair.target && repo?.targetBranch === target && repo.path === selected.path &&
    prior.guards.length === 2 && equal(prior.guards[0], [task, prior.revision]) &&
    prior.guards[1][0] === node.document.parent && Object.entries(prior.changes).every(([k, v]) => equal(data[k], v)) &&
    /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(prior.base), 'Expected the same size return, repository and repair state');
  const ref = 'refs/heads/' + target;
  const remote = await repositoryGit(config, repo, ['ls-remote', '--refs', 'origin', ref]);
  const base = remote.split('\t')[0];
  need(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(base) && remote === base + '\t' + ref && base !== prior.base,
    'Expected a new exact target head');
  await verifyPins(config, repo, {base, pins, target});
  const {log, proof, sizeRefusal, check} = await checkSize(repo, prior, base);
  const sizeRefresh = {previous, ...check, used: repairAttempts(config, node), limit: settings.policy.maxAttempts};
  const receipt = JSON.stringify({schema: 1, task, revision, target, base, pins, sizeRefresh, sizeRefusal,
    logHash: proof.logHash, configHash: settings.configHash, landerHash: settings.landerHash});
  proof.receiptHash = hash(receipt);
  const info = await prepareReturn(settings, {members: [node], task, run: prior.run, repo, proof, receipt, log,
    pins, checkedPins: pins, sizeRefusal, sizeRefresh, base, target});
  requireCurrentParent(info.parent);
  need(equal(info.plan.guards[1], prior.guards[1]) && equal(info.plan.changes, prior.changes) &&
    hash(plain(path.resolve(file))) === settings.landerHash && hash(plain(lander.repair_budget)) === settings.configHash &&
    equal(repairEvidence(config, node), repair), 'Parent, repair policy, prior evidence or configuration changed');
  return info;
}

export async function refreshSize(file, task, revision, digest, expected) {
  need(/^task:[A-Za-z0-9_-]+$/.test(task) && Number.isSafeInteger(revision) && revision > 0 &&
    /^[a-f0-9]{64}$/.test(digest), 'Use a Task address, revision and complete prior plan digest');
  const preview = () => inspect(file, task, revision, digest);
  const info = await preview();
  info.recheck = async () => need((await preview()).digest === info.digest, 'The size check or return changed');
  return applyReturn(info, expected);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [file, task, revision, prior, mode, digest, ...extra] = process.argv.slice(2);
    need(file && !extra.length && (mode === '--dry-run' && digest === undefined ||
      mode === '--apply' && /^[a-f0-9]{64}$/.test(digest ?? '')),
    'Use repair:size LANDER TASK REVISION PRIOR_DIGEST (--dry-run | --apply DIGEST)');
    console.log(JSON.stringify(await refreshSize(file, task, Number(revision), prior, digest), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 2; }
  finally { closeJoppaClients(); }
}
