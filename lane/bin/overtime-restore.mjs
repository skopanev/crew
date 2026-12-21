#!/usr/bin/env node
// Restore source changes, then obtain fresh checks and independent review.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {checkRefreshMerge} from './delivery-repair-worktree.mjs';
import {laneGit} from '../../lane-launcher/retained-checkout.mjs';
const need = (ok, message) => { if (!ok) throw new Error('OVERTIME_RECOVERY: ' + message); };

export function restoreOvertime(env = process.env) {
  const artifacts = path.join(env.MEDULLA_RUN_DIR, 'artifacts');
  const ticket = JSON.parse(fs.readFileSync(path.join(artifacts, 'ticket.json'), 'utf8'));
  const recovery = ticket.overtimeRecovery;
  if (recovery?.pressure && fs.existsSync(path.join(artifacts, 'overtime-restored.json'))) return 'error';
  const group = ticket.integrationRepair?.group;
  if (group?.reviewed?.tester?.kind === 'target_refresh') {
    need(!recovery && !group.last && !group.admission &&
      !fs.readdirSync(artifacts).some(name => name.startsWith('manual-fix.')), 'A target refresh cannot restore edits');
    const prepared = JSON.parse(fs.readFileSync(path.join(artifacts, 'integration-repair-prepared.json')));
    const git = laneGit(fs.realpathSync(env.LANE_WORKTREE), {allowAlternates: true});
    checkRefreshMerge(git, ticket.integrationRepair, prepared);
    return false;
  }
  if (group?.reviewed || group?.last?.rejection) {
    const record = JSON.parse(fs.readFileSync(path.join(artifacts, 'manual-fix.json')));
    const fix = group.reviewed ?? group.last.correction;
    if (group.reviewed) need(record.base === fix.base && record.source_head === ticket.integrationRepair.head &&
      record.target_branch === group.target, 'Wrong conflict resolution');
    need(!recovery && record.task === ticket.address && record.run === path.basename(env.MEDULLA_RUN_DIR) &&
      record.target === group.base && record.fix === fix.fix && record.fix_tree === fix.tree &&
      record.expected_tree === fix.merged && createHash('sha256').update(
        fs.readFileSync(path.join(artifacts, 'manual-fix.bundle'))).digest('hex') === fix.bundleHash,
    'Missing or changed manual replacement');
  }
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
  const {patch, sourcePatch, hostDirectory, instruction, adoption, ...proof} = recovery;
  const directory = path.dirname(patch);
  need(path.basename(patch) === 'recovery.patch' && fs.realpathSync(directory) === directory &&
    fs.lstatSync(patch).isFile() && fs.realpathSync(patch) === patch, 'patch mount is not a plain file');
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'recovery.json'), 'utf8'));
  need(isDeepStrictEqual(manifest, {...proof, patch: sourcePatch}) && proof.task === ticket.address &&
    /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(proof.base), 'patch identity differs from the host claim');
  const bytes = fs.readFileSync(patch);
  need(bytes.length === proof.bytes && createHash('sha256').update(bytes).digest('hex') === proof.sha256,
    'patch hash differs from the host claim');
  const repair = proof.pressure?.repair;
  if (proof.pressure) {
    if (repair) {
      const prepared = JSON.parse(fs.readFileSync(path.join(artifacts, 'integration-repair-prepared.json')));
      const target = proof.pressure.target;
      need(isDeepStrictEqual(ticket.integrationRepair, repair.delivery) &&
        isDeepStrictEqual(prepared, {...repair.delivery, targetHead: target, conflicts: []}) &&
        git('rev-parse', 'HEAD^{tree}') === repair.prepared &&
        (head === repair.delivery.head || git('show', '-s', '--format=%P', head) === repair.delivery.head + ' ' + target),
      'unexpected repair checkout');
      git('merge-base', '--is-ancestor', target, head);
    }
    const claim = JSON.parse(fs.readFileSync(path.join(artifacts, 'claim.json'), 'utf8'));
    const record = JSON.parse(fs.readFileSync(path.join(directory, 'adopted.json'), 'utf8'));
    need(isDeepStrictEqual(record, adoption) && adoption.digest === proof.pressure.digest &&
      claim.claimed && claim.runId === adoption.run && claim.assignee === adoption.assignee &&
      claim.tasks.length === 1 && claim.tasks[0].address === ticket.address && claim.tasks[0].revision === adoption.revision &&
      isDeepStrictEqual(claim.ticket, ticket) && (repair || head === proof.pressure.target) &&
      (bytes.length > 0 || proof.pressure.empty === true && proof.base === head),
    'pressure claim or target differs');
    if (!bytes.length) {
      const merged = git('rev-parse', '--verify', 'HEAD^{tree}');
      need(merged === proof.pressure.tree && !git('status', '--porcelain', '--untracked-files=all', '--ignored'),
        'expected an unchanged target tree');
      for (const name of ['attempt.json', 'restored.json'])
        fs.writeFileSync(path.join(directory, name), JSON.stringify({...adoption, head, merged}),
          {flag: 'wx', mode: 0o600, flush: true});
      report.mergedTree = merged;
      return true;
    }
  }
  if (!bytes.length) return false;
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
    const commit = git('-c', 'user.name=lane', '-c', 'user.email=lane@local', '-c', 'commit.gpgsign=false',
      'commit-tree', tree, '-p', proof.base, '-m', 'Preserve source changes after a workflow deadline');
    need(git('rev-parse', 'HEAD') === head && !git('status', '--porcelain', '--untracked-files=all'),
      'checkout changed before restore');
    Object.assign(report, {commit, files});
    // Merge objects first. This does not create a stash or change HEAD, the real index or source files.
    report.phase = 'merge-tree';
    const base = repair ? proof.pressure.target : head;
    const merged = git('merge-tree', '--write-tree', base, commit).split('\n')[0];
    need(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(merged), 'Git did not return a merged tree');
    const changed = git('diff', '--no-renames', '--name-only', '-z', head, merged, '--').split('\0').filter(Boolean);
    need(changed.every(writable), 'merged work exceeds the Task writable paths');
    if (proof.pressure) {
      need(merged === proof.pressure.tree && changed.length > 0, 'unapproved pressure tree');
      index('read-tree', base);
      index('apply', '--cached', '--binary', patch);
      need(index('write-tree') === merged, 'direct application and merge differ');
      need(git('rev-parse', 'HEAD') === head && !git('status', '--porcelain', '--untracked-files=all', '--ignored'),
        'checkout changed before pressure restore');
      const pinned = path.join(temp, 'approved.patch');
      // A prepared repair already contains the original branch. Apply only the verified difference.
      if (repair) {
        const fd = fs.openSync(pinned, 'wx', 0o600);
        try { laneGit(checkout, {env: cleanEnv, stdio: ['ignore', fd, 'pipe']})(
          'diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', head, merged, '--'); }
        finally { fs.closeSync(fd); }
      } else fs.writeFileSync(pinned, bytes, {flag: 'wx', mode: 0o600});
      git('apply', '--check', '--index', '--binary', pinned);
      const record = {...adoption, head: base, merged};
      fs.writeFileSync(path.join(directory, 'attempt.json'), JSON.stringify(record), {flag: 'wx', mode: 0o600, flush: true});
      git('apply', '--index', '--binary', pinned);
      need(git('write-tree') === merged && git('rev-parse', 'HEAD') === head && !git('diff', '--name-only'),
        'unexpected restored tree');
      fs.writeFileSync(path.join(directory, 'restored.json'), JSON.stringify(record), {flag: 'wx', mode: 0o600, flush: true});
      report.mergedTree = merged;
      return true;
    }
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
