// Recompute the refresh from the original archive. The import record cannot authorize a file.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {hash, plain} from './group-repair.mjs';
import {completeImports, frozenFiles} from './retest-imports.mjs';

const platform = 'tester/cloud-platform.mjs';
const policy = 'tester/crew-imports.mjs';
const check = (ok, text) => { if (!ok) throw Error(text); };

function repository(root) {
  check(path.isAbsolute(root) && fs.realpathSync(root) === root, 'Expected the runner checkout');
  return (...args) => execFileSync('git', args, {cwd: root, timeout: 15000, maxBuffer: 64 << 20,
    env: {PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0'}});
}

function pinnedFiles(git, root, commit, staging) {
  check(typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit) &&
    git('cat-file', '-t', commit).toString().trim() === 'commit', 'Expected a runner commit');
  if (staging) check(git('rev-parse', 'HEAD').toString().trim() === commit, 'The installed runner commit changed');
  else git('merge-base', '--is-ancestor', commit, 'HEAD');
  const tree = new Map(git('ls-tree', '-rz', commit).toString().split('\0').map(row => {
    const [entry, name] = row.split('\t');
    return [name, entry];
  }));
  return (name, mode = 0o644) => {
    check(/^([A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(name) &&
      !name.split('/').some(part => part === '.' || part === '..') &&
      tree.get(name)?.startsWith('100' + mode.toString(8) + ' blob '), 'Invalid runner path or mode');
    const bytes = git('cat-file', 'blob', commit + ':' + name);
    if (staging) {
      const file = path.join(root, name);
      check(plain(file).equals(bytes) && (fs.statSync(file).mode & 0o111 ? 0o755 : 0o644) === mode,
        'Installed runner file differs from its commit');
    }
    return bytes;
  };
}

// A legacy platform update has no commit pin. Verify the archived bytes at that path in reachable history.
function legacyPlatform(git, next, nextSource) {
  const bytes = frozenFiles(next, nextSource).get(platform);
  const oid = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
  const log = git('log', '--format=', '--raw', '--no-abbrev', '--no-renames', '--full-history', '-m',
    'HEAD', '--', platform).toString().split('\n');
  check(log.some(line => {
    const [entry, name] = line.split('\t'), [, mode, , after] = entry.split(' ');
    return name === platform && mode === '100644' && after === oid;
  }), 'Unknown historical runner platform');
  return bytes;
}

function reasonFor(blob) {
  const rows = [...blob(policy).toString().matchAll(/^export const IMPORTS_REASON = '([^'\\\r\n]+)';$/gm)];
  check(rows.length === 1, 'Expected one pinned import reason');
  return rows[0][1];
}

export function verifyRetestRefresh(previous, next, root, imports, options) {
  const {source, nextSource, staging = false, requested, requestedAdded = new Map()} = options;
  const files = frozenFiles(previous, source), git = repository(root);
  const members = new Map(previous.map(row => [row.name, row]));
  const changed = new Set(), replaced = {}, added = {};
  const legacy = !staging && imports === null;
  const commit = imports === null && staging ? git('rev-parse', 'HEAD').toString().trim() : imports?.crew_commit;
  const blob = legacy ? null : pinnedFiles(git, root, commit, staging);

  function install(name, bytes, seed) {
    const before = members.get(name), sha256 = hash(bytes);
    check(!changed.has(name) && (seed || name.startsWith('tester/')) &&
      (!before || before.mode === 0o644 || seed && requested?.has(name)), 'Invalid runner replacement');
    if (before?.sha256 === sha256) {
      check(seed, 'The pinned file lacks a required export');
      return;
    }
    if (!seed) {
      if (before) replaced[name] = {before: before.sha256, after: sha256};
      else added[name] = sha256;
    }
    changed.add(name);
    files.set(name, bytes);
    members.set(name, {name, mode: before?.mode ?? 0o644, sha256});
  }

  if (requested === undefined) {
    const current = members.get(platform);
    check(current && !requestedAdded.size, 'Invalid platform refresh');
    if (!legacy) install(platform, blob(platform), true);
    else if (!equal(current, next.find(row => row.name === platform))) {
      install(platform, legacyPlatform(git, next, nextSource), true);
    }
  } else {
    // Runner and infrastructure plans supply their independently reviewed seed changes only at staging.
    check(staging && requested instanceof Map && requestedAdded instanceof Map, 'Unexpected runner plan');
    for (const [name, pins] of requested) {
      const before = members.get(name);
      check(before && [0o644, 0o755].includes(before.mode), 'Missing runner plan member');
      const bytes = blob(name, before.mode);
      check(equal(pins, [before.sha256, hash(bytes)]), 'Different runner plan pins');
      install(name, bytes, true);
    }
    for (const name of requestedAdded.keys()) {
      check(name.startsWith('tester/') && !members.has(name), 'Invalid runner plan addition');
    }
  }
  // An old image update could leave missing imports. Replay its exact file changes so the next update can repair it.
  // Staging, recorded updates and the final result still require a complete runner.
  if (!legacy || options.requireComplete) completeImports(files, name => {
    check(!legacy && !changed.has(name), 'Unresolved or unrecorded runner import');
    const bytes = blob(name);
    if (requestedAdded.has(name)) check(requestedAdded.get(name) === hash(bytes), 'Different runner addition pin');
    install(name, bytes, requestedAdded.has(name));
  });
  for (const name of requestedAdded.keys()) check(changed.has(name), 'Unnecessary runner addition');
  const expected = [...members.keys()].sort().map(name => members.get(name));
  check(equal(expected, next), 'Different retest runner files or digests');
  const record = changed.size && !legacy ? {reason: reasonFor(blob), crew_commit: commit, replaced, added} : null;
  if (staging) check(git('rev-parse', 'HEAD').toString().trim() === commit, 'The runner changed during staging');
  check(equal(record, imports), 'Different retest import record');
  return true;
}
