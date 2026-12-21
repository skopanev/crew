import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual as equal} from 'node:util';
import {bytes, directory, exists, json, need, sha} from './host-pressure.mjs';
import {heldSource, proveHold} from './pressure-proof.mjs';
import {api, contractDigest} from './joppa-common.mjs';
import {guardTaskClaims, heldBy} from './claim-guard.mjs';
import {claimReads} from './dependencies.mjs';
import {excludedData} from './dispatch-exclusions.mjs';
import {nodeAssignee, excludedNodeTag} from './joppa-nodes.mjs';
import {configFrom} from './launcher-config.mjs';
import {command} from './runtime.mjs';
import {checkoutPath} from './retained-checkout.mjs';
import {repositoryGit} from './publication-guard.mjs';
import {checkOtherInputs, pressureDirectory} from './pressure-input.mjs';
import {trustedHooks} from './pressure-policy.mjs';
import {repairEvidence, repairAttempts} from './repair-delivery.mjs';
import {verifyMerge} from './pressure-import.mjs';

const oid = value => /^[a-f0-9]{40}$/.test(value ?? '');
// A held Task can wait while the owner changes selection scope or labels. Other inputs stay exact.
export function comparable(config) {
  const copy = JSON.parse(JSON.stringify(config));
  if (copy.lanes === 'headless') delete copy.herdrWorkspace;
  for (const key of ['urgent_in_scope', 'urgent_tag', 'idle_reason_labels']) delete copy[key];
  // The current filter is checked on the actual held Task before each use.
  for (const key of ['filter', 'order', 'excludeTags']) delete copy.joppa[key];
  return copy;
}

export async function pressureAuthority(run, pins, exclusions, scope) {
  const {claim, config} = run;
  const read = (tool, args) => api(config, run.joppaWorker, tool, {workspace: run.workspace, ...args});
  if (scope) {
    // The current selection scope must still contain this holder and Task.
    const listed = await read('joppa_objects', {...scope, kind: 'task',
      data: {...scope.data, assignee: claim.assignee}, fields: ['revision']});
    need(listed.items?.length === 1 && listed.items[0].address === run.task && !listed.next_cursor,
      'Task left the current selection scope');
  }
  const {object, dependencies} = claimReads(read, [...claim.tasks, ...claim.contexts], ['parent_changed', 'blocked']);
  const task = await object(run.task), data = task.document.data;
  const repair = run.repairDelivery;
  if (repair) {
    const marker = config.repairDelivery?.redData?.hold;
    need(typeof marker === 'string' && marker.trim() && data.hold === marker, 'unexpected repair hold');
    need(scope && !repair.group && equal(repairEvidence(config, task), repair) &&
      repairAttempts(config, task) === pins.attempts,
    'repair evidence or budget changed');
  }
  need(task.current_revision === pins.revision && task.address === run.task && heldBy(run, task) &&
    contractDigest(task) === claim.tasks[0].digest && !task.parent_changed && task.blocked === false &&
    data.stage === 'to_implement' && (repair || !data.delivery && !data.commit && !data.tester && !data.hold) &&
    !data.crew_overtime?.requeued && !excludedData(data, exclusions) &&
    !excludedNodeTag(task, config.joppa.excludeTags) && (await dependencies(task.address)).ready &&
    claim.contexts.some(row => row.address === task.document.parent), 'Task, holder or dependencies changed');
  for (const context of claim.contexts) {
    const node = await object(context.address);
    need(!node.parent_changed && !node.blocked && !nodeAssignee(node), 'context unavailable');
  }
  // The normal guard also checks parent contracts. Its release path is disabled for this operation.
  await guardTaskClaims({...run, pressureContinuation: true}, () => {});
  return task;
}

export function patchCheck(run, pins, {size, manual}, bundleData) {
  if (!size) return 0;
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'held-source-')));
  try {
    const input = {base: heldSource(pins).base, sourcePatch: run.pressureHold.snapshot.patch};
    const result = verifyMerge(tmp, run.repository, input, run.claim.ticket, run.repairDelivery ?? null, pins, true, manual, bundleData);
    need(result.tree === heldSource(pins).tree, 'saved tree changed');
    return result.files;
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
}

