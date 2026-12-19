import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {command} from './runtime.mjs';

const require = (condition, message) => { if (!condition) throw new Error(message); };
export const exists = file => { try { fs.lstatSync(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } };

// A checkout can borrow objects through .git/objects/info/alternates. Retained evidence must stand alone:
// repack with the repository as the only allowed source, then remove the pointer. The strict check stays in force.
// `allowed` lists the sources a lane can borrow from: the host objects of its repository and the same path
// as the container sees it. Every safety check of laneGit runs before any Git command of this function.
export function consolidateAlternates(checkout, allowed) {
  const dotGit = path.join(checkout, '.git'), alternates = path.join(dotGit, 'objects', 'info', 'alternates');
  if (!exists(alternates)) return;
  require(Array.isArray(allowed) && allowed.every(source => typeof source === 'string' && path.isAbsolute(source)) && allowed.length,
    'The alternate sources of the repository are required');
  // The guards of laneGit run first; the alternates pointer itself is the one tolerated deviation here.
  const git = laneGit(checkout, {allowAlternates: true, allowInProgress: true});
  // A symlinked pointer or a symlinked object directory can aim a host write at another file: refuse it first.
  const plain = file => { const stat = fs.lstatSync(file); return stat.isFile() && !stat.isSymbolicLink() && fs.realpathSync(file) === file; };
  for (const dir of [path.join(dotGit, 'objects'), path.join(dotGit, 'objects', 'info'), path.dirname(alternates)]) {
    const stat = fs.lstatSync(dir);
    require(stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync(dir) === dir, 'checkout has a symlinked object directory');
  }
  require(plain(alternates), 'the alternates pointer is a symlink');
  const pack = path.join(dotGit, 'objects', 'pack');
  if (exists(pack)) {
    const stat = fs.lstatSync(pack);
    require(stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync(pack) === pack, 'checkout has a symlinked pack directory');
  }
  const sources = fs.readFileSync(alternates, 'utf8').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  require(sources.length === 1 && allowed.includes(sources[0]),
    'checkout borrows objects from an unexpected source (kept for inspection)');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, {GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0',
    // The pointer can name the container path of the repository. The host path of the same repository gives the objects.
    GIT_ALTERNATE_OBJECT_DIRECTORIES: allowed[0]});
  execFileSync('git', ['--git-dir', dotGit, `--work-tree=${checkout}`, '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=/dev/null', 'repack', '-a', '-d', '-q'],
    {cwd: checkout, encoding: 'utf8', timeout: 120_000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'ignore', 'ignore'], env});
  fs.rmSync(alternates, {force: true});
  // Connectivity proof: the checkout stands alone after the pointer is gone.
  git('rev-parse', '--verify', 'HEAD^{commit}');
  git('rev-parse', '--verify', 'HEAD^{tree}');
}

// The host objects of the repository of a run, and the same path as the container of the lane sees it.
export const alternateSources = run => [path.join(run.repository.path, '.git', 'objects'),
  path.posix.join('/workspace', path.basename(run.config.sourceRoot),
    path.relative(run.config.sourceRoot, run.repository.path), '.git', 'objects')];

// Git for an agent-written checkout. Refuse redirecting or executable configuration before any Git command.
export function laneGit(checkout, options = {}) {
  return checkedGit(checkout, options, false);
}

