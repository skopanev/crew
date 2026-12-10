// Resolve a version for each new run. Existing runs keep their detached runtime path.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';

const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args],
  {encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe']}).trim();
export function validateEngine(engine) {
  if (engine !== undefined && (typeof engine !== 'string' || !engine.trim() || engine.includes('\0') || engine.startsWith('-'))) {
    throw new Error('engine must name an absolute runtime path or a Git tag');
  }
}
export function engineVersion(engine) {
  validateEngine(engine);
  const pointer = path.join(path.dirname(root), 'current-runtime');
  let directory = root, ref = 'HEAD';
  if (engine?.startsWith('~/')) engine = path.join(process.env.HOME, engine.slice(2));
  if (engine && path.isAbsolute(engine)) directory = fs.realpathSync(engine);
  else if (engine) ref = 'refs/tags/' + engine;
  else if (fs.existsSync(pointer)) directory = fs.realpathSync(pointer);
  const commit = git(directory, 'rev-parse', '--verify', ref + '^{commit}');
  const worktrees = git(directory, 'worktree', 'list', '--porcelain').split('\n\n');
  const detached = worktrees.find(block => block.includes('\nHEAD ' + commit + '\n') && block.includes('\ndetached') &&
    !git(block.split('\n')[0].slice('worktree '.length), 'status', '--porcelain', '--untracked-files=no'));
  let runtime = detached?.split('\n')[0].slice('worktree '.length);
  if (!runtime) {
    runtime = path.join(directory, '.medulla', 'engines', commit);
    fs.mkdirSync(path.dirname(runtime), {recursive: true});
    try { git(directory, 'worktree', 'add', '--detach', runtime, commit); }
    catch (error) { if (!fs.existsSync(runtime) || git(runtime, 'rev-parse', 'HEAD') !== commit) throw error; }
  }
  runtime = fs.realpathSync(runtime);
  if (git(runtime, 'status', '--porcelain', '--untracked-files=no')) throw new Error('Selected engine runtime has modified tracked files');
  let version = commit.slice(0, 7);
  try { version = git(runtime, 'describe', '--tags', '--exact-match', 'HEAD'); } catch {}
  return {root: runtime, commit, version};
}
export function engineFile(file, engine) {
  const relative = path.relative(root, file);
  if (relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative)) return path.join(engine.root, relative);
  // A bundled definition can name an older detached worktree. The selected engine owns that definition.
  try {
    const source = git(path.dirname(file), 'rev-parse', '--show-toplevel');
    const common = cwd => fs.realpathSync(git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
    if (common(source) === common(root)) return path.join(engine.root, path.relative(source, file));
  } catch {}
  return file;
}
