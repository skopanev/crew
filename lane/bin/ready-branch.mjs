// Import a frozen source branch into a fresh lane checkout. Never publish the source branch.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {branchInput} from '../../lane-launcher/ready-branches.mjs';

const need = (ok, message) => { if (!ok) throw new Error('READY_BRANCH_INVALID: ' + message); };
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const pin = value => value && ({branch: value.branch, head: value.head, target: value.target});
const sha = value => /^[a-f0-9]{40}$/.test(value ?? '');

function context(env) {
  const artifacts = path.join(env.MEDULLA_RUN_DIR, 'artifacts');
  const host = read(env.LAUNCH_CLAIM_FILE), claim = read(path.join(artifacts, 'claim.json'));
  const ready = host.ticket?.readyBranch;
  need(equal(pin(ready), pin(claim.ticket?.readyBranch)), 'artifact input differs from the host claim');
  if (!ready) return null;
  need(host.claimed === true && host.status === 'in_progress' && host.source === 'joppa', 'confirmed host claim required');
  need(host.id === env.ticket_id && host.ticket.id === env.ticket_id &&
    host.ticket.address === claim.ticket.address && host.ticket.repository === claim.ticket.repository,
  'Task or repository differs from the host claim');
  need(!host.ticket.tasks && !host.ticket.retained && !host.ticket.recovery && !host.ticket.overtimeRecovery &&
    !host.ticket.integrationRepair, 'ready branch cannot combine with another recovery mode');
  need(ready.target === env.TARGET_BRANCH, 'target differs from the host claim');
  need(equal(ready, branchInput({branch: ready.branch, head: ready.head}, ready.target)), 'unexpected branch input fields');
  const cwd = fs.realpathSync(env.LANE_WORKTREE), dotgit = path.join(cwd, '.git');
  need(fs.lstatSync(dotgit).isDirectory() && fs.realpathSync(dotgit) === dotgit, 'checkout needs its own Git directory');
  need(!fs.existsSync(path.join(dotgit, 'objects/info/alternates')), 'checkout must own its objects');
  const run = args => spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'commit.gpgsign=false', ...args], {cwd, encoding: 'utf8', timeout: 120000,
    maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']});
  const git = (...args) => {
    const result = run(args);
    need(!result.error && !result.signal && result.status === 0,
      'git ' + args[0] + ' failed: ' + (result.stderr?.trim() || result.error?.message || result.status));
    return result.stdout.trimEnd();
  };
  const origin = execFileSync('git', ['-C', env.project_dir, 'remote', 'get-url', 'origin'],
    {encoding: 'utf8', timeout: 30000}).trim();
  need(git('remote', 'get-url', 'origin') === origin, 'checkout origin differs from the canonical repository');
  const source = () => {
    const rows = git('ls-remote', 'origin', 'refs/heads/' + ready.branch).split('\n').map(line => line.split(/\s+/));
    need(rows.length === 1 && rows[0][0] === ready.head && rows[0][1] === 'refs/heads/' + ready.branch,
      'source branch changed after the host claim');
  };
  const scoped = (base, head) => {
    const files = git('diff', '--no-renames', '--name-only', '-z', base, head).split('\0').filter(Boolean);
    const roots = host.ticket.paths;
    need(files.length && Array.isArray(roots) && roots.length && files.every(file => roots.some(root =>
      root === '.' || file === root || file.startsWith(root.replace(/\/+$/, '') + '/'))),
    'source changes are empty or outside the Task paths');
  };
  return {artifacts, ready, cwd, dotgit, git, run, source, scoped};
}

export function importReadyBranch(env = process.env) {
  const c = context(env);
  need(c, 'the host did not supply a ready branch');
  const {ready, git, run} = c;
  need(fs.readdirSync(c.cwd).every(name => name === '.git'), 'import requires a fresh checkout');
  need(/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(env.ticket_id ?? ''), 'invalid lane Task ID');
  c.source();
  git('fetch', '--no-tags', 'origin',
    '+refs/heads/' + ready.branch + ':refs/remotes/origin/' + ready.branch,
    '+refs/heads/' + ready.target + ':refs/remotes/origin/' + ready.target);
  need(git('rev-parse', 'refs/remotes/origin/' + ready.branch + '^{commit}') === ready.head,
    'fetched source differs from the host claim');
  const base = git('rev-parse', 'refs/remotes/origin/' + ready.target + '^{commit}');
  const source_base = git('merge-base', ready.head, base);
  c.scoped(source_base, ready.head);
  git('checkout', '-b', 'ticket-' + env.ticket_id, ready.head);
  const replay = run(['rebase', '--rebase-merges', '--onto', base, source_base]);
  fs.writeFileSync(path.join(c.artifacts, 'ready-branch-replay.log'),
    (replay.stdout ?? '') + (replay.stderr ?? ''), {mode: 0o600});
  if (replay.status !== 0 || replay.error || replay.signal) {
    const conflict = git('diff', '--name-only', '--diff-filter=U');
    throw Object.assign(new Error(conflict ? 'MERGE_CONFLICT: prepared branch replay needs resolution' :
      'READY_BRANCH_INVALID: replay failed; see ready-branch-replay.log'), {exitCode: conflict ? 3 : 2});
  }
  const replay_head = git('rev-parse', 'HEAD'), tree = git('rev-parse', 'HEAD^{tree}');
  c.scoped(base, replay_head);
  c.source();
  const record = {source_branch: ready.branch, source_head: ready.head, source_base, base,
    target: ready.target, replay_head, tree};
  fs.writeFileSync(path.join(c.artifacts, 'ready-branch.json'), JSON.stringify(record, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
  fs.writeFileSync(path.join(c.dotgit, 'lane-base'), base + '\n');
  git('reset', '--soft', base);
  need(git('write-tree') === tree, 'staged tree differs from the replay');
  return record;
}

export function checkReadyBranch(env = process.env, publicationBranch) {
  const c = context(env);
  if (!c) return null;
  need(publicationBranch !== c.ready.branch, 'source branch must differ from the publication branch');
  const record = read(path.join(c.artifacts, 'ready-branch.json'));
  need(record.source_branch === c.ready.branch && record.source_head === c.ready.head && record.target === c.ready.target &&
    [record.source_base, record.base, record.replay_head, record.tree].every(sha), 'invalid import record');
  need(c.git('rev-parse', record.replay_head + '^{tree}') === record.tree &&
    c.git('merge-base', record.source_head, record.base) === record.source_base, 'import record differs from Git');
  c.source();
  return record;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const action = process.argv[2];
    need((process.argv.length === 3 || action === 'check' && process.argv.length === 4) &&
      ['import', 'check', 'guard'].includes(action), 'use ready:branch import|guard|check [publication-branch]');
    if (action === 'guard') {
      const host = read(process.env.LAUNCH_CLAIM_FILE);
      if (host.ticket?.readyBranch) {
        console.log('<signal:READY_BRANCH_STOP>Prepared work cannot enter a coder step.</signal:READY_BRANCH_STOP>');
        process.exitCode = 2;
      }
    } else if (action === 'import') importReadyBranch();
    else checkReadyBranch(process.env, process.argv[3]);
  } catch (error) { console.error(error.message); process.exitCode = error.exitCode ?? 2; }
}
