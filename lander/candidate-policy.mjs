import {gateHold} from './interrupted-gate.mjs';
import {reviewRoot, inputFile} from './failure-review.mjs';
import fs from 'node:fs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Changing the interruption guard must not invalidate unrelated failure evidence.
const gateSettings = ({interruptedGateGuard, ...settings}) => settings;
const buildKey = (repo, heads) => digest(['compiler-isolation-v1', gateSettings(repo), heads.toSorted()]);
const candidateKey = (base, repo, heads) => digest([base, heads.toSorted(), gateSettings(repo)]);
const prepushRefusal = (saved, repo, heads, base) => {
  const proof = saved?.prepushFailure, policy = repo.prepushFailure;
  return saved?.code === 'PREPUSH_FAILED' && policy && proof && proof.version === policy.version &&
    proof.exitCode === policy.exitCode && Array.isArray(proof.heads) && digest(proof.heads) === digest(heads.toSorted()) &&
    [proof.logHash, proof.receiptHash].every(hash => /^[a-f0-9]{64}$/.test(hash)) &&
    (proof.early === true ? policy.early && proof.base === base && !proof.reportHash : /^[a-f0-9]{64}$/.test(proof.reportHash)) &&
    saved.buildKey === buildKey(repo, heads);
};

export function cachedPrepush(repo, base, heads) {
  const saved = JSON.parse(fs.readFileSync(repo.redCandidateCache, 'utf8'))[candidateKey(base, repo, heads)];
  return prepushRefusal(saved, repo, heads, base) ? saved.prepushFailure : null;
}

export function targetLookup(repo, signal) {
  let target;
  return async () => {
    const ref = 'refs/heads/' + repo.targetBranch;
    target ??= promisify(execFile)('git', ['-C', repo.path, 'ls-remote', 'origin', ref],
      {signal, timeout:10000, env:{...process.env, GIT_TERMINAL_PROMPT:'0'}})
      .then(({stdout}) => stdout.trim().split('\t')).catch(() => []);
    const [base, name] = await target;
    signal?.throwIfAborted();
    return name === ref ? base : undefined;
  };
}

// Check the target only for a known unresolved set. A changed head bypasses the refusal immediately.
export function priorBuildRefusal(repo, signal, lookup = targetLookup(repo, signal)) {
  const cached = cachedRefusal(repo, lookup);
  if (repo?.interruptedGateGuard === undefined) return cached;
  return async heads => gateHold(repo, heads) || cached?.(heads);
}

function cachedRefusal(repo, lookup) {
  const folder = reviewRoot(repo);
  if (folder && !fs.existsSync(path.join(folder, 'inputs'))) return;
  if (!folder && !repo?.redCandidateCache) return;
  let cache = {};
  if (!folder) try { cache = JSON.parse(fs.readFileSync(repo.redCandidateCache, 'utf8')); }
  catch { return; }
  const refused = new Set(Object.values(cache ?? {}).filter(row => ['BUILD_FAILED', 'PREPUSH_FAILED', 'BATCH_INTERACTION', 'GATE_INCOMPLETE'].includes(row?.code) && row.buildKey)
    .map(row => row.buildKey));
  if (!folder && !refused.size) return;
  return async heads => {
    const key = buildKey(repo, heads);
    if (!folder && !refused.has(key)) return false;
    const base = await lookup();
    if (!base) return false;
    if (folder) {
      try {
        const tree = fs.readFileSync(inputFile(folder, base, heads), 'utf8');
        return /^[a-f0-9]{40,64}$/.test(tree) && fs.existsSync(path.join(folder, tree)) && 'REVIEW_REQUIRED';
      } catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
    }
    const saved = cache[candidateKey(base, repo, heads)];
    if (prepushRefusal(saved, repo, heads, base)) return 'PREPUSH_FAILED';
    if (saved?.batchInteraction && saved.buildKey === key &&
        ['BATCH_INTERACTION', 'GATE_INCOMPLETE'].includes(saved.code)) return saved.code;
    return saved?.code === 'BUILD_FAILED' && saved.buildKey === key && 'BUILD_FAILED';
  };
}