export function continuationEngine() {
  const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
  const commit = command('git', ['-C', root, 'rev-parse', '--verify', 'HEAD^{commit}']);
  need(!command('git', ['-C', root, 'status', '--porcelain', '--untracked-files=no']), 'engine has local changes');
  return {root, commit, version: commit.slice(0, 7)};
}

// The second inspection uses the archived bytes and inode. It never trusts a synthetic released claim.
export async function inspectPressure(launch, file, pinFile, {archived = false, exclusions = {}} = {}) {
  const raw = bytes(file), config = configFrom(file, process.env, {bytes: raw});
  const pins = json(pinFile), dir = directory(path.dirname(launch)), area = path.join(dir, 'pressure-continuation');
  need(path.isAbsolute(launch) && path.basename(launch) === 'launch.json' &&
    path.dirname(dir) === path.join(directory(config.stateDir), 'runs') && exists(area) === archived,
  'wrong launch or continuation already reserved');
  const source = archived ? path.join(directory(area), 'original.json') : launch;
  const original = bytes(source), run = JSON.parse(original), moved = pins.base !== undefined;
  need(moved ? oid(pins.base) && oid(pins.held) && pins.base !== pins.target : pins.held === undefined,
    'invalid moved target pins');
  const hooks = JSON.parse(raw).hooks === undefined ? trustedHooks(config, run) : sha(bytes(config.hooks));
  need(sha(original) === pins.launch && /^[a-f0-9]{40}$/.test(pins.target) && /^[a-f0-9]{40}$/.test(pins.head) &&
    /^[a-f0-9]{40}$/.test(pins.tree) && config.laneRuntime === 'host' && config.delivery === 'branch' &&
    config.discardFailedWorktree === true && config.lanes === 'headless' && config.launchLanes === true &&
    config.workspace === run.workspace && config.workflow === run.workflow.source &&
    equal(comparable({...config, workflow: run.workflow.file, engine: run.config.engine,
      hooks: JSON.parse(raw).hooks === undefined ? run.config.hooks : config.hooks}), comparable(run.config)) &&
    config.joppa.workers.some(worker => equal(worker, run.joppaWorker)) &&
    equal(config.repositories.find(repo => repo.id === run.repositoryId), run.repository) &&
    equal(run.repository.paths || ['.'], run.claim.ticket.paths), 'launch, engine inputs or configuration changed');
  const engine = continuationEngine(), checkout = archived ? path.join(area, 'checkout') : checkoutPath(run);
  const proof = proveHold(run, dir, pins, checkout);
  const files = patchCheck(run, pins, proof);
  const ref = 'refs/heads/' + run.repository.targetBranch;
  const git = (...args) => repositoryGit(config, run.repository, args);
  need(sha(await git('remote', 'get-url', 'origin')) === proof.origin &&
    await git('rev-parse', '--verify', 'refs/remotes/origin/' + run.repository.targetBranch + '^{commit}') === pins.target &&
    await git('ls-remote', '--exit-code', 'origin', ref, 'refs/heads/' + run.deliveryBranch) === pins.target + '\t' + ref,
  'repository, target or delivery branch changed');
  const current = {...run.config, hooks: config.hooks, joppa: {...config.joppa,
    excludeTags: [...new Set([...(run.config.joppa.excludeTags ?? []), ...(config.joppa.excludeTags ?? [])])]}};
  const task = await pressureAuthority({...run, config: current}, pins, exclusions, config.joppa.filter);
  const identity = sha(JSON.stringify(task.document.data));
  checkOtherInputs(config, run.task, pins.run, proof.manual);
  need(!exists(pressureDirectory(config, run.task)) && !exists(path.join(dir, 'deferred-cleanup.json')) &&
    equal(proof, proveHold(run, dir, pins, checkout)) && bytes(file).equals(raw) && bytes(source).equals(original) &&
    equal(json(pinFile), pins), 'evidence changed or another recovery exists');
  const plan = {pins, config: sha(raw), engine, proof, files, identity, hooks, excludeTags: current.joppa.excludeTags};
  return {run: {...run, config: current}, original, area, plan, digest: sha(JSON.stringify(plan))};
}
