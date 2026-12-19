import {confirmedHold, contextExcluded} from './confirmed-hold.mjs';
// Inspect one confirmed infrastructure hold. Rearming grants one attempt and keeps every counter.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {api, sameContract, sameContext, claimTasks, batchRequest, mutateTasks} from './joppa-common.mjs';
import {closeJoppaClients} from './joppa-api.mjs';
import {nodeAssignee, nodeStage, excludedNodeTag, saveNode} from './joppa-nodes.mjs';
import {claimReads} from './dependencies.mjs';
import {readRun, command} from './runtime.mjs';
import {checkoutPath, writerGone} from './retained-checkout.mjs';
import {INFRA_HOLD_TAG} from './failure-exit.mjs';
import {writeRearmReceipt} from './infra-rearm-receipt.mjs';
import {configFrom} from './launcher-config.mjs';

const need = (ok, message) => { if (!ok) throw new Error('INFRA_REARM: ' + message); };
const hash = value => createHash('sha256').update(value).digest('hex');
const json = file => {
  need(fs.lstatSync(file).isFile() && fs.realpathSync(file) === file, 'Evidence must be a plain file');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
};
const live = node => node?.historical === false && node.document?.present === true;

export async function inspectInfraRearm(file, configFile, fixCommit) {
  file = path.resolve(file); configFile = path.resolve(configFile);
  need(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(fixCommit ?? ''), 'Name the verified fix commit');
  json(configFile);
  const configBytes = fs.readFileSync(configFile);
  const config = configFrom(configFile, process.env, {dryRun: true, bytes: configBytes});
  const run = readRun(file), dir = path.dirname(file);
  need(path.basename(file) === 'launch.json' && fs.realpathSync(file) === file &&
    path.dirname(dir) === path.join(fs.realpathSync(run.config.stateDir), 'runs'), 'Run leaves its state directory');
  const runHash = hash(fs.readFileSync(file)), configHash = hash(configBytes);
  const result = run.result, claims = claimTasks(run), tag = run.config.infrastructureHoldTag ?? INFRA_HOLD_TAG;
  need(claims.length === 1 && result?.status === 'failed' && result.finishedAt &&
    result.infrastructureFailure === true && result.infrastructureHeld === true && result.released === true &&
    result.held !== true && run.failureInfrastructure === true, 'Select one confirmed infrastructure-held failure');
  need(!result.publicationUncertain && !result.handoffPending && !run.retained && !run.recovery &&
    !run.deferredOutcome && !run.pendingDeliveryRequest && !run.completionRequest && !run.outcomeRecovery,
  'Source, publication or another recovery needs its own inspection');
  need(!fs.lstatSync(path.join(dir, 'worker.lock'), {throwIfNoEntry: false}) &&
    !fs.lstatSync(checkoutPath(run), {throwIfNoEntry: false}) && writerGone(run, checkoutPath(run)),
  'A checkout, writer or worker lock still exists; ownership checks remain required');
  const native = fs.readdirSync(run.runFolder, {withFileTypes: true}).filter(row => row.isDirectory() &&
    fs.existsSync(path.join(run.runFolder, row.name, 'outcome.json')));
  need(native.length === 1, 'Select one native outcome');
  const folder = path.join(run.runFolder, native[0].name), artifacts = path.join(folder, 'artifacts');
  const outcome = json(path.join(folder, 'outcome.json')), origin = json(path.join(artifacts, 'origin.json'));
  const journalFile = path.join(folder, 'journal.jsonl');
  need(fs.lstatSync(journalFile).isFile() && fs.realpathSync(journalFile) === journalFile, 'Journal must be a plain file');
  const journal = fs.readFileSync(journalFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  need(Number.isInteger(outcome.exit_code) && outcome.exit_code > 0 && origin.node === 'prepare' &&
    /Joppa (?:MCP|returned a different MCP response)/.test(origin.message ?? '') && journal.length > 0 &&
    journal.every(row => ['prepare', 'notify_failure'].includes(row.node) && !row.harness),
  'The failure did not stop in MCP preparation before implementation');
  need(config.id === run.config.id && config.workspace === run.workspace && config.sourceRoot === run.config.sourceRoot &&
    config.worktreeRoot === run.config.worktreeRoot && config.stateDir === run.config.stateDir &&
    config.joppa?.url === run.config.joppa.url &&
    isDeepStrictEqual(config.joppa.mcpCommand, run.config.joppa.mcpCommand) &&
    isDeepStrictEqual(config.joppa.filter, run.config.joppa.filter) &&
    (config.infrastructureHoldTag ?? INFRA_HOLD_TAG) === tag && config.joppa.excludeTags?.includes(tag),
  'Current dispatcher identity, MCP route, selection or hold policy changed');
  const repository = config.repositories?.find(repo => repo.id === run.repository.id);
  need(repository?.path === run.repository.path && repository.targetBranch === run.repository.targetBranch,
    'Repository identity changed');
  need(typeof config.engine === 'string' && path.isAbsolute(config.engine), 'Current config needs its pinned engine path');
  const engineCommit = command('git', ['-C', config.engine, 'rev-parse', '--verify', 'HEAD^{commit}']);
  need(!command('git', ['-C', config.engine, 'status', '--porcelain', '--untracked-files=no']), 'Current engine has tracked edits');
  let engineHasFix = true;
  try { command('git', ['-C', config.engine, 'merge-base', '--is-ancestor', fixCommit, engineCommit]); }
  catch { engineHasFix = false; }
  const read = (tool, args) => api(config, run.joppaWorker, tool, {workspace: run.workspace, ...args});
  const tree = await read('joppa_tree', {});
  await read('joppa_help', {});
  const {object, dependencies} = claimReads((tool, args) => tool === 'joppa_tree' ? tree : read(tool, args),
    [...claims, ...(run.claim.contexts ?? [])], ['parent_changed', 'blocked', 'comments']);
  const task = await object(claims[0].address);
  const changes = run.blockRequest?.operations?.find(({command: c}) =>
    c.op === 'save_object' && c.kind + ':' + c.id === task.address)?.command.data;
  const confirmed = result.tasks?.find(row => row.address === task.address);
  need(live(task) && task.current_revision === confirmed?.revision && !nodeAssignee(task) &&
    task.parent_changed === false && task.blocked !== true && sameContract(task, claims[0], run.claim),
  'Task revision, owner, parent, dependency or contract changed');
  const data = task.document.data;
  need(changes && Number.isSafeInteger(changes.infra_failures) && changes.infra_failures >= 3 &&
    data.infra_failures === changes.infra_failures && nodeStage(task) === changes.stage &&
    !excludedNodeTag(task, config.joppa.excludeTags.filter(value => value !== tag)) &&
    !data.commit && !data.delivery && !data.tester, 'The confirmed hold provenance changed or contains source delivery');
  const parent = await object(task.document.parent);
  const hold = await confirmedHold(run, task, parent, tag, read);
  need(!contextExcluded(parent, config, hold, tag), 'Acceptance parent is unavailable or held');
  const contexts = [];
  for (const context of run.claim.contexts ?? []) {
    const node = await object(context.address);
    need(live(node) && !nodeAssignee(node) && node.blocked !== true &&
      !contextExcluded(node, config, hold, tag) && sameContext(node, context, run.claim),
    'Frozen acceptance context changed, is excluded or is blocked');
    contexts.push({address: node.address, revision: node.current_revision});
  }
  need(contexts.some(row => row.address === parent.address), 'Original claim lacks its acceptance context');
  need((await dependencies(task.address)).ready, 'A dependency is not ready');
  need(hash(fs.readFileSync(file)) === runHash && hash(fs.readFileSync(configFile)) === configHash &&
    writerGone(run, checkoutPath(run)), 'Run, dispatcher config or writers changed during inspection');
  const plan = {schema: 1, run: path.basename(dir), runHash, configHash, task: task.address,
    revision: task.current_revision, stage: nodeStage(task), infra_failures: data.infra_failures,
    tags: data.tags, nextTags: hold ? hold.tags : data.tags.filter(value => value !== tag),
    ...(hold && {hold}), contexts, fixCommit, engineCommit};
  const planDigest = hash(JSON.stringify(plan));
  return {file, configFile, config, run, task, parent, plan, planDigest, engineHasFix,
    preview: {dryRun: true, planDigest, plan, eligible: engineHasFix,
      blockers: engineHasFix ? [] : ['Current pinned engine does not contain the declared fix'],
      unchanged: ['stage', 'infra_failures', 'source', 'old outcome evidence'], probe: 'Current MCP route read succeeded'}};
}

export async function rearmInfrastructure(file, configFile, fixCommit, {expectedDigest} = {}) {
  const inspected = await inspectInfraRearm(file, configFile, fixCommit);
  if (!expectedDigest) return inspected.preview;
  need(inspected.engineHasFix && expectedDigest === inspected.planDigest, 'Fix is absent or reviewed preview changed');
  const {hold} = inspected.plan;
  const checks = hold ? [saveNode(inspected.task, {stage: inspected.plan.stage}, 'Check the Task revision before resuming the AC.')] : [];
  const request = batchRequest(inspected.run, [...checks, saveNode(hold ? inspected.parent : inspected.task, {tags: inspected.plan.nextTags},
    `One infrastructure retry after fix ${fixCommit}. Prior run: ${inspected.plan.run}. ` +
    `Preserve infrastructure count ${inspected.plan.infra_failures}. Audit: ${expectedDigest}.`)]);
  request.request_id = 'infra-rearm-' + expectedDigest;
  return writeRearmReceipt(inspected, request, async () => {
    const current = await inspectInfraRearm(file, configFile, fixCommit);
    need(current.engineHasFix && current.planDigest === expectedDigest, 'Reviewed state changed before rearm');
    await mutateTasks({...current.run, config: current.config}, request);
    const saved = await api(current.config, current.run.joppaWorker, 'joppa_objects',
      {workspace: current.run.workspace, address: current.task.address,
        fields: ['revision', 'present', 'computed', 'data.assignee', 'data.stage', 'data.infra_failures', 'data.tags']});
    need(live(saved) && !nodeAssignee(saved) && nodeStage(saved) === current.plan.stage &&
      saved.document.data.infra_failures === current.plan.infra_failures &&
      isDeepStrictEqual(saved.document.data.tags, hold ? current.plan.tags : current.plan.nextTags),
    'Rearm write needs receipt reconciliation; current state differs');
    if (hold) {
      const parent = await api(current.config, current.run.joppaWorker, 'joppa_objects',
        {workspace: current.run.workspace, address: hold.address, fields: ['revision', 'present', 'data.tags', 'data.assignee']});
      need(live(parent) && parent.address === hold.address && !nodeAssignee(parent) &&
        parent.current_revision === hold.revision + 1 && isDeepStrictEqual(parent.document.data.tags ?? [], hold.tags),
      'The AC release needs receipt reconciliation');
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [file, config, fix, mode, digest, ...extra] = process.argv.slice(2);
    need(file && config && fix && !extra.length &&
      (mode === undefined || mode === '--dry-run' && !digest || mode === '--apply' && /^[a-f0-9]{64}$/.test(digest ?? '')),
    'Use infra:recover LAUNCH.json CONFIG.json FIX_COMMIT [--dry-run | --apply PLAN_DIGEST]');
    console.log(JSON.stringify(await rearmInfrastructure(file, config, fix, {expectedDigest: mode === '--apply' ? digest : undefined}), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 2; }
  finally { closeJoppaClients(); }
}
