import {checkEnd} from './check-clock.mjs';
// Private integration candidates and existing gate receipts. Canonical repositories remain unchanged.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {probeInterrupted} from './batch-interaction.mjs';
import {branchUnits, candidatePolicy, reducedRefusal} from './candidate-policy.mjs';
import {evaluateCandidate} from './candidate-checks.mjs';
import {checkBranch} from './branch-check.mjs';
import {parallelBranchSettings} from './parallel-branches.mjs';
import {environment, runGate, prepare, gateBudget} from './gate-runner.mjs';
export {environment};
import {saveCandidate, restoreCandidate} from './checkpoint.mjs';

export const tooling = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const require = (ok, message) => { if (!ok) throw new Error(message); };
export const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
export const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
const runGit = (cwd, args, env = process.env) => execFileSync('git', ['-C', cwd, ...args],
  {env, encoding: 'utf8', timeout: 120000, maxBuffer:32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']}).trim();
export const git = (cwd, ...args) => runGit(cwd, args);
export function ancestor(checkout, head, target) {
  const value = spawnSync('git', ['-C', checkout, 'merge-base', '--is-ancestor', head, target], {timeout: 120000});
  require([0, 1].includes(value.status), 'Git ancestry check failed');
  return value.status === 0;
}
export function branch(checkout, name) {
  require(typeof name === 'string' && name, 'A configured branch is missing');
  git(checkout, 'check-ref-format', 'refs/heads/' + name);
  return name;
}
export function remoteHeads(checkout, names) {
  const refs = new Set(names.map(name => 'refs/heads/' + branch(checkout, name)));
  const heads = new Map();
  if (!refs.size) return heads;
  const output = git(checkout, 'ls-remote', '--refs', 'origin', ...refs);
  for (const row of output.split('\n').filter(Boolean)) {
    const [sha, ref, extra] = row.split('\t');
    require(extra === undefined && refs.has(ref) && !heads.has(ref) && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(sha),
      'Invalid or ambiguous remote branch response');
    heads.set(ref, sha);
  }
  return heads;
}
export const remoteHead = (checkout, name) => remoteHeads(checkout, [name]).get('refs/heads/' + name) ?? null;
export function targetHead(state) {
  const ref = 'refs/heads/' + branch(state.checkout, state.target);
  const tracking = 'refs/remotes/origin/' + state.target;
  git(state.checkout, 'fetch', '--quiet', '--no-write-fetch-head', 'origin', '+' + ref + ':' + tracking);
  return git(state.checkout, 'rev-parse', tracking + '^{commit}');
}
export function create(repo, root, run) {
  require(path.isAbsolute(root), 'WORKTREE_ROOT must be absolute');
  fs.mkdirSync(root, {recursive: true});
  require(fs.realpathSync(root) === root, 'WORKTREE_ROOT must not be a symlink');
  const checkout = fs.mkdtempSync(path.join(root, 'lander-' + run + '-'));
  git(root, 'clone', '--quiet', '--no-hardlinks', '--no-checkout', repo.path, checkout);
  git(checkout, 'remote', 'set-url', 'origin', git(repo.path, 'remote', 'get-url', 'origin'));
  git(checkout, 'config', 'user.name', 'Crew Lander');
  git(checkout, 'config', 'user.email', 'crew-lander@local');
  const hooks = spawnSync('git', ['-C', repo.path, 'config', '--get', 'core.hooksPath'], {encoding: 'utf8'});
  require([0, 1].includes(hooks.status), 'Cannot read repository hook configuration');
  if (hooks.status === 0) git(checkout, 'config', 'core.hooksPath', hooks.stdout.trim());
  const stat = fs.lstatSync(checkout);
  return {checkout, dev: stat.dev, ino: stat.ino, target: branch(checkout, repo.targetBranch)};
}
export function pin(state, item, index) {
  const data = item.document.data, delivery = data.delivery;
  require(delivery && delivery.target === state.target &&
    /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(delivery.head) && delivery.head === data.commit,
  'Task has no matching checked branch head: ' + item.address);
  branch(state.checkout, delivery.branch);
  // A previous push may have succeeded before its native publication failed.
  const known = spawnSync('git', ['-C', state.checkout, 'cat-file', '-e', delivery.head + '^{commit}']);
  if (known.status !== 0 || !ancestor(state.checkout, delivery.head, state.base)) {
    const current = remoteHead(state.checkout, delivery.branch);
    require(current === delivery.head, (current ? 'BRANCH_MOVED: ' : 'BRANCH_UNAVAILABLE: ') + item.address);
    const ref = 'refs/heads/' + delivery.branch;
    git(state.checkout, 'fetch', '--quiet', '--no-write-fetch-head', 'origin', '+' + ref + ':refs/remotes/origin/lander-' + index);
    require(git(state.checkout, 'rev-parse', 'refs/remotes/origin/lander-' + index + '^{commit}') === delivery.head,
      'BRANCH_MOVED: ' + item.address);
  }
  return {address: item.address, branch: delivery.branch, head: delivery.head};
}
export function check(state, repo, heads, root, premerged = false) {
  const merged = premerged ? {} : merge(state, heads, repo);
  if (merged.conflict) return {passed: false, ...merged};
  if (merged.infrastructure) return {passed:false, ...merged};
  const [commit, tree] = git(state.checkout, 'rev-parse', 'HEAD', 'HEAD^{tree}').split('\n');
  const refusal = premerged && reducedRefusal(state, repo, heads, tree);
  if (refusal) return {passed: false, commit, tree, ...refusal};
  if (state.redFullChecks?.[tree]) return {...state.redFullChecks[tree], commit, repeatedTree: true};
  const required = gateBudget(repo, repo.gateCommands, state.resumeReceipt) + (repo.prepushTimeoutSeconds || 0) * 1000 + 60000;
  const enoughTime = () => !checkEnd(state) || !state.fullCheckCount && !repo.prepushTimeoutSeconds ||
    checkEnd(state) - Date.now() >= required;
  const noBudget = () => {
    console.error(`GATE_BUDGET_LOW: full gate needs ${Math.ceil(required / 1000)}s; ${Math.max(0, Math.floor((checkEnd(state) - Date.now()) / 1000))}s remain`);
    return {passed:false, commit, tree, infrastructure:'GATE_BUDGET_LOW'};
  };
  if (!enoughTime()) return noBudget();
  const blocked = probeInterrupted(state, repo, heads, root, commit, tree, {git, prepare, runGate, read, write});
  if (blocked) return {passed: false, commit, tree, ...blocked};
  if (!enoughTime()) return noBudget();
  saveCandidate(state, repo, heads, root);
  const checks = path.join(root, 'checks');
  fs.mkdirSync(checks, {recursive:true});
  const attempt = fs.mkdtempSync(path.join(checks, 'check-'));
  fs.mkdirSync(path.join(attempt, 'artifacts'), {recursive: true});
  const log = fs.openSync(path.join(attempt, 'output.log'), 'a');
  let result;
  try {
    const setup = prepare(state, repo, attempt, log);
    if (!setup.passed) result = {...setup, preflight:true,
      infrastructure:setup.infrastructure ?? (setup.compilerFailure ? undefined : 'GATE_INTERRUPTED')};
    else if (!enoughTime()) result = noBudget();
    else {
      state.fullCheckCount = (state.fullCheckCount || 0) + 1;
      result = runGate(state, repo, attempt, log, repo.gateCommands, {}, premerged ? {commit, tree, heads} : null);
    }
  } finally { fs.closeSync(log); }
  const checked = {...result, commit, tree, attempt};
  (state.fullCheckHistory ??= []).push(checked);
  if (!checked.passed && !checked.infrastructure && !checked.prepushFailure) (state.redFullChecks ??= {})[tree] = checked;
  return checked;
}
function branchTips(state, heads) {
  return branchUnits(heads).flatMap(unit => unit.filter((item, index) => !unit.some((other, otherIndex) =>
    otherIndex !== index && (other.head === item.head ? otherIndex < index : ancestor(state.checkout, item.head, other.head)))));
}
export function merge(state, heads, repo, reset = true) {
  if (reset) {
    state.mergeOrder = [];
    git(state.checkout, 'reset', '--hard', state.base);
    git(state.checkout, 'clean', '-fdx');
  }
  const tips = branchTips(state, heads), conflictHead = tips.length === 1 ? tips[0].head : null;
  for (const item of tips) {
    const target = git(state.checkout,'rev-parse','HEAD');
    const base = git(state.checkout,'merge-base',target,item.head);
    // Identical parents and content must retain their candidate identity across neutral requeues.
    const epoch = Math.max(...[target, item.head].map(head => Number(git(state.checkout, 'log', '-1', '--format=%ct', head))));
    const date = `@${epoch} +0000`;
    const env = {...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date};
    const renumber = repo.migrationRenumber && !ancestor(state.checkout,item.head,target) &&
      git(state.checkout,'diff','--diff-filter=A','--no-renames','--name-only','-z',base,item.head).split('\0')
        .some(file => /^packages\/db\/migrations\/\d{4}_[A-Za-z0-9_-]+\.sql$/.test(file));
    let conflicted = false;
    try { runGit(state.checkout, ['merge', '--no-ff', ...(renumber ? ['--no-commit'] : ['--no-edit']),
      '-m', 'Integrate checked Task branch', item.head], env); }
    catch (error) {
      if ((state.verifyDeferred && error.status !== 1) || !git(state.checkout, 'diff', '--name-only', '--diff-filter=U')) throw error;
      conflicted = true;
    }
    if (renumber) {
      const result = spawnSync('bash',['-c',repo.migrationRenumber],{cwd:state.checkout,encoding:'utf8',timeout:120000,
        env:{...process.env,LANDER_MERGE_BASE:base,LANDER_MERGE_TARGET:target,LANDER_MERGE_HEAD:item.head},maxBuffer:8 * 1024 * 1024});
      fs.appendFileSync(path.join(git(state.checkout,'rev-parse','--absolute-git-dir'),'migration-renumber.log'),
        JSON.stringify({head:item.head,status:result.status,stdout:result.stdout,stderr:result.stderr}) + '\n');
      const unmerged = (state.verifyDeferred || result.status === 0) && git(state.checkout,'diff','--name-only','--diff-filter=U');
      if (result.status !== 0 || unmerged) {
        git(state.checkout,'merge','--abort');
        git(state.checkout,'reset','--hard',target);
        git(state.checkout,'clean','-fdx');
        if (result.error || result.signal || [124,125,126,127,130,137,143].includes(result.status)) return {infrastructure:'GATE_INTERRUPTED',retainCheckout:true};
        if (state.verifyDeferred && ![0,1].includes(result.status)) return {infrastructure:'GATE_INTERRUPTED'};
        return {conflict:item.address, conflictBase: conflicted && (!state.verifyDeferred || unmerged) ? target : null, conflictHead};
      }
      runGit(state.checkout, ['commit', '-m', 'Renumber migrations'], env);
    } else if (conflicted) {
      git(state.checkout, 'merge', '--abort');
      return {conflict: item.address, conflictBase: target, conflictHead};
    }
    (state.mergeOrder ??= []).push({branch: item.branch, head: item.head, before: target,
      after: git(state.checkout, 'rev-parse', 'HEAD'), renumbered: Boolean(renumber)});
  }
  return {};
}
// Opt-in: on a red target, a candidate passes when its designated test command adds no failure.
function tolerates(state, baseline, result) {
  if (!baseline.receipt || !result.receipt || result.infrastructure || result.conflict) return false;
  const value = spawnSync('bun', ['run', path.join(tooling, 'lane/bin/no-new-red.mjs'), 'compare', baseline.receipt, result.receipt],
    {cwd: state.checkout, encoding: 'utf8', timeout: 120000});
  if (value.status !== 0) { result.noNewRed = (value.stderr || 'comparison failed').trim().slice(0, 500); return false; }
  Object.assign(result, {tolerated: JSON.parse(value.stdout).tolerated, baseline: baseline.receipt});
  return true;
}
export function candidate(state, repo, heads, root) {
  parallelBranchSettings(repo);
  require(repo.migrationRenumber === undefined ||
    typeof repo.migrationRenumber === 'string' && repo.migrationRenumber.trim(),
  'migrationRenumber requires a nonempty command');
  require(repo.branchGateCommands == null || Array.isArray(repo.branchGateCommands) && repo.branchGateCommands.length > 0 &&
    repo.branchGateCommands.every(command => typeof command === 'string' && command.trim()),
  'branchGateCommands must contain nonempty shell commands');
  return candidatePolicy(state, repo, heads, selected => {
    const helpers = {git, merge, remoteHeads, read, write, prepare, runGate, check, branchUnits, tolerates, tooling};
    if (!state.requiredCases && !repo.failureReviewFolder && restoreCandidate(state, repo, selected, root)) {
      const checked = check(state, repo, selected, root, true);
      delete state.resumeReceipt;
      if (checked.prepushFailure) return {accepted: [], failed: {}, checked, deferred: [], pending: 'PREPUSH_FAILED'};
      if (checked.probe && !repo.stopAfterReproduction) helpers.restoredProbe = checked;
      if (helpers.restoredProbe || checked.incomplete || checked.compilerFailure)
        return evaluateCandidate(state, repo, selected, root, helpers);
      return {accepted: checked.passed ? selected : [], failed: {}, checked, deferred: [],
        ...(checked.passed ? {} : {pending: checked.interactionRefusal || checked.infrastructure || 'GATE_FAILED'})};
    }
    return evaluateCandidate(state, repo, selected, root, helpers);
  }, git);
}
export function isolatedBranch({state, clock, repo, unit, root, index, failures}) {
  const parent = fs.realpathSync(path.dirname(state.checkout));
  const isolated = create({...repo, path: state.checkout, targetBranch: state.target}, parent, `branch-${index}`);
  isolated.base = state.base;
  if (clock) isolated.clock = clock;
  isolated.introducedTests = state.introducedTests;
  isolated.branchChecks = Array(index).fill(null);
  isolated.isolatedBranchCheck = true;
  try {
    const merged = merge(isolated, unit, repo);
    const result = merged.conflict || merged.infrastructure ? {passed: false, ...merged} :
      checkBranch(isolated, repo, root, state.base, unit.map(item => item.address),
        failures ? new Map(failures.map(([file, names]) => [file, new Set(names)])) : null,
        {git, prepare, runGate, read, write});
    isolated.checked = result;
    return clock ? {...result, workerWaits: clock.waits} : result;
  } finally { cleanup(isolated, parent, repo.cleanupCommand); }
}

export function cleanup(state, root, cleanupCommand) {
  if (!state?.checkout || !fs.existsSync(state.checkout)) return;
  if (state.checked?.retainCheckout) {
    console.error('Lander checkout retained after incomplete checks: ' + state.checkout);
    return;
  }
  const stat = fs.lstatSync(state.checkout);
  require(path.dirname(state.checkout) === root && stat.isDirectory() && !stat.isSymbolicLink() &&
    stat.dev === state.dev && stat.ino === state.ino, 'Lander checkout identity changed');
  try { fs.rmSync(state.checkout, {recursive: true}); }
  catch (error) {
    if (!cleanupCommand || !['EACCES', 'EPERM', 'ENOTEMPTY'].includes(error.code)) throw error;
    const current = fs.lstatSync(state.checkout);
    require(current.dev === state.dev && current.ino === state.ino && current.isDirectory() && !current.isSymbolicLink(),
      'Lander checkout identity changed before configured cleanup');
    const result = spawnSync('bash', ['-c', cleanupCommand], {env: {...process.env, LANDER_CHECKOUT: state.checkout},
      timeout: 120000, stdio: 'inherit'});
    require(result.status === 0, 'Configured Lander cleanup failed; checkout retained');
    if (fs.existsSync(state.checkout)) fs.rmdirSync(state.checkout);
  }
}
