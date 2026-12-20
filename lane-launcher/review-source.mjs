// Rebuild the private source in a temporary bare repository. Only the target objects come from the main checkout.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {hash, need, plain} from './group-repair.mjs';

export function reviewGit(tmp, repo, head, tester, allowClean = false) {
  const env = {PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0'};
  const run = (args, encoding) => spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args],
    {cwd: tmp, env, timeout: 60000, encoding});
  const git = (...args) => {
    const result = run(args, 'utf8');
    if (args[0] === 'merge-tree' && args.includes('-z')) {
      const [tree, ...paths] = result.stdout?.split('\0').filter(Boolean) ?? [];
      need(!result.error && !result.signal && !result.stderr && /^[a-f0-9]{40}$/.test(tree) &&
        (result.status === 1 && paths.length || (tester || allowClean) && result.status === 0 && !paths.length),
      'Expected a source merge tree and its exact conflict paths');
      return [tree, ...paths];
    }
    need(!result.error && result.status === 0, 'Unexpected Git result for ' + args[0]);
    return args.includes('-z') ? result.stdout.split('\0').filter(Boolean) : result.stdout.trim();
  };
  const objects = git('-C', repo.path, 'rev-parse', '--path-format=absolute', '--git-path', 'objects');
  need(!objects.includes(path.delimiter) && fs.realpathSync(objects) === objects &&
    git('-C', repo.path, 'rev-parse', '--is-shallow-repository') === 'false', 'Need a complete repository');
  git('init', '--bare', '--template=', '.');
  env.GIT_ALTERNATE_OBJECT_DIRECTORIES = objects;
  if (tester) {
    const source = plain(path.join(tester.evidence, 'source.bundle'));
    need(hash(source) === tester.sourceHash, 'The private source changed');
    fs.writeFileSync(path.join(tmp, 'source.bundle'), source, {flag: 'wx', mode: 0o600});
    git('bundle', 'verify', 'source.bundle');
    need(git('bundle', 'unbundle', 'source.bundle') === head + ' HEAD' &&
      git('rev-parse', head + '^{tree}') === tester.sourceTree, 'Different private source');
  }
  // Keep the final newline and the exact binary patch bytes for the independent review.
  git.patch = (from, to, file) => {
    const result = run(['--literal-pathspecs', 'diff', '--binary', '--full-index', '--no-renames',
      '--no-ext-diff', '--no-textconv', from, to, '--', file], 'buffer');
    need(!result.error && result.status === 0 && !result.stderr.length && result.stdout.length,
      'Cannot read the exact patch');
    return result.stdout;
  };
  return git;
}

export function unpackResolution(git, tmp, bundle, fix, tree) {
  fs.writeFileSync(path.join(tmp, 'fix.bundle'), bundle, {flag: 'wx', mode: 0o600});
  git('bundle', 'verify', 'fix.bundle');
  const ref = git('bundle', 'unbundle', 'fix.bundle');
  need(ref.startsWith(fix + ' refs/heads/') && !ref.includes('\n') &&
    git('rev-parse', fix + '^{tree}') === tree, 'Wrong conflict resolution or parents');
  git('check-ref-format', ref.slice(fix.length + 1));
}
