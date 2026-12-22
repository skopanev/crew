// Preview only an additive change after an exhausted, stopped repair.
import path from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {bytes, directory, need, sha} from './host-pressure.mjs';
import {digest, key64} from './tester-receipt.mjs';
import {repairAttempts, repairCandidate, repairContract, repairParentReady} from './repair-delivery.mjs';
import {taskRepositoryChoice} from './task-contract.mjs';
import {repositoryGit} from './publication-guard.mjs';
import {verifyPins} from './group-repair.mjs';
import {historyReader, originalRepair, stoppedHistory} from './stale-history.mjs';

async function addedTests(rt, adapter, manifest, task, parent, tags) {
  // Project only the tag change proved by the last retry. Keep all other checks.
  const projected = structuredClone(parent);
  projected.document.data.tags = tags;
  const readApi = (tool, args) => tool === 'joppa_objects' && args.address === parent.address &&
    Object.keys(args).length === 1 ? Promise.resolve(projected) : rt.readApi(tool, args);
  let stale = false;
  try { await adapter.fresh({...rt, readApi}, manifest, {stage: 'to_test'}); }
  catch (error) {
    if (error.code !== 'CANDIDATE_INVALID' ||
      error.message !== 'STALE_TEST_CONTRACT: Test membership or authored data changed') throw error;
    stale = true;
  }
  need(stale, 'The old candidate is still current');
  const tests = await adapter.testSnapshots(rt, [task.address], manifest.contexts, [parent.address]);
  const before = new Map(manifest.tests.map(t => [t.address, t.digest]));
  const added = tests.filter(t => !before.has(t.address));
  need(added.length && before.size === manifest.tests.length && new Set(tests.map(t => t.address)).size === tests.length &&
    same(tests.filter(t => before.has(t.address)), manifest.tests), 'Expected only new Tests');
  return {before: manifest.tests, after: tests, added: added.map(t => t.address)};
}

export async function stalePlan(rt, adapter, address, revision) {
  const sums = {}, read = historyReader(sums);
  const {config, dolber, nodes, readApi} = rt, {workspace, repairDelivery: policy} = dolber;
  const root = directory(path.join(config.state_dir, 'repairs')), stage = dolber.joppa.filter.data.stage;
  need(dolber.laneRuntime === 'host' && dolber.testerConfigFile === rt.configFile &&
    policy.evidenceFolders.includes(root) && root.startsWith(directory(dolber.sourceRoot) + path.sep) &&
    stage && stage !== 'to_test', 'Invalid repair configuration');
  const node = (address, revision) => readApi('joppa_objects', {address, ...(revision ? {revision} : {})});
  const task = await node(address), {data, parent: ac} = task.document, {tester, delivery} = data;
  need(task.address === address && task.kind === 'task' && task.current_revision === revision &&
    !nodes.nodeAssignee(task) && nodes.nodeStage(task) === 'to_test' && (nodes.nodePendingDelivery(task) || delivery?.state === 'repair') &&
    repairCandidate(dolber, task) && tester.state === 'stuck' && tester.lease === null && key64(tester.key) &&
    tester.reason === 'INFRA_RETRIES_EXHAUSTED' && tester.cause === 'CONNECTOR_EXIT', 'Different stopped Task');
  const {key} = tester, job = directory(path.join(config.state_dir, 'jobs', key));
  const {folder, manifest} = adapter.loadCandidate(rt, key);
  need(same(read(job, 'candidate.json'), manifest) && sums[path.join(job, 'candidate.json')] === tester.manifest_sha256 &&
    sha(bytes(path.join(folder, 'manifest.json'))) === tester.manifest_sha256, 'Different candidate manifest');
  const snapshot = manifest.claim.tasks[0];
  const claimed = await node(address, snapshot.revision);
  const {pin, repair} = originalRepair(rt, read, task, claimed, manifest);
  const parent = await node(ac), previous = await node(ac, snapshot.parent.revision);
  const tags = previous.document.data.tags ?? [];
  need(parent.address === ac && parent.kind === 'ac' && !nodes.nodeAssignee(parent) &&
    repairParentReady(dolber, parent) && previous.document.revision === snapshot.parent.revision &&
    rt.common.sameContext(previous, snapshot.parent, manifest.claim) &&
    same({...previous.document, revision: parent.current_revision, data: {...previous.document.data,
      tags: parent.document.data.tags}}, parent.document), 'Different acceptance parent');
  stoppedHistory(rt, read, job, manifest, task, parent, tags, adapter.stopProof);
  const tests = await addedTests(rt, adapter, manifest, task, parent, tags);
  const siblings = await readApi('joppa_objects', {parent: ac, depth: 1, kind: 'task',
    data: {tester: {state: 'stuck'}}, fields: ['revision']});
  need(siblings.total === 1 && siblings.items[0].address === address && siblings.items[0].revision === revision,
    'Another stopped Task can own the hold');
  for (const current of [task, parent]) {
    const row = await readApi('joppa_objects', {address: current.address, fields: ['revision', 'parent_changed']});
    need(row.revision === current.current_revision && row.parent_changed === false, 'Parent or revision changed');
  }
  const repo = taskRepositoryChoice(dolber, data, {required: true}), target = delivery.target;
  const base = (await repositoryGit(dolber, repo, ['ls-remote', '--refs', 'origin', 'refs/heads/' + target])).split('\t')[0];
  need(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(base), 'Missing target');
  const refs = {target, base, pins: [pin]};
  await verifyPins(dolber, repo, refs);
  const reason = 'STALE_TEST_CONTRACT. Require a new repair candidate and fresh checks.';
  const changes = [nodes.saveNode(task, {stage}, reason), nodes.saveNode(parent, {tags}, reason)];
  const projected = structuredClone(task);
  projected.document.data.stage = stage;
  need(repairContract(projected, policy) === repairContract(task, policy) &&
    repairContract(projected, policy) !== repairContract(claimed, policy), 'Unexpected repair contract');
  const proof = {workspace, address, revision, repository: repo.id, parent: ac, parentRevision: parent.current_revision,
    settings: digest({config, dolber}), refs, repair, delivery, tester, tags: data.tags, tests, sums, changes,
    attempts: repairAttempts(dolber, task), limit: policy.maxAttempts, contract: repairContract(task, policy)};
  return {root, proof, task, token: digest(proof)};
}
