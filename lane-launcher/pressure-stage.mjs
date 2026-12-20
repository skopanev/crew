import {confirmedHold, contextExcluded} from './confirmed-hold.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {fileURLToPath} from 'node:url';
import {configFrom} from './launcher-config.mjs';
import {claimReads} from './dependencies.mjs';
import {api, contextDigest, executionId} from './joppa-common.mjs';
import {closeJoppaClients} from './joppa-api.mjs';
import {excludedNodeTag, nodeAssignee} from './joppa-nodes.mjs';
import {taskRepositoryChoice} from './task-contract.mjs';
import {overtimeContexts} from './overtime-policy.mjs';
import {pressureHistory, transferredHold} from './pressure-transfer.mjs';
import {previewPressureImport} from './pressure-import.mjs';
import {bytes, directory, exists, json, need, once, sha} from './host-pressure.mjs';
import {pressureDirectory, verifyTarget, checkCompetingWork, taskIdentity} from './pressure-input.mjs';

function checkGuard(run) {
  const root = directory(run.hostStartup.control);
  const receipts = fs.readdirSync(root).filter(name => /^invocation-[a-f0-9-]{36}\.json$/.test(name));
  need(receipts.some(name => {
    const row = json(path.join(root, name));
    if (row.code !== 10 || row.signal != null || !row.verified || path.dirname(row.receipt) !== root) return false;
    const raw = bytes(row.receipt), guard = JSON.parse(raw);
    return sha(raw) === row.sha256 && guard.outcome === 'limit_stopped' && guard.stop_confirmed === true &&
      guard.fail_closed === false && !guard.survivors_unknown && equal(guard.survivors, []) &&
      ['HOST_PRESSURE:host-pressure', 'HOST_PRESSURE:host-pressure.fd'].includes(guard.reason);
  }), 'no verified pressure stop');
}

async function current(config, run, repository, tag, target) {
  const claim = run.claim, worker = config.joppa.workers[0];
  const read = (tool, args) => api(config, worker, tool, {workspace: config.workspace, ...args});
  const {object, dependencies} = claimReads(read, [...claim.tasks, ...claim.contexts], ['parent_changed', 'blocked', 'comments']);
  const task = await object(run.task), data = task.document.data;
  const saved = run.blockRequest.operations.map(row => row.command).find(cmd =>
    cmd.op === 'save_object' && cmd.kind + ':' + cmd.id === run.task);
  const moved = run.blockRequest.operations.length === 1 && !run.acStopRequired &&
    saved?.revision + 2 === task.current_revision;
  need(task.address === run.task && task.parent_changed === false && task.blocked !== true &&
    saved?.data.assignee === null &&
    (moved || saved.revision + 1 === task.current_revision) && data.infra_failures === saved.data.infra_failures &&
    data.stage === saved.data.stage && !data.delivery && !data.commit && !data.tester &&
    !excludedNodeTag(task, config.joppa.excludeTags.filter(name => name !== tag)) &&
    taskRepositoryChoice(config, data, {required: true}).id === repository.id, 'hold or repository changed');
  need(claim.contexts.some(row => row.address === task.document.parent), 'missing parent contract');
  const parent = await object(task.document.parent);
  const history = moved ? await pressureHistory(run, task, parent, read) : undefined;
  const hold = moved ? transferredHold(run, task, tag, history) : await confirmedHold(run, task, parent, tag, read);
  const contexts = [];
  for (const context of claim.contexts) {
    const node = await object(context.address);
    need(node.address === context.address && node.historical === false && node.document?.present &&
      !nodeAssignee(node) && node.parent_changed !== true && node.blocked !== true &&
      !contextExcluded(node, config, hold, tag) && contextDigest(node, context) === context.digest,
    'context changed or unavailable: ' + context.address);
    contexts.push(context);
  }
  need((await dependencies(task.address)).ready, 'dependency not ready');
  await verifyTarget(config, repository, target);
  return {task, contexts, hold, history};
}

