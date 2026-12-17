// Test the pending head against a live candidate. Never merge that candidate into a repair.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {isDeepStrictEqual, promisify} from 'node:util';
import {readLanderInput} from '../planning-joppa/lander-input.mjs';
import {alive, read} from './runtime.mjs';
import {repositoryGit} from './publication-guard.mjs';

const exec = promisify(execFile);
const oid = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

function activeCandidate(folder, config, repo) {
  const artifacts = path.join(folder, 'artifacts');
  try {
    if (fs.existsSync(path.join(folder, 'outcome.json')) || fs.existsSync(path.join(artifacts, 'release.json')) ||
        fs.existsSync(path.join(artifacts, 'result.json'))) return;
    const pid = Number(fs.readFileSync(path.join(folder, '.lock'), 'utf8').trim());
    if (!alive(pid) || read(path.join(artifacts, 'claim.json')).status !== 'confirmed') return;
    const state = read(path.join(artifacts, 'lander.json'));
    if (state.repository !== repo.id || state.target !== repo.targetBranch || state.pending || state.landed ||
        readLanderInput(artifacts)?.assignment.workspace !== config.workspace) return;
    const {base, checkout, checked, dev, ino} = state;
    if (![base, checked?.commit, checked?.tree].every(value => oid.test(value)) || checked.commit === base ||
        !path.isAbsolute(checkout) || fs.realpathSync(checkout) !== checkout) return;
    const stat = fs.lstatSync(checkout);
    if (!stat.isDirectory() || stat.dev !== dev || stat.ino !== ino) return;
    return {base, checkout, commit: checked.commit, tree: checked.tree, pid, dev, ino};
  } catch (error) {
    // A missing or unreadable snapshot cannot prove a conflict.
    if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') console.error('Cannot read landing candidate', error.code);
  }
}

// Keep merge-tree objects and any missing repair objects in a temporary bare repository.
async function overlap(config, repo, repair, {base, checkout, commit, tree}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-merge-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, {GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0'});
  const git = async (...args) => (await exec('git', args, {cwd: dir, env, timeout: 15000,
    encoding: 'latin1', maxBuffer: 8 * 1024 * 1024})).stdout;
  try {
    await git('init', '--bare', '--template=', '--object-format=' + (commit.length === 64 ? 'sha256' : 'sha1'));
    const objects = path.join(checkout, '.git', 'objects');
    const source = await repositoryGit(config, repo, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
    if (![source, objects].every(p => path.isAbsolute(p) && !/[\r\n]/.test(p))) throw new Error('Invalid object path');
    fs.mkdirSync(path.join(dir, 'objects/info'), {recursive: true});
    fs.writeFileSync(path.join(dir, 'objects/info/alternates'), source + '\n' + objects + '\n');
    if ((await git('rev-parse', '--verify', commit + '^{tree}')).trim() !== tree) return false;
    await git('merge-base', '--is-ancestor', base, commit);
    const changed = new Set((await git('diff', '--name-only', '--no-renames', '-z', base, commit, '--')).split('\0').filter(Boolean));
    if (!changed.size) return false;
    try { await git('cat-file', '-e', repair.head + '^{commit}'); }
    catch {
      const ref = 'refs/heads/' + repair.branch;
      await git('check-ref-format', ref);
      const origin = await repositoryGit(config, repo, ['remote', 'get-url', 'origin']);
      await repositoryGit(config, {path: dir}, ['fetch', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance',
        '--', origin, ref + ':refs/heads/repair']);
      if ((await git('rev-parse', 'refs/heads/repair')).trim() !== repair.head) return false;
    }
    try { await git('merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', commit, repair.head); }
    catch (error) {
      if (error.code !== 1) throw error;
      const [treeId, ...paths] = error.stdout.split('\0');
      return oid.test(treeId) && paths.some(file => changed.has(file));
    }
    return false;
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
}

export async function deferConflictingRepair(config, repo, repair) {
  const root = fs.realpathSync(config.repairDelivery.runsFolder);
  for (const entry of fs.readdirSync(root, {withFileTypes: true})) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const folder = path.join(root, entry.name);
    let current = activeCandidate(folder, config, repo);
    for (let attempt = 0; current && attempt < 2; attempt++) {
      let conflict;
      try { conflict = await overlap(config, repo, repair, current); }
      catch (error) {
        console.error('Cannot compare the repair with the landing candidate', error.code ?? 'Git error');
      }
      const next = activeCandidate(folder, config, repo);
      if (!isDeepStrictEqual(current, next)) { current = next; continue; }
      if (conflict) throw Object.assign(new Error('Repair conflicts with a path changed by the active landing candidate'),
        {code: 'REPAIR_CONFLICT_PENDING', rejected: true});
      break;
    }
  }
}
