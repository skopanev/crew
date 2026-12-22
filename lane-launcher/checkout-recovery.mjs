// Prepare an independent copy. This command never issues a cleanup receipt or releases a claim.
import fs from 'node:fs';
import path from 'node:path';
import {HOLDER_FIELDS} from './joppa-detail.mjs';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {api, claimTasks, executionId} from './joppa-common.mjs';
import {closeJoppaClients} from './joppa-api.mjs';
import {checkoutPath, laneGit} from './retained-checkout.mjs';
import {readInitialSource} from './checkout-git.mjs';
import {verifyHostCheckout} from './host-checkout.mjs';
import {hostWriterGone} from './host-cleanup.mjs';
import {workerStopped} from './retention-record.mjs';

const need = (ok, message) => { if (!ok) throw new Error('CHECKOUT_RECOVERY: ' + message); };
const hash = data => createHash('sha256').update(data).digest('hex');
const stat = file => fs.lstatSync(file, {throwIfNoEntry: false});
const sha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
function owned(file, directory = false) {
  const s = fs.lstatSync(file);
  need(s.uid === process.getuid() && fs.realpathSync(file) === file &&
    (directory ? s.isDirectory() : s.isFile() && s.nlink === 1), 'file type, owner or canonical path changed');
  return s;
}
function privateFile(file) {
  need(!(owned(file).mode & 0o077), 'run evidence must be private');
  return fs.readFileSync(file);
}
function identity(dir, saved) {
  const s = owned(dir, true);
  need(Number.isSafeInteger(saved?.dev) && Number.isSafeInteger(saved?.ino) &&
    s.dev === saved.dev && s.ino === saved.ino, 'directory identity changed');
}
function gitEnvironment() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, {GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0'});
  return env;
}
function gitFor(dir, options = {}) {
  return laneGit(dir, {env: gitEnvironment(), ...options});
}
function inspectClone(run, dir, folder, lock) {
  const checkout = checkoutPath(run), source = run.repository.path, owner = run.discardCheckout;
  const control = run.hostStartup?.control, saved = run.hostCheckout;
  const state = run.config.stateDir;
  need(!(owned(state, true).mode & 0o022) && !(owned(path.dirname(dir), true).mode & 0o022) &&
    [checkout, source].every(root => state !== root && !state.startsWith(root + path.sep)),
  'recovery storage must stay in the trusted state directory');
  need(run.config.laneRuntime === 'host' && run.config.discardFailedWorktree === true &&
    path.dirname(dir) === path.join(run.config.stateDir, 'runs') && path.dirname(control) === dir &&
    run.runFolder === folder && run.claim?.runId === path.basename(dir) &&
    run.claim.claimed === true && run.claim.id === run.executionId && run.claim.address === run.task &&
    run.claim.workspace === run.workspace && executionId(run.task) === run.executionId &&
    run.repositoryId === run.repository.id, 'run or claim identity differs');
  need(path.dirname(checkout) === run.config.worktreeRoot && owner?.path === checkout &&
    !owner.removed && !owner.discardedPath && saved?.checkout === checkout &&
    saved.file === path.join(dir, 'host-checkout.json'), 'missing original checkout owner');
  const bytes = privateFile(saved.file), proof = JSON.parse(bytes);
  need(hash(bytes) === saved.sha256 && proof.schema === 1 && proof.executionId === run.executionId &&
    proof.checkout === checkout && proof.source === source && source !== checkout &&
    proof.head === run.recoveryBase && sha.test(proof.head), 'original clone proof differs');
  identity(checkout, owner);
  identity(checkout, proof);
  identity(path.join(checkout, '.git'), proof.git);
  if (saved.dev !== undefined || saved.ino !== undefined) identity(checkout, saved);
  owned(source, true);
  const workerLock = path.join(dir, 'worker.lock');
  if (lock) identity(workerLock, lock);
  need((lock || !stat(workerLock)) && workerStopped(run), 'worker state prevents recovery');
  const git = gitFor(checkout);
  need(hash(git('remote', 'get-url', 'origin')) === proof.origin, 'checkout origin differs');
  return {checkout, git, source, proof};
}

export function inspectStoppedCheckout(run, dir, lock) {
  need(hostWriterGone(run), 'writer state prevents recovery');
  return inspectClone(run, dir, path.join(run.hostStartup.control, 'runs'), lock);
}
// Ownership and empty clone only. The caller must separately prove that startup stopped before spawn.
export function inspectStartupClone(run, dir) {
  const state = inspectClone(run, dir, path.join(dir, 'lane'));
  checkInitialClone(run, state.checkout, state.git);
  const {origin, sourceBase, fingerprint} = readInitialSource(state.source, state.proof.head, gitEnvironment(), true);
  need(hash(origin) === state.proof.origin && sourceBase === state.proof.head, 'source changed');
  return {...state, fingerprint};
}
function verifyOwner(run, dir, lock, timeout = false) {
  need(!stat(path.join(dir, 'deferred-cleanup.json')), 'cleanup receipt prevents recovery');
  const {checkout, git, source, proof} = inspectStoppedCheckout(run, dir, lock);
  const allowAbsent = timeout || Boolean(run.initialTimeout?.digest);
  if (run.result.status === 'failed' && (allowAbsent || stat(path.join(source, '.git/config.worktree'))) &&
      git('rev-parse', '--verify', 'HEAD^{commit}') === proof.head) {
    const {origin, sourceBase, fingerprint} = readInitialSource(source, proof.head, gitEnvironment(), allowAbsent);
    need(hash(origin) === proof.origin, 'source origin differs');
    return {checkout, git, sourceBase, sourceConfig: fingerprint};
  }
  const repo = gitFor(source);
  need(hash(repo('remote', 'get-url', 'origin')) === proof.origin, 'repository origin differs');
  return {checkout, git, repo};
}

