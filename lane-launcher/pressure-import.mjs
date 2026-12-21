// Check one archived patch using a disposable claim copy. Never arm a live claim here.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {isDeepStrictEqual as equal} from 'node:util';
import {bytes, directory, exists, marker, need, once, sha} from './host-pressure.mjs';
import {contractDigest, executionId} from './joppa-common.mjs';
import {overtimeContexts} from './overtime-policy.mjs';
import {savedRecoveryInput} from './overtime-recovery.mjs';
import {inputFile} from './interrupted-work.mjs';
import {transferredHold} from './pressure-transfer.mjs';
import {hostWriterGone} from './host-cleanup.mjs';

const oid = value => /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
function checkSource(config, run, task, expected) {
  const checkout = run.discardCheckout;
  need(!marker(config.sharedLockDir) && run.releaseConfirmed === true && run.result?.released &&
    run.result.infrastructureHeld && !run.result.held && !run.result.publicationUncertain &&
    !run.result.cleanupError && checkout?.removed && !exists(checkout.path) && hostWriterGone(run),
  'launch is not a released infrastructure hold');
  need(task.current_revision === expected.revision && task.document?.present && task.historical === false &&
    !task.parent_changed && !task.blocked && !task.document.data.assignee &&
    run.result.tasks.length === 1 && run.result.tasks[0].address === task.address && run.result.tasks[0].revision === run.claim.tasks[0].revision + 1 &&
    contractDigest(task) === run.claim.tasks[0].digest, 'task changed');
  const folder = path.join(config.sourceRoot, '.medulla', 'manual-fixes');
  const key = task.address.replace(':', '-') + '.';
  need(!exists(folder) || !fs.readdirSync(directory(folder)).some(name => name.startsWith(key)), 'manual fix present');
  need(!exists(inputFile(config, task.address)) && !task.document.data.crew_overtime?.requeued &&
    !exists(path.join(config.stateDir, 'overtime-recovery', run.executionId)), 'another recovery is present');
}
function previewRepository(tmp, repo) {
  const env = {PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
    GIT_INDEX_FILE: path.join(tmp, 'index')};
  const command = (cwd, ...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'user.name=preview', '-c', 'user.email=preview@invalid.example', ...args],
  {cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000}).trimEnd();
  const objects = command(repo.path, 'rev-parse', '--path-format=absolute', '--git-path', 'objects');
  need(!objects.includes(path.delimiter) && fs.realpathSync(objects) === objects, 'invalid object store');
  env.GIT_ALTERNATE_OBJECT_DIRECTORIES = objects;
  const git = (...args) => command(tmp, ...args);
  git('init', '--bare', '--template=', '.');
  return git;
}

function verifyBundle(tmp, git, repair, digest, data) {
  const bundle = path.join(tmp, 'source.bundle');
  need(Buffer.isBuffer(data), 'missing verified bundle');
  fs.writeFileSync(bundle, data, {flag: 'wx', mode: 0o600});
  need(sha(bytes(bundle)) === digest, 'repair bundle changed');
  git('bundle', 'verify', bundle);
  need(git('bundle', 'unbundle', bundle) === repair.head + ' HEAD', 'repair head changed');
}

export function verifyClaimBundle(repo, repair, digest, data) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claim-source-')));
  try { verifyBundle(tmp, previewRepository(tmp, repo), repair, digest, data); }
  finally { fs.rmSync(tmp, {recursive: true, force: true}); }
}