// Only the host source can use an empty per-worktree config. Never return a command runner for it.
export function readInitialSource(source, base, env, allowAbsent = false) {
  require(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(base), 'invalid source base');
  const dot = path.join(source, '.git'), file = path.join(dot, 'config'), local = path.join(dot, 'config.worktree');
  const snapshot = () => {
    const ids = [source, dot, file, local].map((item, index) => {
      const s = fs.lstatSync(item, {throwIfNoEntry: false});
      if (item === local && allowAbsent && !s) return null;
      require(s && fs.realpathSync(item) === item && s.uid === process.getuid() && !(s.mode & 0o022) &&
        (index < 2 ? s.isDirectory() : s.isFile() && s.nlink === 1) && (item !== local || s.size === 0),
      'expected an owned source with a plain empty config.worktree');
      return [s.dev, s.ino, index < 2 ? null : s.ctimeMs, s.mode];
    });
    return createHash('sha256').update(JSON.stringify(ids)).update(fs.readFileSync(file)).digest('hex');
  };
  const fingerprint = snapshot();
  const keys = command('git', ['config', '--file', file, '--no-includes', '--list', '--name-only']);
  const enabled = allowAbsent && !exists(local) && !/^extensions\.worktreeconfig$/im.test(keys) ? null :
    command('git', ['config', '--file', file, '--no-includes', '--type=bool',
    '--get-all', 'extensions.worktreeConfig']);
  require(enabled === null || enabled === 'true', 'the source needs one enabled worktreeConfig setting');
  const git = checkedGit(source, {env}, true);
  require(snapshot() === fingerprint, 'source configuration changed before inspection');
  const origin = git('remote', 'get-url', 'origin');
  const sourceBase = git('rev-parse', '--verify', base + '^{commit}');
  require(sourceBase === base && snapshot() === fingerprint, 'source base or configuration changed');
  return {origin, sourceBase, fingerprint};
}

function checkedGit(checkout, options, emptySourceConfig) {
  // Host recovery can preserve an unfinished operation. Retained reuse keeps the strict default.
  const {metadataOnly = false, allowInProgress = false, allowAlternates = false, ...executionOptions} = options;
  require(typeof metadataOnly === 'boolean', 'metadataOnly must be a boolean');
  require(typeof allowInProgress === 'boolean', 'allowInProgress must be a boolean');
  require(typeof allowAlternates === 'boolean', 'allowAlternates must be a boolean');
  const stat = fs.lstatSync(checkout);
  require(stat.isDirectory() && fs.realpathSync(checkout) === checkout, 'checkout is not a plain directory');
  const dotGit = path.join(checkout, '.git');
  require(fs.lstatSync(dotGit).isDirectory(), 'checkout has no private .git directory');
  for (const name of ['objects/info/alternates', 'commondir', 'config.worktree', 'rebase-merge', 'rebase-apply',
    'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'index.lock']) {
    require(metadataOnly && name === 'index.lock' || allowInProgress &&
      ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'].includes(name) ||
      allowAlternates && name === 'objects/info/alternates' ||
      emptySourceConfig && name === 'config.worktree' || !exists(path.join(dotGit, name)), `checkout has .git/${name}`);
  }
  // Agents can write .git/config. Read it as a plain file first: Git status would run a filter it names.
  const keys = command('git', ['config', '--file', path.join(dotGit, 'config'), '--no-includes', '--list', '--name-only'])
    .split('\n').filter(key => /^(filter|include|includeif)\./i.test(key) ||
      (emptySourceConfig ? /^(core\.worktree|url\..*\.insteadof)$/i : /^extensions\.worktreeconfig$/i).test(key));
  require(!keys.length, `checkout .git/config sets ${keys.join(', ')}`);
  // Explicit paths: a local core.worktree or hook setting written by an agent must not steer host Git.
  return (...args) => {
    require(!metadataOnly || args.length === 3 && (args[0] === 'rev-parse' && args[1] === '--verify' &&
      ['HEAD^{commit}', 'HEAD^{tree}'].includes(args[2]) ||
      args[0] === 'symbolic-ref' && args[1] === '-q' && args[2] === 'HEAD'), 'Only read-only HEAD metadata commands are permitted');
    const output = execFileSync('git', ['--no-optional-locks', `--git-dir=${dotGit}`, `--work-tree=${checkout}`,
      '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args],
    {cwd: checkout, encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'], ...executionOptions});
    return typeof output === 'string' ? output.trim() : output;
  };
}