// A stopped clone with no index has no materialized worktree. Git status would report deletions.
function checkInitialClone(run, checkout, git) {
  const result = run.result;
  const tasks = claimTasks(run), saved = result.tasks;
  need(result.status === 'failed' && result.released === true && result.infrastructureFailure === true &&
    !result.infrastructureHeld && !result.blocked && Number.isInteger(result.code) && result.code > 0 &&
    result.code !== 73 && !run.deferredOutcome && tasks.length === 1 && tasks[0].address === run.task &&
    Number.isSafeInteger(tasks[0].revision) && tasks[0].revision > 0 &&
    Array.isArray(saved) && saved.length === 1 && saved[0].address === run.task && saved[0].revision === tasks[0].revision + 1 &&
    saved[0].status === (run.repairDelivery ? 'pending' : 'requeued'),
  'expected one confirmed infrastructure release');
  verifyEmptyClone(run, checkout, git);
}
function verifyEmptyClone(run, checkout, git) {
  const proof = run.hostCheckout, dot = path.join(checkout, '.git');
  need(isDeepStrictEqual(fs.readdirSync(checkout), ['.git']) && !stat(path.join(dot, 'index')) &&
    !stat(path.join(dot, 'lane-base')), 'expected only the original unpopulated clone');
  need(!((owned(checkout, true).mode | owned(dot, true).mode) & 0o022), 'shared clone directory');
  const allowed = new Set(['HEAD', 'config', 'description', 'hooks', 'info', 'logs', 'objects', 'packed-refs', 'refs']);
  for (const name of fs.readdirSync(dot)) need(allowed.has(name), 'unexpected clone metadata');
  for (const name of fs.readdirSync(dot, {recursive: true})) {
    const file = path.join(dot, name);
    need(!name.endsWith('.lock') && !(owned(file, stat(file)?.isDirectory()).mode & 0o022),
      'unsafe or locked clone metadata');
  }
  verifyHostCheckout(proof.file, checkout, run.executionId);
  const target = run.repository.targetBranch;
  need(git('symbolic-ref', '-q', 'HEAD') === 'refs/heads/' + target &&
    git('for-each-ref', '--format=%(refname)', 'refs/heads') === 'refs/heads/' + target &&
    git('rev-parse', '--verify', 'refs/remotes/origin/' + target + '^{commit}') === run.recoveryBase &&
    !git('for-each-ref', '--format=%(refname)', 'refs/stash', 'refs/replace'),
  'the initial branch or base changed');
}

