#!/usr/bin/env node
// Restore source changes, then obtain fresh checks and independent review.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {laneGit} from '../../lane-launcher/retained-checkout.mjs';
const need = (ok, message) => { if (!ok) throw new Error('OVERTIME_RECOVERY: ' + message); };

export function restoreOvertime(env = process.env) {
  const artifacts = path.join(env.MEDULLA_RUN_DIR, 'artifacts');
  const ticket = JSON.parse(fs.readFileSync(path.join(artifacts, 'ticket.json'), 'utf8'));
  const recovery = ticket.overtimeRecovery;
  need(!Object.hasOwn(recovery ?? {}, 'pressure'), 'Archived pressure imports cannot restore work');
  need(!Object.hasOwn(ticket.integrationRepair ?? {}, 'group'), 'Archived returns cannot restore work');
  if (!recovery) return false;
  const report = {task: ticket.address, sha256: recovery.sha256, base: recovery.base};
  let restored = false;
  try {
    const checkout = fs.realpathSync(env.LANE_WORKTREE);
    const cleanEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('GIT_')));
    Object.assign(cleanEnv, {GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null'});
    const git = laneGit(checkout, {env: cleanEnv});
    const head = git('rev-parse', '--verify', 'HEAD^{commit}');
    report.head = head;
    need(!git('status', '--porcelain', '--untracked-files=all'), 'restore requires a clean checkout');
    restored = restoreSource({artifacts, ticket, recovery, checkout, cleanEnv, git, head, report});
    report.status = 'restored';
  } catch (error) {
    report.status = 'error';
    report.error = String(error.stderr || error.stdout || error.message).trim().slice(0, 2000);
    report.failure = {code: error.code ?? null, exit: error.status ?? null,
      signal: error.signal ?? null, command: error.spawnargs ?? null, message: error.message};
  }
  fs.writeFileSync(path.join(artifacts, 'overtime-restored.json'), JSON.stringify(report, null, 2) + '\n', {mode: 0o600});
  return report.status === 'error' ? 'error' : restored;
}

