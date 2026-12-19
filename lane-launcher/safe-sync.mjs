// Refresh the sources and shared CBM for one lane.
import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {session} from '../lane/bridge/cbm-probe.mjs';
import {readSharedIndex} from '../lane/bridge/cbm-read-only.mjs';
import {withFileLock} from '../planning-joppa/file-lock.mjs';

const execute = promisify(execFile);
const git = async (repo, ...args) => (await execute('git', ['-C', repo, ...args], {timeout: 120000,
  maxBuffer: 8 * 1024 * 1024})).stdout.trim();
const seconds = start => ((performance.now() - start) / 1000).toFixed(1);
const within = (root, name) => {
  const relative = path.relative(root, name);
  return relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative);
};

async function tool(call, name, args) {
  const reply = await call('tools/call', {name, arguments: args}, 600);
  const value = reply.structuredContent ?? JSON.parse(reply.content.find(row => row.type === 'text').text);
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.error)
    throw new Error('CBM ' + name + ' failed: ' + JSON.stringify(value));
  return value;
}

// Each list names the complete inputs for one run. A dependency's own build does not run here.
export function syncInputs(repositories, selected) {
  const refs = new Set();
  if (!repositories.some(repo => Object.hasOwn(repo, 'syncDependencies') || Object.hasOwn(repo, 'syncRefs')))
    return {repositories, refs};
  const known = new Map(repositories.map(repo => [repo.id, repo]));
  if (known.size !== repositories.length) throw new Error('Duplicate repository ID in sync inputs');
  for (const repo of repositories) {
    const {id, syncDependencies, syncRefs = []} = repo;
    if (typeof id !== 'string' || !id.trim() || !Array.isArray(syncDependencies) || !Array.isArray(syncRefs))
      throw new Error('Set syncDependencies on each repository and use lists of repository IDs');
    const inputs = [id, ...syncDependencies, ...syncRefs];
    if (new Set(inputs).size !== inputs.length || inputs.some(key => !known.has(key)))
      throw new Error('Unknown, duplicate or self dependency for ' + id);
  }
  if (selected === null) return {repositories, refs};
  const target = known.get(selected?.id);
  if (!target || target.path !== selected.path || target.targetBranch !== selected.targetBranch)
    throw new Error('The selected source does not match the repository configuration');
  for (const id of target.syncRefs ?? []) refs.add(id);
  const required = new Set([target.id, ...target.syncDependencies, ...refs]);
  return {repositories: repositories.filter(repo => required.has(repo.id)), refs};
}

async function sync(repo, call, config, optional, mode, refOnly) {
  const start = performance.now(), name = path.basename(repo), filename = path.join(repo, '.git/sync.lock');
  console.log('[sync] waiting for ' + name);
  fs.closeSync(fs.openSync(filename, 'a', 0o600));
  return withFileLock(filename, async () => {
    const begun = performance.now(), target = config.targetBranch;
    if (typeof target !== 'string' || !target || target.startsWith('-') || target === 'HEAD')
      throw new Error(repo + ': configuration must set targetBranch');
    await git(repo, 'check-ref-format', 'refs/heads/' + target);
    if (refOnly) {
      // The consumer reads committed objects only. Never check out a ref-only dependency.
      await git(repo, 'fetch', '--no-recurse-submodules', '--no-tags', '--no-write-fetch-head', 'origin',
        `refs/heads/${target}:refs/remotes/origin/${target}`);
      const sha = await git(repo, 'rev-parse', '--verify', `refs/remotes/origin/${target}^{commit}`);
      console.log(`[sync] ${name} ${target} ${sha.slice(0, 12)} remote ref only`);
      return true;
    }
    if (await git(repo, 'status', '--porcelain')) throw new Error(repo + ' has local changes; startup refused');
    await git(repo, 'fetch', 'origin', `refs/heads/${target}:refs/remotes/origin/${target}`);
    await git(repo, 'merge-base', '--is-ancestor', 'HEAD', 'origin/' + target);
    const current = await git(repo, 'branch', '--show-current');
    if (current && current !== target) {
      let exists = true;
      try { await git(repo, 'show-ref', '--verify', '--quiet', 'refs/heads/' + target); }
      catch (error) { if (error.code !== 1) throw error; exists = false; }
      if (exists) {
        await git(repo, 'merge-base', '--is-ancestor', target, 'origin/' + target);
        await git(repo, 'checkout', target);
      } else await git(repo, 'checkout', '-b', target, 'origin/' + target);
    }
    await git(repo, 'merge', '--ff-only', 'origin/' + target);
    const sha = await git(repo, 'rev-parse', 'HEAD');
    if (sha !== await git(repo, 'rev-parse', 'origin/' + target)) throw new Error(repo + ' is ahead of origin/' + target);
    const cbm = performance.now();
    console.log(`[sync] ${name} ${target} ${sha.slice(0, 12)}; wait ${((begun - start) / 1000).toFixed(1)}s · Git ${seconds(begun)}s; ${mode === 'read-only' ? 'reading existing shared CBM' : 'updating shared CBM'}`);
    let available = true;
    try {
      if (mode === 'read-only') await readSharedIndex(call, repo, config);
      else {
        const project = config.cbmProject;
        const result = await tool(call, 'index_repository', {repo_path: repo, name: project, mode: 'moderate', persistence: false});
        if (result.status !== 'indexed' || result.project !== project) throw new Error('CBM did not complete indexing ' + name);
        const status = await tool(call, 'index_status', {project, format: 'json'});
        if (status.status !== 'ready' || status.root_path !== repo) throw new Error('CBM is not ready for ' + name);
      }
    } catch (error) {
      if (!optional) throw error;
      available = false;
      console.log(`[sync] ${name}: CBM unavailable: ${error.message}. Continue with source reads.`);
    }
    if (await git(repo, 'rev-parse', 'HEAD') !== sha || await git(repo, 'status', '--porcelain'))
      throw new Error(repo + ' changed during CBM refresh; startup refused');
    console.log(`[sync] ${name}: ${available ? 'Git and shared CBM ready' : 'Git ready. CBM skipped'} · CBM ${seconds(cbm)}s · total ${seconds(start)}s`);
    return available;
  }, {timeoutMs: null});
}

