// An operator can return one pending delivery after a reproducible head-specific refusal.
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual as equal} from 'node:util';
import {api} from './joppa-common.mjs';
import {closeJoppaClients} from './joppa-api.mjs';
import {nodeAssignee, nodeStage} from './joppa-nodes.mjs';
import {PARENT_DETAIL_FIELDS} from './parent-state.mjs';
import {repairAttempts, repairEvidence, terminalTester} from './repair-delivery.mjs';
import {taskRepositoryChoice} from './task-contract.mjs';
import {applyReturn, prepareReturn, returnSettings} from './group-return.mjs';
import {hash, need, plain} from './group-repair.mjs';
import {admissionScope, confirmAdmission, originalDecision, refusal} from './admission-repair.mjs';
import {repositoryGit} from './publication-guard.mjs';

async function correction(config, repo, head, base, fix, bundle) {
  const git = (...args) => repositoryGit(config, repo, ['--no-replace-objects', ...args]);
  const bundleHash = hash(plain(bundle));
  await git('bundle', 'verify', bundle);
  const refs = (await git('bundle', 'list-heads', bundle)).split('\n');
  need(refs.length === 1 && refs[0].startsWith(fix + ' refs/heads/') && fix !== head && fix !== base,
    'The bundle must identify one separate correction');
  for (const parent of [base, head]) await git('merge-base', '--is-ancestor', parent, fix);
  const tree = await git('rev-parse', '--verify', fix + '^{tree}');
  need(tree !== await git('rev-parse', head + '^{tree}') && tree !== await git('rev-parse', base + '^{tree}') &&
    hash(plain(bundle)) === bundleHash, 'The correction is empty or changed');
  return {fix, tree, bundleHash};
}

async function priorDecision(settings, file, node, repo, read, code, base, fix, digest, transition) {
  const {config, landerHash} = settings;
  const data = node.document.data, marker = data.delivery.admission_return;
  const excluded = config.joppa.filter.data_none?.['delivery.branch'];
  need(/^[a-f0-9]{64}$/.test(digest) && marker?.digest === digest &&
    Array.isArray(excluded) && excluded.includes(data.delivery.branch), 'Confirm the previous digest and exclude the delivery branch');
  const {group} = repairEvidence(config, node);
  const {plan, original, landerHash: replayed, previous} = transition ?
    await originalDecision(config, node, group, read, file, settings) : await confirmAdmission(config, node, group, read);
  need((transition || replayed === landerHash) && plan.admission.config === path.resolve(file) && plan.admission.code === code &&
    plan.admission.used === repairAttempts(config, node) && plan.admission.fix !== fix && plan.base !== base &&
    data.stage === settings.failed.stage && (data.hold ?? null) === (settings.failed.hold ?? null) &&
    Object.entries(plan.changes).every(([key, value]) => equal(data[key], value)),
  'Expected the same admission return, an advanced target and a new correction');
  await repositoryGit(config, repo, ['--no-replace-objects', 'merge-base', '--is-ancestor', plan.base, base]);
  return {original, moduleHash: plan.admission.moduleHash, previousLanderHash: plan.landerHash, ...(transition ? {previous} : {})};
}

