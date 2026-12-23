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

// A Tester repair exists only in the retained bundle. Verify a private copy before adding any alternate objects.
async function loadTesterBundle(git, dir, artifacts, head) {
  const saved = path.join(artifacts, 'source.bundle'), file = path.join(dir, 'source.bundle');
  const stat = fs.lstatSync(saved, {bigint: true});
  if (!stat.isFile() || stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o022n) || fs.realpathSync(saved) !== saved)
    throw Error('Invalid Tester source bundle');
  await fs.promises.copyFile(saved, file, fs.constants.COPYFILE_EXCL);
  const current = fs.lstatSync(saved, {bigint: true});
  if (stat.dev !== current.dev || stat.ino !== current.ino || stat.ctimeNs !== current.ctimeNs ||
      await git('bundle', 'list-heads', file) !== head + ' HEAD\n')
    throw Error('Tester source bundle differs from the repair');
  await git('bundle', 'verify', file);
  await git('bundle', 'unbundle', file);
  if ((await git('rev-parse', '--verify', head + '^{commit}')).trim() !== head)
    throw Error('Missing Tester repair commit');
}

// Keep merge-tree objects and any missing repair objects in a temporary bare repository.
async function overlap(config, repo, repair, {base, checkout, commit, tree}, testerArtifacts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-merge-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, {GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0'});
  const git = async (...args) => (await exec('git', args, {cwd: dir, env, timeout: 15000,
    encoding: 'latin1', maxBuffer: 8 * 1024 * 1024})).stdout;
  try {
    await git('init', '--bare', '--template=', '--object-format=' + (commit.length === 64 ? 'sha256' : 'sha1'));
    if (testerArtifacts) await loadTesterBundle(git, dir, testerArtifacts, repair.head);
    const objects = path.join(checkout, '.git', 'objects');
    const source = await repositoryGit(config, repo, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
    if (![source, objects].every(p => path.isAbsolute(p) && !/[\r\n]/.test(p))) throw new Error('Invalid object path');
    fs.mkdirSync(path.join(dir, 'objects/info'), {recursive: true});
    fs.writeFileSync(path.join(dir, 'objects/info/alternates'), source + '\n' + objects + '\n');
    if ((await git('rev-parse', '--verify', commit + '^{tree}')).trim() !== tree)
      throw Error('The active candidate tree changed');
    await git('merge-base', '--is-ancestor', base, commit);
    const changed = new Set((await git('diff', '--name-only', '--no-renames', '-z', base, commit, '--')).split('\0').filter(Boolean));
    if (!changed.size) return false;
    if (!testerArtifacts) {
      try { await git('cat-file', '-e', repair.head + '^{commit}'); }
      catch {
        const ref = 'refs/heads/' + repair.branch;
        await git('check-ref-format', ref);
        const origin = await repositoryGit(config, repo, ['remote', 'get-url', 'origin']);
        await repositoryGit(config, {path: dir}, ['fetch', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance',
          '--', origin, ref + ':refs/heads/repair']);
        if ((await git('rev-parse', 'refs/heads/repair')).trim() !== repair.head) return false;
      }
    }
    try {
      const output = await git('merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', commit, repair.head);
      if (testerArtifacts && (!output.endsWith('\0') || !oid.test(output.slice(0, -1)))) throw Error('Missing merge tree');
    }
    catch (error) {
      if (error.code !== 1) throw error;
      const [treeId, ...paths] = error.stdout.split('\0');
      if (!oid.test(treeId) || !paths[0] || paths.at(-1) !== '') throw Error('Incomplete merge result');
      return paths.some(file => changed.has(file));
    }
    return false;
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
}

export async function deferConflictingRepair(config, repo, repair, testerArtifacts) {
  const root = fs.realpathSync(config.repairDelivery.runsFolder);
  for (const entry of fs.readdirSync(root, {withFileTypes: true})) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const folder = path.join(root, entry.name);
    let current = activeCandidate(folder, config, repo);
    for (let attempt = 0; current && attempt < 2; attempt++) {
      let conflict;
      try { conflict = await overlap(config, repo, repair, current, testerArtifacts); }
      catch (error) {
        console.error('Cannot compare the repair with the landing candidate', error.code ?? 'Git error');
      }
      const next = activeCandidate(folder, config, repo);
      if (!isDeepStrictEqual(current, next)) {
        if (!testerArtifacts || !next || !attempt) { current = next; continue; }
        conflict = undefined;
      }
      if (testerArtifacts && conflict === undefined)
        throw Object.assign(new Error('Cannot verify the Tester repair against the active landing candidate'),
          {code: 'REPAIR_CHECK_UNAVAILABLE', rejected: true});
      if (conflict) throw Object.assign(new Error('Repair conflicts with a path changed by the active landing candidate'),
        {code: 'REPAIR_CONFLICT_PENDING', rejected: true});
      break;
    }
  }
}
