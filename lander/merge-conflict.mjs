import {spawnSync} from 'node:child_process';

const oid = value => typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);

// Compare pinned commits locally. The caller must verify both live refs before acting on the result.
export function checkMergeConflict(checkout, target, head, {migrationRenumber = false, env = process.env} = {}) {
  const unknown = {ok: false, conflict: false, paths: []};
  if (typeof checkout !== 'string' || !checkout || checkout.includes('\0') ||
      !oid(target) || !oid(head) || target.length !== head.length) return unknown;
  const result = spawnSync('git', ['--no-replace-objects', 'merge-tree', '--write-tree', '--name-only',
    '--no-messages', '-z', target, head], {cwd: checkout, timeout: 30000, encoding: 'utf8',
    env: {...env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0'}});
  if (result.error || result.signal || result.stderr || !result.stdout?.endsWith('\0')) return unknown;
  const [tree, ...files] = result.stdout.slice(0, -1).split('\0');
  if (!oid(tree) || tree.length !== head.length) return unknown;
  if (result.status === 0 && !files.length) return {ok: true, conflict: false, paths: []};
  if (result.status !== 1 || files.some(file => !file || file.includes('\uFFFD'))) return unknown;
  const paths = files.filter(file => !migrationRenumber || !file.startsWith('packages/db/migrations/'));
  return paths.length ? {ok: true, conflict: true, paths} : unknown;
}