export async function returnAdmission(file, task, revision, head, base, code, fix, bundle, expected, priorDigest, transition = false) {
  need(/^task:[A-Za-z0-9_-]+$/.test(task) && Number.isSafeInteger(revision) && revision > 0 &&
    [head, base, fix].every(value => /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value)), 'Use a Task, revision and complete Git IDs');
  const settings = returnSettings(file);
  const {config, lander, worker, policy} = settings;
  const read = (tool, args) => api(config, worker, tool, {...args, workspace: config.workspace});
  const node = await read('joppa_objects', {address: task, fields: PARENT_DETAIL_FIELDS});
  const data = node.document.data, delivery = data.delivery;
  need(node.address === task && node.kind === 'task' && node.historical === false && node.document.present &&
    node.current_revision === revision && !nodeAssignee(node) && delivery?.state === 'pending' &&
    !Object.hasOwn(delivery, 'group_return') &&
    (priorDigest !== undefined || !data.hold && nodeStage(node) === config.pendingDeliveryData.stage &&
      !Object.hasOwn(delivery, 'admission_return')) &&
    delivery.head === head && data.commit === head &&
    (data.tester == null || data.tester.state === 'passed' && terminalTester(data.tester)),
  'Expected the original pending delivery or an explicit refresh of its admission return');
  const repo = taskRepositoryChoice(config, data, {required: true});
  need(repo?.targetBranch === delivery.target && lander.repositories.some(item => item.id === repo.id &&
    item.path === repo.path && item.targetBranch === delivery.target), 'The delivery repository or target changed');
  const refresh = priorDigest !== undefined;
  need(!transition || refresh, 'A transition replaces an existing admission return');
  const source = () => refresh ? priorDecision(settings, file, node, repo, read, code, base, fix, priorDigest, transition) : {original: node};
  const prior = await source(), {original} = prior;
  const verify = () => correction(config, repo, head, base, fix, path.resolve(bundle));
  const candidate = await verify();
  const decision = await refusal(lander, original, read, code, fix, prior.previous);
  need(hash(plain(path.resolve(file))) === settings.landerHash && hash(plain(lander.repair_budget)) === settings.configHash,
    'The admission or dispatcher configuration changed');
  need(!refresh || decision.moduleHash === (transition ? prior.previous.moduleHash : prior.moduleHash), 'The previous admission module changed');
  const log = JSON.stringify(decision);
  const admission = {config: path.resolve(file), code, moduleHash: decision.moduleHash, ...candidate,
    priority: data.priority, used: repairAttempts(config, node), limit: policy.maxAttempts};
  admission.scopeHash = admissionScope(lander);
  if (refresh) {
    admission.previous = delivery.admission_return;
    admission.previousLanderHash = prior.previousLanderHash;
    if (transition) admission.transition = {moduleHash: prior.moduleHash, settings: 'unreproduced'};
  }
  const receipt = JSON.stringify({original, decision, base, candidate, ...(refresh ? {previousNode: node} : {}),
    ...(transition ? {previousDecision: prior.previous} : {})});
  const proof = {receiptHash: hash(receipt), logHash: hash(log)};
  const pins = [{address: task, branch: delivery.branch, head}];
  const info = await prepareReturn(settings, {members: [node], task, run: 'admission-' + proof.receiptHash,
    repo, proof, receipt, log, pins, base, target: delivery.target, admission});
  info.recheck = async () => {
    need(hash(plain(admission.config)) === settings.landerHash && hash(plain(lander.repair_budget)) === settings.configHash &&
      equal(prior, await source()) && equal(candidate, await verify()) && equal(decision, await refusal(lander, original, read, code, fix, decision)),
    'The admission decision, configuration or correction changed');
  };
  return applyReturn(info, expected);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [file, task, revision, head, base, code, fix, bundle, ...args] = process.argv.slice(2);
    const refresh = ['--refresh', '--transition'].includes(args[0]);
    const [mode, digest, ...extra] = args.slice(refresh ? 2 : 0);
    need(bundle && (!refresh || /^[a-f0-9]{64}$/.test(args[1])) && !extra.length &&
      (mode === '--dry-run' && digest === undefined || mode === '--apply' && /^[a-f0-9]{64}$/.test(digest ?? '')),
      'Use repair:admission LANDER.json TASK REVISION HEAD BASE REASON FIX BUNDLE [--refresh | --transition PRIOR_DIGEST] (--dry-run | --apply DIGEST)');
    console.log(JSON.stringify(await returnAdmission(file, task, Number(revision), head, base, code, fix, bundle, digest,
      refresh ? args[1] : undefined, args[0] === '--transition'), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 2; }
  finally { closeJoppaClients(); }
}