export function reducedRefusal(state, repo, heads, tree) {
  if (!repo.redCandidateCache || repo.failureReviewFolder) return;
  const hashes = heads.map(item => item.head);
  try {
    const saved = JSON.parse(fs.readFileSync(repo.redCandidateCache, 'utf8'))[candidateKey(state.base, repo, hashes)];
    if (saved?.code === 'BUILD_FAILED' && saved.buildKey === buildKey(repo, hashes) &&
        saved.compilerFailure?.proof?.tree === tree)
      return {interactionRefusal: 'BUILD_FAILED', skipped: 'same merged candidate failed compilation'};
    if (saved?.batchInteraction && saved.buildKey === buildKey(repo, hashes) &&
        ['BATCH_INTERACTION', 'GATE_INCOMPLETE'].includes(saved.code))
      return {interactionRefusal: saved.code, skipped: 'same merged batch was refused at ' + saved.at};
    if (prepushRefusal(saved, repo, hashes, state.base) && saved.prepushFailure.tree === tree)
      return {prepushFailure: saved.prepushFailure, skipped: 'same reduced candidate failed prepush'};
  } catch { return; }
}

export function branchUnits(heads) {
  const units = new Map();
  for (const item of heads) {
    const key = item.branch || item.address;
    if (!units.has(key)) units.set(key, []);
    units.get(key).push(item);
  }
  return [...units.values()];
}

