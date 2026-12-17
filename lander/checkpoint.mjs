// Keep the exact integration commit and its completed gate prefix outside removable run folders.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import os from 'node:os';
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args],
  {encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']}).trim();
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const identity = (state, repo, heads, root) => {
  const config = read(process.env.PLANNING_JOPPA_CONFIG);
  const history = config.history_folder || path.dirname(path.dirname(root)) + '-history';
  const hash = createHash('sha256').update(JSON.stringify([state.base, repo,
    heads.map(({address, branch, head}) => [address, branch, head]).sort(), process.env.CREW_WORKFLOW_HASH || ''])).digest('hex');
  return {folder: path.join(history, 'candidates', hash), hash};
};
export function saveCandidate(state, repo, heads, root) {
  const {folder, hash} = identity(state, repo, heads, root);
  fs.mkdirSync(folder, {recursive: true, mode: 0o700});
  const commit = git(state.checkout, 'rev-parse', 'HEAD'), tree = git(state.checkout, 'rev-parse', 'HEAD^{tree}');
  const bundle = path.join(folder, commit + '.bundle');
  if (commit !== state.base && !fs.existsSync(bundle)) {
    const temporary = bundle + '.' + randomUUID();
    try { git(state.checkout, 'bundle', 'create', temporary, 'HEAD', '^' + state.base); fs.renameSync(temporary, bundle); }
    finally { fs.rmSync(temporary, {force: true}); }
  }
  const proofFolder = path.join(folder, 'proof-' + randomUUID());
  fs.mkdirSync(proofFolder, {mode: 0o700});
  const renameLog = path.join(git(state.checkout, 'rev-parse', '--absolute-git-dir'), 'migration-renumber.log');
  const renumbers = fs.existsSync(renameLog) ? path.join(folder, commit + '.renumbers.log') : null;
  if (renumbers) fs.copyFileSync(renameLog, renumbers);
  const commits = git(state.checkout, 'log', '--reverse', '--first-parent', '--format=%H %P %s', state.base + '..HEAD').split('\n').filter(Boolean);
  const value = {schema: 1, hash, repository: repo.id, base: state.base, commit, tree, heads, commits, renumbers,
    writerPid: process.pid, host: os.hostname(),
    mergeOrder: [...(state.mergeOrder || [])], proofFolder, bundle: commit === state.base ? null : bundle,
    bundleSha256: commit === state.base ? null : digest(bundle)};
  const file = path.join(folder, 'candidate.json'), temporary = file + '.' + randomUUID();
  try { fs.writeFileSync(temporary, JSON.stringify(value), {mode: 0o600}); fs.renameSync(temporary, file); }
  finally { fs.rmSync(temporary, {force: true}); }
  state.checkpoint = {folder, file, commit, tree, proofFolder, bundle: value.bundle, bundleSha256: value.bundleSha256,
    commits, renumbers, mergeOrder: value.mergeOrder, reusedFrom: state.resumeReceipt || null};
  // A killed gate must not lose the pins or the candidate identity while select() is still running.
  fs.writeFileSync(path.join(root, 'lander.json'), JSON.stringify({...state,
    checked: {commit, tree, retainCheckout: true, attempt: state.checked?.attempt}}));
  return value;
}
// Recover the actual merge chain if a saved order describes an isolated sample.
function restoredOrder(state, saved, heads) {
  const log = git(state.checkout, 'log', '--reverse', '--first-parent', '--format=%H %P %s', state.base + '..HEAD');
  const commits = log.split('\n').filter(Boolean).map(line => line.split(' '));
  const order = saved.mergeOrder;
  // A head already in the target can have an order entry without a merge commit.
  let index = 0;
  if (Array.isArray(order) && (order.at(-1)?.after ?? state.base) === saved.commit &&
      order.every((row, i) => {
        if (!row || row.before !== (i ? order[i - 1].after : state.base) ||
            !heads.some(item => item.head === row.head && item.branch === row.branch)) return false;
        if (row.before === row.after) return true;
        const [after, before, head] = commits[index++] ?? [];
        return after === row.after && before === row.before && head === row.head;
      }) && index === commits.length) return order;
  const recovered = [];
  for (const [after, before, head, ...subject] of commits) {
    const branches = new Set(heads.filter(item => item.head === head).map(item => item.branch));
    const message = subject.join(' ');
    if (branches.size !== 1 || before !== (recovered.at(-1)?.after ?? state.base) ||
        !['Integrate checked Task branch', 'Renumber migrations'].includes(message)) return [];
    recovered.push({branch: [...branches][0], head, before, after, renumbered: message === 'Renumber migrations'});
  }
  return recovered;
}

export function restoreCandidate(state, repo, heads, root) {
  if (repo.resumeGates !== true) return false;
  const {folder, hash} = identity(state, repo, heads, root);
  let saved;
  try { saved = read(path.join(folder, 'candidate.json')); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  if (saved.hash !== hash || saved.base !== state.base) return false;
  if (saved.host !== os.hostname()) return false;
  try { process.kill(saved.writerPid, 0); return false; } catch (error) { if (error.code !== 'ESRCH') throw error; }
  const receipt = path.join(saved.proofFolder, 'receipt.json');
  if (!fs.existsSync(receipt)) return false;
  const previous = read(receipt);
  if (previous.unchanged !== true) return false;
  if (repo.testReport && (previous.test_report?.error || !previous.test_report?.results?.length ||
      !previous.test_report.results.every(row => ['pass', 'skip'].includes(row.outcome)))) return false;
  if (!(previous.interrupted && previous.termination_confirmed === true || previous.execution_finished &&
      !previous.checks?.some(check => check.timed_out && check.termination_confirmed !== true))) return false;
  if (!previous.checks?.some(check => check.exit_code === 0 && !check.timed_out)) return false;
  if (saved.bundle) {
    if (digest(saved.bundle) !== saved.bundleSha256) throw new Error('Candidate bundle digest changed');
    git(state.checkout, 'bundle', 'verify', saved.bundle);
    git(state.checkout, 'fetch', '--no-write-fetch-head', saved.bundle, 'HEAD');
  }
  git(state.checkout, 'reset', '--hard', saved.commit);
  git(state.checkout, 'clean', '-fdx');
  if (git(state.checkout, 'rev-parse', 'HEAD^{tree}') !== saved.tree) throw new Error('Candidate bundle tree differs');
  state.mergeOrder = restoredOrder(state, saved, heads);
  state.resumeReceipt = receipt;
  console.error('LANDER_RESUME: exact candidate ' + saved.commit + '; receipt ' + receipt);
  return true;
}
