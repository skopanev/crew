// Capture only source. A confirmed release revision gives exactly one successor claim a chance to use it.
import fs from 'node:fs';
import path from 'node:path';
import {executionId} from './joppa-common.mjs';
import {hash, plain, json} from './interrupted-proof.mjs';
import {need, reviewFailureProof} from './review-failure-proof.mjs';
import {checkoutState, laneGit} from './retained-checkout.mjs';
import {command} from './runtime.mjs';
import {withinTaskPaths} from './task-contract.mjs';
import {workflowDigest, workflowTreeDigest, supportsOvertimeRecovery} from './workflow-config.mjs';

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const origin = repo => command('git', ['-C', repo.path, 'remote', 'get-url', 'origin']);
const rootFor = (run, revision) => path.join(fs.realpathSync(run.config.stateDir),
  'review-recovery', executionId(run.task), String(revision));

function eligible(run) {
  const {claim, config} = run, ticket = claim?.ticket;
  return config.discardFailedWorktree === true && config.laneRuntime === 'host' &&
    !run.finalizeOnly && !run.resume && !run.requirementDelivery && !run.repairDelivery &&
    !run.retained && claim?.tasks?.length === 1 && ticket?.address === run.task &&
    !ticket.readyBranch && !ticket.integrationRepair && !ticket.retained && !ticket.recovery &&
    !ticket.overtimeRecovery && !ticket.rebuild && !ticket.tasks;
}

function identity(run) {
  const {claim, config, repository: repo, workflow} = run, [task] = claim.tasks;
  need(task.address === run.task && digest(task.digest) && claim.workspace === config.workspace &&
    run.workspace === config.workspace && claim.id === run.executionId && run.executionId === executionId(run.task) &&
    typeof claim.runId === 'string' && claim.runId.length > 0 && claim.ticket.repository === repo.id && task.revision === claim.ticket.revision && Number.isSafeInteger(task.revision) &&
    Array.isArray(claim.contexts) && claim.contexts.length && claim.contexts.every(row =>
      row.address && digest(row.digest) && Number.isSafeInteger(row.revision) && row.revision > 0),
  'incomplete Task claim');
  need(workflow?.file === config.workflow && digest(workflow.digest) && digest(workflow.treeDigest) &&
    supportsOvertimeRecovery(workflow.file) && workflowDigest(workflow.file) === workflow.digest &&
    workflowTreeDigest(workflow.root) === workflow.treeDigest, 'workflow snapshot changed');
  return hash(JSON.stringify([run.workspace, config.joppa.url, config.delivery, repo.id, fs.realpathSync(repo.path),
    origin(repo), repo.targetBranch, task.address, task.digest, claim.ticket.paths,
    claim.contexts.map(row => [row.address, row.revision, row.digest]).sort(),
    workflow.digest, workflow.treeDigest]));
}

function release(run) {
  const {result, blockRequest, claim} = run, [task] = claim.tasks, row = result.tasks?.[0];
  const commands = blockRequest?.operations?.map(entry => entry.command).filter(c =>
    c.op === 'save_object' && c.kind + ':' + c.id === run.task);
  const save = commands?.[0];
  need(run.failureInfrastructure === true && run.releaseConfirmed === true &&
    result.status === 'failed' && result.code === 2 && result.finishedAt && result.reasonCode === '__failed__' &&
    result.released === true && result.blockConfirmed === false && result.requeued === true &&
    result.infrastructureFailure === true && result.infrastructureHeld === false &&
    !result.held && !result.blocked && !result.completed && !result.cleanupError && !result.publicationUncertain &&
    !result.handoffPending && result.tasks.length === 1 && row.address === run.task && row.status === 'requeued' &&
    commands?.length === 1 && blockRequest.request_id && blockRequest.workspace === run.workspace &&
    save.revision === task.revision && row.revision === task.revision + 1 && save.data.assignee === null &&
    [run.config.joppa.filter.data.stage].flat().includes(save.data.stage) &&
    Number.isSafeInteger(save.data.infra_failures) && save.data.infra_failures > 0,
  'missing confirmed infrastructure release');
  return {revision: row.revision, run: claim.runId, request: hash(JSON.stringify(blockRequest))};
}