export async function main(source, connector, image = null, selected = null) {
  const mode = process.env.LANE_CBM_MODE ?? 'refresh';
  if (!['refresh', 'read-only'].includes(mode)) throw new Error('LANE_CBM_MODE must be refresh or read-only');
  const root = fs.realpathSync(source), configured = JSON.parse(process.env.LANE_REPOSITORIES_JSON || '[]');
  const {repositories, refs} = syncInputs(configured, selected);
  const settings = new Map(repositories.map(item => [fs.realpathSync(item.path), item]));
  if (refs.size && settings.size !== repositories.length) throw new Error('Duplicate canonical source directory');
  if (!settings.size) throw new Error('LANE_REPOSITORIES_JSON names no configured repositories');
  if ([...settings.keys()].some(repo => !within(root, repo) || !fs.statSync(path.join(repo, '.git'), {throwIfNoEntry: false})?.isDirectory()))
    throw new Error('Configured repositories must be Git directories inside sourceRoot');
  const optional = process.env.LANE_CBM_REQUIRED === 'false', connected = performance.now();
  let connection, available = true, serial = Promise.resolve();
  console.log('[sync] connecting shared CBM');
  try {
    try {
      if (!connector) throw new Error('No shared CBM connector');
      connection = await session(connector, image);
      console.log('[sync] shared CBM connected · init ' + seconds(connected) + 's');
    } catch (error) {
      if (!optional) throw error;
      available = false;
      console.log('[sync] CBM unavailable: ' + error.message + '. Continue with Git refresh.');
    }
    const call = (...args) => {
      const next = serial.then(async () => {
        if (!available) throw new Error('Shared CBM is unavailable');
        try { return await connection.call(...args); }
        catch (error) { available = false; throw error; }
      });
      serial = next.catch(() => {});
      return next;
    };
    const entries = [...settings].sort(([a], [b]) => a.localeCompare(b)), failures = [];
    let cursor = 0, skipped = false;
    await Promise.all(Array.from({length: Math.min(4, entries.length)}, async () => {
      for (;;) {
        const index = cursor++;
        if (index >= entries.length) return;
        const [repo, config] = entries[index];
        try { if (!await sync(repo, call, config, optional, mode, refs.has(config.id))) skipped = true; }
        catch (error) { failures.push({repo, error}); }
      }
    }));
    if (failures.length) {
      const error = new Error(failures.map(({repo, error}) => path.basename(repo) + ': ' + error.message).join('; '));
      error.timedOut = failures.every(({error}) => error.name === 'TimeoutError');
      throw error;
    }
    return !available || skipped;
  } finally { connection?.close(); }
}

if (import.meta.main) {
  try {
    if (![2, 3].includes(process.argv.length - 2)) throw new Error('Use sources:sync SOURCE_ROOT CONNECTOR [IMAGE]');
    const selected = process.env.LANE_REPOSITORY_JSON ? JSON.parse(process.env.LANE_REPOSITORY_JSON) : null;
    process.exitCode = await main(process.argv[2], process.argv[3], process.argv[4], selected) ? 76 : 0;
  } catch (error) { console.error('[sync] ' + error.message); process.exitCode = error.timedOut || error.name === 'TimeoutError' ? 75 : 2; }
}