function restoreSource({artifacts, ticket, recovery, checkout, cleanEnv, git, head, report}) {
  const {patch, sourcePatch, hostDirectory, instruction, ...proof} = recovery;
  const directory = path.dirname(patch);
  need(path.basename(patch) === 'recovery.patch' && fs.realpathSync(directory) === directory &&
    fs.lstatSync(patch).isFile() && fs.realpathSync(patch) === patch, 'patch mount is not a plain file');
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'recovery.json'), 'utf8'));
  need(isDeepStrictEqual(manifest, {...proof, patch: sourcePatch}) && proof.task === ticket.address &&
    /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(proof.base), 'patch identity differs from the host claim');
  const bytes = fs.readFileSync(patch);
  need(bytes.length === proof.bytes && createHash('sha256').update(bytes).digest('hex') === proof.sha256,
    'patch hash differs from the host claim');
  if (!bytes.length) return false;
  if (proof.admission) {
    const {admission} = proof, claim = JSON.parse(fs.readFileSync(path.join(artifacts, 'claim.json'), 'utf8'));
    const used = path.join(directory, 'used.json'), revision = admission.revision + 1;
    need(!proof.review && !ticket.integrationRepair && !ticket.readyBranch && sourcePatch === patch &&
      claim.tasks?.length === 1 && claim.tasks[0].address === ticket.address && claim.tasks[0].revision === revision &&
      isDeepStrictEqual(claim.ticket.overtimeRecovery, recovery) && head === admission.target &&
      fs.realpathSync(used) === used && fs.lstatSync(used).isFile() &&
      isDeepStrictEqual(JSON.parse(fs.readFileSync(used, 'utf8')),
        {run: claim.runId, revision, receipt: admission.receipt}), 'admission restore differs from the reserved claim');
    fs.writeFileSync(path.join(directory, 'restore-started.json'), JSON.stringify({run: claim.runId, revision}),
      {flag: 'wx', mode: 0o600});
  }
  if (proof.review) {
    const claim = JSON.parse(fs.readFileSync(path.join(artifacts, 'claim.json'), 'utf8'));
    const used = path.join(directory, 'used.json');
    const receipt = createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
    need(fs.lstatSync(used).isFile() && fs.realpathSync(used) === used && sourcePatch === patch &&
      claim.tasks?.length === 1 && claim.tasks[0].address === ticket.address &&
      claim.tasks[0].revision === proof.review.released.revision + 1 &&
      isDeepStrictEqual(claim.ticket.overtimeRecovery, recovery) &&
      isDeepStrictEqual(JSON.parse(fs.readFileSync(used, 'utf8')), {run: claim.runId, revision: claim.tasks[0].revision, receipt}),
    'review source does not belong to this claim');
    need(head === proof.base, 'target moved since review');
  }
  git('merge-base', '--is-ancestor', proof.base, head);
  const temp = fs.mkdtempSync(path.join(artifacts, '.overtime-restore-'));
  try {
    const indexEnv = {...cleanEnv, GIT_INDEX_FILE: path.join(temp, 'index')};
    const index = laneGit(checkout, {env: indexEnv});
    // Reconstruct the exact saved tree before Git merges it with the current target.
    index('read-tree', proof.base);
    index('apply', '--cached', '--binary', patch);
    const files = index('diff', '--cached', '--no-renames', '--name-only', '-z', proof.base, '--').split('\0').filter(Boolean);
    const roots = ticket.paths || [];
    const writable = file => !path.isAbsolute(file) && !/[\r\n\\]/.test(file) &&
      !file.split('/').includes('..') && roots.some(root => root === '.' || file === root || file.startsWith(root.replace(/\/+$/, '') + '/'));
    need(roots.length > 0 && files.every(writable),
    'saved work exceeds the Task writable paths');
    const tree = index('write-tree');
    if (proof.admission) need(tree === proof.admission.tree, 'saved candidate tree differs');
    if (proof.review) need(tree === proof.review.tree, 'source differs from the reviewed tree');
    const commit = git('-c', 'user.name=lane', '-c', 'user.email=lane@local', '-c', 'commit.gpgsign=false',
      'commit-tree', tree, '-p', proof.base, '-m', 'Preserve source changes after a workflow deadline');
    need(git('rev-parse', 'HEAD') === head && !git('status', '--porcelain', '--untracked-files=all'),
      'checkout changed before restore');
    Object.assign(report, {commit, files});
    // Merge objects first. This does not create a stash or change HEAD, the real index or source files.
    report.phase = 'merge-tree';
    const merged = git('merge-tree', '--write-tree', head, commit).split('\n')[0];
    need(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(merged), 'Git did not return a merged tree');
    if (proof.admission) need(merged === proof.admission.proposed &&
      merged !== git('rev-parse', 'HEAD^{tree}'), 'target or merged tree differs');
    if (proof.review) need(merged === proof.review.tree, 'merged tree differs from the reviewed tree');
    const changed = git('diff', '--no-renames', '--name-only', '-z', head, merged, '--').split('\0').filter(Boolean);
    need(changed.every(writable), 'merged work exceeds the Task writable paths');
    const delta = path.join(temp, 'merged.patch'), fd = fs.openSync(delta, 'wx', 0o600);
    try { laneGit(checkout, {env: cleanEnv, stdio: ['ignore', fd, 'pipe']})(
      'diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', head, merged, '--'); }
    finally { fs.closeSync(fd); }
    need(git('rev-parse', 'HEAD') === head && !git('status', '--porcelain', '--untracked-files=all'),
      'checkout changed before merged changes could be applied');
    report.phase = 'apply-merged-patch';
    if (fs.statSync(delta).size) {
      git('apply', '--binary', delta);
      git('add', '--all', '--', ...changed);
    }
    need(git('write-tree') === merged && !git('diff', '--name-only'), 'restored source differs from the merged tree');
    report.mergedTree = merged;
    return true;
  } finally { fs.rmSync(temp, {recursive: true, force: true}); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const restored = restoreOvertime();
    if (restored === 'error') {
      console.error('RECOVERY_CONFLICT: source recovery failed. Inspect the claim and overtime-restored.json before any retry.');
      process.exitCode = 3;
    } else if (restored) console.log('Saved source changes restored. Run fresh checks and review.');
  }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