// Prepare a local input only. The operator controls the separate release of the infrastructure tag.
export async function pressureImport(launch, file, expected, approval) {
  const raw = bytes(file), config = configFrom(file, process.env, {dryRun: true, bytes: raw});
  const run = json(launch), tag = config.infrastructureHoldTag || 'infra-hold';
  need(config.laneRuntime === 'host' && config.discardFailedWorktree === true && config.joppa.excludeTags.includes(tag) &&
    run.config.infrastructureHoldTag === config.infrastructureHoldTag && run.failureInfrastructure === true &&
    !run.repairDelivery && !run.pendingDeliveryRequest && !run.completionRequest && !run.deferredOutcome &&
    !run.result.handoffPending && run.result.finishedAt && !run.retained &&
    run.discardCheckout.path === path.join(config.worktreeRoot, executionId(run.task)), 'expected a released source-only host hold');
  const repository = config.repositories.find(item => item.id === run.repository.id);
  const final = pressureDirectory(config, run.task);
  need(!exists(final), 'pressure input already reserved');
  checkGuard(run);
  checkCompetingWork(config, run.task);
  const {task, contexts, hold, history} = await current(config, run, repository, tag, expected.target);
  const result = previewPressureImport({config, task, contexts, repository, launch, expected, history, strict: true});
  const plan = {...result.plan, config: sha(raw), tag, identity: taskIdentity(task, tag), ...(hold && {hold})};
  const digest = sha(JSON.stringify(plan));
  const latest = await current(config, run, repository, tag, expected.target);
  checkCompetingWork(config, run.task);
  need(equal(hold, latest.hold) && latest.task.current_revision === plan.revision && taskIdentity(latest.task, tag) === plan.identity &&
    sha(bytes(file)) === plan.config && sha(bytes(launch)) === plan.launch, 'inputs changed during preview');
  checkGuard(run);
  if (!approval) return {...result, plan, digest};
  need(approval === digest && !exists(final), 'review the current preview digest');
  const folders = fs.readdirSync(run.runFolder).filter(name => exists(path.join(run.runFolder, name, 'artifacts')));
  need(folders.length === 1, 'ambiguous source');
  const patch = bytes(path.join(run.runFolder, folders[0], 'artifacts', 'recovery.patch'));
  need(sha(patch) === plan.sha256, 'source changed');
  const root = path.dirname(final);
  fs.mkdirSync(root, {recursive: true, mode: 0o700});
  const temp = fs.mkdtempSync(path.join(directory(root), '.import-'));
  const proof = {task: run.task, base: plan.base, sha256: plan.sha256, bytes: patch.length,
    contract: plan.contract, contexts: overtimeContexts(contexts), identity: plan.repository,
    patch: path.join(final, 'recovery.patch'), pressure: {digest, target: plan.target, tree: plan.merged}};
  fs.writeFileSync(path.join(temp, 'recovery.patch'), patch, {flag: 'wx', mode: 0o600, flush: true});
  once(path.join(temp, 'recovery.json'), proof);
  once(path.join(temp, 'input.json'), {plan, digest, launch});
  need(!exists(final), 'another pressure input exists');
  fs.renameSync(temp, final);
  return {decision: 'STAGED', task: run.task, digest, target: plan.target, tree: plan.merged};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [launch, config, pins, mode, digest, ...rest] = process.argv.slice(2);
    need(!rest.length && (mode === '--dry-run' && !digest || mode === '--stage' && /^[a-f0-9]{64}$/.test(digest ?? '')),
      'Use pressure:import LAUNCH CONFIG PINS --dry-run or --stage DIGEST');
    console.log(JSON.stringify(await pressureImport(path.resolve(launch), path.resolve(config), json(path.resolve(pins)), digest)));
  } catch (error) { console.error(error.message); process.exitCode = 2; }
  finally { closeJoppaClients(); }
}