export function candidatePolicy(state, repo, heads, check, git) {
  if (reviewRoot(repo)) {
    delete state.testOwner;
    delete state.review;
    delete state.resumeReceipt;
    return check(heads);
  }
  const file = repo.redCandidateCache;
  if (file !== undefined && (typeof file !== 'string' || !path.isAbsolute(file))) {
    throw new Error('redCandidateCache must name an absolute file');
  }
  // A changed target, candidate or check configuration invalidates the remembered refusal.
  const entries = branchUnits(heads);
  const branchKey = unit => digest(['incomplete-branch-v1', state.base,
    unit.map(({address, branch, head}) => [address, branch, head]).sort(), gateSettings(repo), process.env.CREW_WORKFLOW_HASH || '']);
  let red = {};
  if (file) {
    try { red = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') console.error('Lander red candidate cache unreadable'); }
    if (!red || typeof red !== 'object' || Array.isArray(red)) red = {};
  }
  const excluded = {};
  for (const unit of entries) {
    const saved = red[branchKey(unit)];
    if (saved?.type === 'incomplete-branch-v1' && Array.isArray(saved.proof?.tasks) &&
        Array.isArray(saved.proof?.files) && saved.proof.baseline?.passed === true &&
        saved.proof.isolated?.passed === false && saved.proof.isolated.incomplete &&
        unit.every(item => saved.failed?.[item.address] === 'BRANCH_INCOMPLETE')) {
      for (const item of unit) excluded[item.address] = 'BRANCH_INCOMPLETE';
      (state.incompleteChecks ??= []).push({...saved.proof, cached: true, cachedAt: saved.at});
    }
  }
  const selected = heads.filter(item => !excluded[item.address]);
  const hashes = selected.map(item => item.head);
  const key = candidateKey(state.base, repo, hashes);
  if (file) {
    if (red[key] && (red[key].code !== 'BUILD_FAILED' || red[key].buildKey === buildKey(repo, hashes)) &&
        (red[key].code !== 'PREPUSH_FAILED' || prepushRefusal(red[key], repo, hashes, state.base))) {
      const saved = typeof red[key] === 'string' ? {code: 'BASELINE_RED', at: red[key]} : red[key];
      return {accepted: [], failed: excluded, pending: saved.code, deferred: [],
        ...(saved.batchInteraction ? {batchInteraction: saved.batchInteraction} : {}),
        checked: {passed: false, commit: state.base, ...(saved.compilerFailure ? {compilerFailure: saved.compilerFailure} : {}),
          ...(saved.prepushFailure ? {prepushFailure: saved.prepushFailure} : {}),
          skipped: `same candidate was ${saved.code} at ${saved.at}`}};
    }
  }
  const result = selected.length ? check(selected) : {accepted: [], failed: {}, deferred: [], pending: 'TASK_REJECTED',
    checked: {passed: false, commit: state.base, skipped: 'same isolated branch inputs were INCOMPLETE'}};
  result.failed = {...excluded, ...result.failed};
  let changed = false;
  if (file) for (const unit of entries) {
    if (!unit.every(item => result.failed[item.address] === 'BRANCH_INCOMPLETE')) continue;
    const proof = state.incompleteChecks?.findLast(proof => !proof.cached && proof.baseline?.passed === true &&
      proof.isolated?.passed === false && proof.isolated.incomplete &&
      unit.every(item => proof.tasks.includes(item.address)));
    if (!proof) continue;
    red[branchKey(unit)] = {type: 'incomplete-branch-v1', at: new Date().toISOString(), proof,
      failed: Object.fromEntries(unit.map(item => [item.address, 'BRANCH_INCOMPLETE']))};
    changed = true;
  }
  // A reduced candidate can differ from the original claim. Remember only the heads that ran.
  const proof = result.checked?.prepushFailure;
  if (file && result.pending === 'PREPUSH_FAILED' && proof?.heads.length && !result.checked.skipped) {
    red[candidateKey(state.base, repo, proof.heads)] = {code: result.pending, at: new Date().toISOString(),
      buildKey: buildKey(repo, proof.heads), prepushFailure: proof};
    changed = true;
  }
  // Bind the refusal to the actual red group, even after independent merge conflicts.
  // Never reuse it as proof of a failure on the omitted branch or on the reduced group.
  const interaction = result.batchInteraction;
  if (file && interaction && ['BATCH_INTERACTION', 'GATE_INCOMPLETE', 'CANDIDATE_NOT_GREEN',
      'BUILD_FAILED', 'PREPUSH_FAILED'].includes(result.pending)) {
    const group = selected.filter(item => interaction.tasks.includes(item.address)).map(item => item.head);
    const code = result.pending === 'GATE_INCOMPLETE' ? result.pending : 'BATCH_INTERACTION';
    const groupKey = candidateKey(state.base, repo, group);
    if (prepushRefusal(red[groupKey], repo, group, state.base)) red[groupKey].batchInteraction = interaction;
    else red[groupKey] = {code, at: new Date().toISOString(),
      buildKey: buildKey(repo, group), batchInteraction: interaction};
    changed = true;
  }
  const failure = result.checked?.compilerFailure;
  if (file && result.pending === 'BUILD_FAILED' && failure?.proof && failure.heads?.length && !result.checked.skipped) {
    red[candidateKey(state.base, repo, failure.heads)] = {code: 'BUILD_FAILED', at: new Date().toISOString(),
      buildKey: buildKey(repo, failure.heads), compilerFailure: failure};
    changed = true;
  } else if (file && !Object.keys(result.failed).length && !result.deferred?.length && !interaction &&
      ['BASELINE_RED', 'BUILD_FAILED'].includes(result.pending)) {
    red[key] = {code: result.pending, at: new Date().toISOString(),
      ...(result.pending === 'BUILD_FAILED' ? {buildKey:buildKey(repo, hashes)} : {}),
      ...(result.checked?.compilerFailure ? {compilerFailure: result.checked.compilerFailure} : {})};
    changed = true;
  }
  if (file && changed) {
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
      fs.mkdirSync(path.dirname(file), {recursive: true});
      fs.writeFileSync(temporary, JSON.stringify(red) + '\n', {mode: 0o600});
      fs.renameSync(temporary, file);
    } catch { console.error('Lander red candidate cache write failed'); }
    finally { fs.rmSync(temporary, {force: true}); }
  }
  return result;
}