function sync(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function create(file, bytes) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// The caller has stopped all writers and verified the host checkout inode and recovery patch.
export function preserveReviewWork(run, artifacts, snapshot, announce) {
  if (!eligible(run) || run.result?.infrastructureFailure !== true || !artifacts) return;
  let proof, bytes, directory;
  try {
    const released = release(run), failure = reviewFailureProof(run, artifacts);
    const checkout = run.discardCheckout.path, state = checkoutState(checkout, run.executionId);
    const files = laneGit(checkout)('diff', '--no-renames', '--name-only', '-z', state.base, state.head, '--')
      .split('\0').filter(Boolean);
    need(state.head === failure.head && state.tree === failure.tree && state.tree === snapshot.tree &&
      state.base === snapshot.base && files.length && files.every(file => withinTaskPaths(file, run.claim.ticket.paths)) &&
      command('git', ['config', '--file', path.join(checkout, '.git/config'), '--no-includes', '--get', 'remote.origin.url']) ===
        origin(run.repository), 'review candidate and source differ');
    bytes = plain(snapshot.patch);
    need(bytes.length && hash(bytes) === snapshot.sha256, 'source patch changed');
    directory = rootFor(run, released.revision);
    proof = {task: run.task, base: state.base, sha256: snapshot.sha256, bytes: bytes.length,
      patch: path.join(directory, 'recovery.patch'), review: {...failure, released, identity: identity(run)}};
  } catch (error) {
    announce('[lane] Review recovery unavailable: ' + error.message);
    return;
  }
  // Storage errors propagate to the disposal guard. Keep the checkout when a verified copy cannot be saved.
  const root = fs.realpathSync(run.config.stateDir);
  let parent = root;
  for (const component of path.relative(root, directory).split(path.sep)) {
    const folder = path.join(parent, component);
    try { fs.mkdirSync(folder, {mode: 0o700}); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    need(fs.lstatSync(folder).isDirectory() && fs.realpathSync(folder) === folder, 'unsafe recovery folder');
    sync(parent);
    parent = folder;
  }
  create(proof.patch, bytes);
  create(path.join(directory, 'recovery.json'), JSON.stringify(proof));
  sync(directory);
  create(path.join(directory, 'receipt'), hash(JSON.stringify(proof)));
  sync(directory);
  announce('[lane] Preserved reviewed source for the next matching claim');
}

// This runs after the host has verified the claim and selected the current repository base.
export function adoptReviewWork(run, announce) {
  if (!eligible(run)) return;
  const [task] = run.claim.tasks;
  try {
    const dir = rootFor(run, task.revision - 1), receipt = path.join(dir, 'receipt');
    if (!fs.existsSync(receipt)) return;
    const manifest = path.join(dir, 'recovery.json'), proof = json(manifest);
    const {review, patch} = proof;
    need(plain(receipt).toString() === hash(JSON.stringify(proof)) && proof.task === run.task &&
      review.released.revision === task.revision - 1 && review.released.run !== run.claim.runId &&
      digest(review.released.request) && digest(review.panel.digest) && review.panel.failures.length &&
      digest(review.identity) && review.identity === identity(run) && proof.base === run.recoveryBase &&
      patch === path.join(dir, 'recovery.patch'), 'source receipt, claim, base or workflow changed');
    const bytes = plain(patch);
    need(bytes.length && bytes.length === proof.bytes && hash(bytes) === proof.sha256, 'source patch changed');
    const grant = {run: run.claim.runId, revision: task.revision, receipt: hash(JSON.stringify(proof))};
    create(path.join(dir, 'used.json'), JSON.stringify(grant));
    sync(dir);
    run.claim.ticket = {...run.claim.ticket, overtimeRecovery: {...proof, hostDirectory: dir, sourcePatch: patch,
      instruction: 'Continue the restored implementation. Run all current checks and a full new review.'}};
    announce('[lane] Adopted source from the incomplete review for one fresh run');
  } catch (error) {
    announce('[lane] Start fresh without review recovery: ' + error.message);
  }
}