export function verifyMerge(tmp, repo, input, ticket, repair, expected, strict, manual, bundleData) {
  const git = previewRepository(tmp, repo);
  const merge = (a, b) => git('merge-tree', '--write-tree', a, b).split('\n')[0];
  const files = (a, b) => git('diff', '--name-only', '--no-renames', '-z', a, b, '--').split('\0').filter(Boolean);
  const allowed = name => !path.isAbsolute(name) && !/[\r\n\\]/.test(name) && !name.split('/').includes('..') &&
    ticket.paths.some(root => root === '.' || root === name || name.startsWith(root.replace(/\/+$/, '') + '/'));
  let head = expected.target;
  need(oid(head) && oid(input.base) && oid(expected.tree) && !!repair === !!expected.repairHead,
    'invalid preview pins');
  if (repair) {
    need(oid(repair.head) && repair.head === expected.repairHead && repair.target === repo.targetBranch,
      'repair identity changed');
    if (strict && expected.bundle === undefined) {
      need(git('rev-parse', '--verify', repair.head + '^{commit}') === repair.head, 'missing pinned repair');
    } else verifyBundle(tmp, git, repair, expected.bundle, bundleData);
    head = git('commit-tree', merge(repair.head, head), '-p', repair.head, '-p', head, '-m', 'Preview repair');
  }
  if (strict && repair) {
    need(!manual && expected.repairBranch === repair.branch &&
      git('rev-parse', head + '^{tree}') === expected.repairTree, 'unexpected repair merge');
    git('merge-base', '--is-ancestor', input.base, expected.target);
  }
  if (manual) {
    const {fix, source_head} = manual;
    const bundle = path.join(tmp, 'manual.bundle');
    const data = bytes(path.join(path.dirname(input.sourcePatch), 'manual-fix.bundle'));
    need(strict && !repair && head === input.base && sha(data) === manual.bundle, 'manual input changed');
    fs.writeFileSync(bundle, data, {flag: 'wx', mode: 0o600});
    git('bundle', 'verify', bundle);
    const ref = git('bundle', 'unbundle', bundle);
    need(ref.startsWith(fix + ' refs/heads/') && !ref.includes('\n') &&
      git('rev-parse', fix + '^{tree}') === expected.tree && merge(fix, head) === expected.tree,
    'bundle does not reproduce the imported tree');
    for (const parent of [head, source_head]) git('merge-base', '--is-ancestor', parent, fix);
  }
  git('merge-base', '--is-ancestor', input.base, head);
  git('read-tree', input.base);
  git('apply', '--cached', '--binary', input.sourcePatch);
  const tree = git('write-tree'), saved = files(input.base, tree);
  need(saved.length && saved.every(allowed), 'patch exceeds writable paths');
  // A repair snapshot includes the branch changes relative to the old target.
  // Use the original clean merge as its parent so Git applies only the correction.
  let parent = input.base;
  if (strict && repair) {
    const prior = merge(repair.head, input.base);
    parent = git('commit-tree', prior, '-p', repair.head, '-p', input.base, '-m', 'Preview original repair');
  }
  const commit = git('commit-tree', tree, '-p', parent, '-m', 'Preview saved source');
  const merged = merge(head, commit), delta = files(head, merged);
  need(merged === expected.tree && delta.every(allowed), 'merged tree or paths changed');
  if (strict) {
    if (repair) {
      const savedSource = git('commit-tree', tree, '-p', input.base, '-m', 'Preview full snapshot');
      need(merge(expected.target, savedSource) === merged, 'target and repair restore differ');
    }
    need(delta.length > 0, 'expected a new source change');
    git('read-tree', repair ? expected.target : head);
    git('apply', '--cached', '--binary', input.sourcePatch);
    need(git('write-tree') === merged, 'direct application and merge differ');
  }
  return {tree, merged, files: saved.length, delta: delta.length};
}