// This check grants no cleanup or release permission.
export function inspectInitialCheckout(run, dir, lock) {
  const {checkout, git, repo, sourceBase, sourceConfig} = verifyOwner(run, dir, lock, true);
  const base = run.recoveryBase;
  need((sourceBase ?? repo('rev-parse', '--verify', base + '^{commit}')) === base, 'source base changed');
  verifyEmptyClone(run, checkout, git);
  return {checkout, sourceConfig};
}
async function inspect(file) {
  const dir = path.dirname(file);
  need(path.basename(file) === 'launch.json' && !(owned(dir, true).mode & 0o077), 'select a private launch');
  const bytes = privateFile(file), run = JSON.parse(bytes), result = run.result;
  need(Number.isFinite(Date.parse(result?.finishedAt)) && run.releaseConfirmed === true &&
    !result.signal && !result.held && !result.handoffPending && !result.publicationUncertain &&
    !result.cleanupError && !result.postLandWarning && !run.resume && !run.finalizeOnly && !run.retained &&
    !run.interruptedRecovery && !run.outcomeRecovery && !run.deferredCheckout, 'unresolved or retained run');
  const {checkout, git, repo, sourceBase, sourceConfig} = verifyOwner(run, dir);
  const head = git('rev-parse', '--verify', 'HEAD^{commit}'), base = run.recoveryBase;
  const branch = git('symbolic-ref', '-q', 'HEAD'), marker = path.join(checkout, '.git/lane-base');
  const target = run.repository.targetBranch;
  if (head === base) {
    need(branch === 'refs/heads/' + target && (sourceBase ?? repo('rev-parse', '--verify', base + '^{commit}')) === base,
      'unexpected branch or source base');
    checkInitialClone(run, checkout, git);
    const plan = {schema: 1, kind: 'initial-clone', previewOnly: true, run: path.basename(dir), sourceConfig,
      tasks: [run.task], launch: hash(bytes), proof: run.hostCheckout.sha256, checkout,
      dev: run.discardCheckout.dev, ino: run.discardCheckout.ino, branch, head, base};
    const verified = verifyOwner(run, dir);
    checkInitialClone(run, verified.checkout, verified.git);
    need(verified.sourceConfig === sourceConfig && privateFile(file).equals(bytes), 'source or launch changed during inspection');
    return {plan, digest: hash(JSON.stringify(plan))};
  }
  need(sha.test(head) && !git('status', '--porcelain', '--untracked-files=all'),
    'expected a clean checkout with a commit above its base');
  git('merge-base', '--is-ancestor', base, head);
  repo('rev-parse', '--verify', base + '^{commit}');
  const tasks = claimTasks(run).map(task => task.address).sort();
  need(tasks.includes(run.task) && new Set(tasks).size === tasks.length &&
    tasks.every(task => /^task:[a-z0-9_-]+$/i.test(task)), 'invalid claim tasks');
  let kind, targetHead;
  if (result.status === 'handed_off') {
    const transfer = run.deferredOutcome;
    need(result.code === 0 && result.handedOff === true && result.handoffPending === false &&
      transfer?.state === 'confirmed' && typeof transfer.receipt === 'string' && transfer.receipt.trim() &&
      Array.isArray(transfer.tasks) && isDeepStrictEqual([...transfer.tasks].sort(), tasks) &&
      branch === 'refs/heads/ticket-' + run.executionId,
    'handoff proof differs');
    owned(marker);
    need(fs.readFileSync(marker, 'utf8').trim() === base, 'handoff base differs');
    const ref = 'refs/remotes/origin/' + target;
    repo('check-ref-format', ref);
    targetHead = repo('rev-parse', '--verify', ref + '^{commit}');
    repo('merge-base', '--is-ancestor', head, targetHead);
    for (const address of tasks) {
      const current = await api(run.config, run.joppaWorker, 'joppa_objects',
        {workspace: run.workspace, address, fields: HOLDER_FIELDS});
      need(current.address === address && current.archived === true, 'Task archive is unconfirmed');
    }
    kind = 'confirmed-handoff';
  } else {
    // Only backup can use the host base when setup stopped before writing the marker.
    need(result.status === 'failed' && result.released === true && result.infrastructureFailure === true &&
      Number.isInteger(result.code) && result.code > 0 && result.code !== 73 && !run.deferredOutcome &&
      !stat(marker) && branch === 'refs/heads/' + target && git('rev-list', '--parents', '-1', head) === head + ' ' + base,
    'expected a released startup failure with one commit above the host base');
    kind = 'startup-backup';
  }
  const plan = {schema: 1, kind, run: path.basename(dir), tasks, launch: hash(bytes), checkout,
    dev: run.discardCheckout.dev, ino: run.discardCheckout.ino, branch, head, base, targetHead};
  need(privateFile(file).equals(bytes) && verifyOwner(run, dir).git('rev-parse', 'HEAD') === head,
    'run or checkout changed during inspection');
  return {plan, digest: hash(JSON.stringify(plan)), state: run.config.stateDir, source: run.repository.path};
}
function syncDirectory(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
async function recover(file, digest) {
  const {plan, digest: expected, state, source} = await inspect(file);
  if (!digest) return {plan, digest: expected};
  need(!plan.previewOnly, 'an initial clone permits only a dry run');
  need(expected === digest, 'preview changed');
  const root = path.join(state, 'checkout-recovery');
  owned(state, true);
  if (!stat(root)) fs.mkdirSync(root, {mode: 0o700});
  need(!(owned(root, true).mode & 0o077), 'backup root is not private');
  const dir = fs.mkdtempSync(path.join(root, digest + '-'));
  const bundle = path.join(dir, 'source.bundle'), fd = fs.openSync(bundle, 'wx', 0o600);
  try {
    gitFor(plan.checkout, {stdio: ['ignore', fd, 'pipe']})('bundle', 'create', '-', 'HEAD', '^' + plan.base);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  const repo = gitFor(source);
  repo('bundle', 'verify', bundle);
  need(repo('bundle', 'list-heads', bundle) === plan.head + ' HEAD', 'bundle head differs');
  const hasher = createHash('sha256');
  for await (const chunk of fs.createReadStream(bundle)) hasher.update(chunk);
  need((await inspect(file)).digest === digest, 'checkout changed while saving the bundle');
  const manifest = {...plan, digest, bundle, sha256: hasher.digest('hex')};
  fs.writeFileSync(path.join(dir, 'recovery.json'), JSON.stringify(manifest) + '\n', {mode: 0o600, flag: 'wx', flush: true});
  for (const folder of [dir, root, state]) syncDirectory(folder);
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [file, option, digest, ...rest] = process.argv.slice(2);
    need(file && !rest.length && ((!option || option === '--dry-run') && digest === undefined ||
      option === '--prepare' && /^[a-f0-9]{64}$/.test(digest)), 'use LAUNCH.json [--dry-run | --prepare DIGEST]');
    console.log(JSON.stringify(await recover(path.resolve(file), digest), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 2; }
  finally { closeJoppaClients(); }
}