// The caller reads current dependencies, contexts and target before and after the preview.
export function previewPressureImport({config, task, contexts, repository, launch, expected, history, strict = false}) {
  const original = bytes(launch);
  need(sha(original) === expected.launch && path.basename(launch) === 'launch.json', 'launch changed');
  const run = JSON.parse(original), claim = structuredClone(run.claim), ticket = claim.ticket;
  const root = path.dirname(launch), address = task.address;
  need(path.dirname(root) === path.join(directory(config.stateDir), 'runs') &&
    claim.runId === path.basename(root) && !exists(path.join(root, 'worker.lock')) &&
    run.workspace === config.workspace && run.config.joppa.url === config.joppa.url &&
    run.executionId === executionId(address) && expected.task === address && run.task === address &&
    claim.tasks.length === 1 && claim.tasks[0].address === address && ticket.address === address &&
    claim.tasks[0].revision + (history ? 2 : 1) === expected.revision && !ticket.tasks && !ticket.recovery &&
    !ticket.readyBranch && !ticket.overtimeRecovery, 'expected one released claim and no competing patch');
  need(repository.id === run.repository.id && repository.path === run.repository.path &&
    repository.targetBranch === run.repository.targetBranch && equal(repository.paths || ['.'], ticket.paths) &&
    Array.isArray(contexts) && overtimeContexts(contexts) === overtimeContexts(claim.contexts),
  'repository or acceptance context changed');
  checkSource(config, run, task, expected);
  const runs = directory(run.runFolder);
  need(runs === path.join(directory(run.hostStartup.control), 'runs') && path.dirname(path.dirname(runs)) === root, 'native run outside launch');
  const folders = fs.readdirSync(runs).filter(n => exists(path.join(runs, n, 'artifacts')));
  need(folders.length === 1, 'ambiguous artifact folder');
  const native = path.join(runs, folders[0]);
  if (history) {
    need(strict && !run.repairDelivery, 'expected a source-only pressure transfer');
    transferredHold(run, task, config.infrastructureHoldTag || 'infra-hold', history);
    const originalClaim = JSON.parse(bytes(path.join(native, 'artifacts', 'claim.json')));
    need(equal(originalClaim, {...claim, run_dir: native, joppa_url: run.config.joppa.url,
      excluded_tags: run.config.joppa.excludeTags ?? []}), 'original pressure claim changed');
  }
  const source = path.join(native, 'artifacts', 'recovery.patch'), data = bytes(source);
  const base = run.recoveryBase;
  need(base === expected.base && data.length && sha(data) === expected.sha256, 'patch or base changed');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-preview-')));
  try {
    const area = path.join(tmp, 'overtime-recovery', run.executionId, claim.runId);
    fs.mkdirSync(area, {recursive: true, mode: 0o700});
    const patch = path.join(area, 'recovery.patch');
    fs.writeFileSync(patch, data, {flag: 'wx', mode: 0o600});
    const proof = {patch, sha256: expected.sha256, bytes: data.length, base, task: address,
      contract: contractDigest(task), contexts: overtimeContexts(contexts),
      identity: JSON.stringify([run.workspace, config.joppa.url, repository.id, repository.path, repository.targetBranch])};
    once(path.join(area, 'recovery.json'), proof);
    ticket.overtimeRecovery = savedRecoveryInput({...config, stateDir: tmp}, task, contexts, repository, proof);
    let bundleData;
    if (run.repairDelivery && (!strict || expected.bundle !== undefined)) {
      const source = path.join(directory(run.repairDelivery.evidence), 'source.bundle');
      need(fs.realpathSync(source) === source && fs.lstatSync(source).isFile(), 'invalid bundle');
      bundleData = fs.readFileSync(source);
    }
    const result = verifyMerge(tmp, repository, ticket.overtimeRecovery, ticket, run.repairDelivery, expected, strict, undefined, bundleData);
    checkSource(config, run, task, expected);
    need(sha(bytes(launch)) === expected.launch && sha(bytes(source)) === expected.sha256, 'source changed');
    const plan = {task: address, revision: task.current_revision, claim: claim.runId,
      launch: expected.launch, sha256: proof.sha256, base, target: expected.target, ...result,
      contexts: sha(proof.contexts), contract: proof.contract, repository: proof.identity};
    return {dryRun: true, decision: 'HOLD', plan, digest: sha(JSON.stringify(plan))};
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
}
