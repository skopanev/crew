import {gateHold} from './interrupted-gate.mjs';
import {reviewRoot, inputFile} from './failure-review.mjs';
import fs from 'node:fs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const INFRA_CODES = new Set(['GATE_INTERRUPTED', 'GATE_TIMEOUT', 'GATE_INCOMPLETE']);
const REPEAT_CODES = new Set(['BUILD_FAILED', 'PREPUSH_FAILED', 'BATCH_INTERACTION', 'CANDIDATE_NOT_GREEN', 'BASELINE_RED', ...INFRA_CODES]);
const DEFAULT_INFRA_TTL_SECONDS = 3600;
const engineDir = path.dirname(fileURLToPath(import.meta.url));
let cachedEngine = null;
// Compute one process-independent tag from engine source bytes so dispatcher and child runs always agree.
function engineTag() {
  if (cachedEngine) return cachedEngine;
  const hash = createHash('sha256');
  for (const name of ['candidate-policy.mjs', 'candidate-checks.mjs', 'compiler-isolation.mjs', 'gate-runner.mjs'])
    hash.update(name + '\0').update(fs.readFileSync(path.join(engineDir, name)));
  return cachedEngine = hash.digest('hex').slice(0, 16);
}
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Changing the interruption guard must not invalidate unrelated failure evidence.
const gateSettings = ({interruptedGateGuard, ...settings}) => settings;
const settingsDigest = repo => digest(gateSettings(repo));
const buildKey = (repo, heads) => digest(['compiler-isolation-v1', gateSettings(repo), heads.toSorted()]);
const candidateKey = (base, repo, heads) => digest([base, heads.toSorted(), gateSettings(repo)]);
const normalize = saved => typeof saved === 'string' ? {code: 'BASELINE_RED', at: saved} : saved;
const nonEmpty = list => Array.isArray(list) && list.length ? list : null;
const savedHeads = saved => nonEmpty(saved?.heads) ?? nonEmpty(saved?.compilerFailure?.heads) ?? nonEmpty(saved?.batchInteraction?.heads);
const savedBase = saved => saved?.base ?? saved?.compilerFailure?.proof?.base ?? saved?.batchInteraction?.base ?? null;
// An old interruption has no runner proof. Do not let its TTL shadow a guard migration.
const guardVersion = repo => repo.interruptedGateGuard?.cause ? repo.interruptedGateGuard.version : undefined;
function activeInfra(saved, repo) {
  if (saved.code === 'GATE_INTERRUPTED' && guardVersion(repo) && saved.guardVersion !== guardVersion(repo)) return false;
  const ttl = (repo.infraRefusalSeconds ?? DEFAULT_INFRA_TTL_SECONDS) * 1000, at = Date.parse(saved.at);
  return ttl > 0 && Number.isFinite(at) && Date.now() - at < ttl && (!saved.engine || saved.engine === engineTag());
}
function matchesExact(raw, repo, heads, base) {
  const saved = normalize(raw);
  if (!saved || !REPEAT_CODES.has(saved.code)) return null;
  if (saved.code === 'PREPUSH_FAILED') return prepushRefusal(saved, repo, heads, base) ? saved : null;
  if (saved.code === 'BUILD_FAILED' && saved.buildKey && saved.buildKey !== buildKey(repo, heads)) return null;
  if (saved.settings && saved.settings !== settingsDigest(repo)) return null;
  return !INFRA_CODES.has(saved.code) || activeInfra(saved, repo) ? saved : null;
}
function subsetMatches(saved, repo, headSet, settings) {
  const subset = saved.code !== 'PREPUSH_FAILED' && savedHeads(saved);
  if (!subset || (saved.settings ? saved.settings !== settings : !saved.buildKey)) return false;
  return (saved.settings === settings || saved.buildKey === buildKey(repo, subset)) && subset.every(head => headSet.has(head));
}
function findRefusal(cache, repo, heads, base) {
  const exact = matchesExact(cache?.[candidateKey(base, repo, heads)], repo, heads, base);
  if (exact) return exact;
  const headSet = new Set(heads), settings = settingsDigest(repo);
  for (const raw of Object.values(cache ?? {})) {
    const saved = normalize(raw);
    if (saved && REPEAT_CODES.has(saved.code) && (!INFRA_CODES.has(saved.code) || activeInfra(saved, repo)) &&
        savedBase(saved) === base && subsetMatches(saved, repo, headSet, settings)) return saved;
  }
  return null;
}
function mayMatch(raw, repo, headSet, key, settings) {
  const saved = normalize(raw);
  return Boolean(saved && REPEAT_CODES.has(saved.code) && (!INFRA_CODES.has(saved.code) || activeInfra(saved, repo)) &&
    (saved.buildKey === key || subsetMatches(saved, repo, headSet, settings)));
}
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
  return repo?.interruptedGateGuard === undefined ? cached : async heads => gateHold(repo, heads) || cached?.(heads);
}
function cachedRefusal(repo, lookup) {
  const folder = reviewRoot(repo);
  if (folder && !fs.existsSync(path.join(folder, 'inputs')) || !folder && !repo?.redCandidateCache) return;
  let cache = {};
  if (!folder) try { cache = JSON.parse(fs.readFileSync(repo.redCandidateCache, 'utf8')); } catch { return; }
  const settings = folder ? '' : settingsDigest(repo);
  const entries = folder ? [] : Object.values(cache ?? {}).filter(raw => {
    const saved = normalize(raw);
    return saved && REPEAT_CODES.has(saved.code) && (!INFRA_CODES.has(saved.code) || activeInfra(saved, repo));
  });
  if (!folder && !entries.length) return;
  return async heads => {
    const key = buildKey(repo, heads), headSet = new Set(heads);
    if (!folder && !entries.some(row => mayMatch(row, repo, headSet, key, settings))) return false;
    const base = await lookup();
    if (!base) return false;
    if (folder) {
      try {
        const tree = fs.readFileSync(inputFile(folder, base, heads), 'utf8');
        return /^[a-f0-9]{40,64}$/.test(tree) && fs.existsSync(path.join(folder, tree)) && 'REVIEW_REQUIRED';
      } catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
    }
    return findRefusal(cache, repo, heads, base)?.code || false;
  };
}

export function reducedRefusal(state, repo, heads, tree) {
  if (!repo.redCandidateCache || repo.failureReviewFolder) return;
  const hashes = heads.map(item => item.head);
  try {
    const cache = JSON.parse(fs.readFileSync(repo.redCandidateCache, 'utf8'));
    const saved = matchesExact(cache[candidateKey(state.base, repo, hashes)], repo, hashes, state.base);
    if (saved?.code === 'BUILD_FAILED' && saved.compilerFailure?.proof?.tree === tree)
      return {interactionRefusal: 'BUILD_FAILED', skipped: 'same merged candidate failed compilation'};
    if (saved?.batchInteraction && ['BATCH_INTERACTION', 'GATE_INCOMPLETE'].includes(saved.code))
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
  const selected = heads.filter(item => !excluded[item.address]), hashes = selected.map(item => item.head);
  const saved = file && findRefusal(red, repo, hashes, state.base);
  if (saved) return {accepted: [], failed: excluded, pending: saved.code, deferred: [],
    ...(saved.batchInteraction ? {batchInteraction: saved.batchInteraction} : {}),
    checked: {passed: false, commit: state.base, ...(saved.compilerFailure ? {compilerFailure: saved.compilerFailure} : {}),
      ...(saved.prepushFailure ? {prepushFailure: saved.prepushFailure} : {}),
      skipped: `same candidate was ${saved.code} at ${saved.at}`}};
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
  const interaction = result.batchInteraction, failure = result.checked?.compilerFailure, settings = settingsDigest(repo);
  const record = (group, code, extra = {}) => {
    const sorted = group.toSorted(), entryKey = candidateKey(state.base, repo, sorted);
    red[entryKey] = {code, at: new Date().toISOString(), base: state.base, heads: sorted, settings,
      buildKey: buildKey(repo, sorted), ...(INFRA_CODES.has(code) ? {engine: engineTag()} : {}),
      ...(code === 'GATE_INTERRUPTED' ? {guardVersion: guardVersion(repo)} : {}), ...extra};
    changed = true;
  };
  if (file && !result.checked?.skipped) {
    let recorded = false;
    if (interaction && ['BATCH_INTERACTION', 'GATE_INCOMPLETE', 'CANDIDATE_NOT_GREEN', 'BUILD_FAILED', 'PREPUSH_FAILED'].includes(result.pending)) {
      const group = selected.filter(item => interaction.tasks.includes(item.address)).map(item => item.head);
      const code = ['GATE_INCOMPLETE', 'CANDIDATE_NOT_GREEN'].includes(result.pending) ? result.pending : 'BATCH_INTERACTION';
      const groupKey = candidateKey(state.base, repo, group);
      if (prepushRefusal(red[groupKey], repo, group, state.base)) { red[groupKey].batchInteraction = interaction; changed = true; }
      else record(group, code, {batchInteraction: interaction});
      recorded = true;
    }
    if (result.pending === 'BUILD_FAILED' && failure?.proof && failure.heads?.length) {
      record(failure.heads, 'BUILD_FAILED', {compilerFailure: failure});
    } else if (!recorded && (!Object.keys(result.failed).length || result.refusedHeads?.length) && !result.deferred?.length &&
        REPEAT_CODES.has(result.pending) && result.pending !== 'PREPUSH_FAILED') {
      const group = result.refusedHeads?.length ? result.refusedHeads : failure?.heads?.length ? failure.heads
        : interaction?.tasks?.length ? selected.filter(item => interaction.tasks.includes(item.address)).map(item => item.head) : hashes;
      if (group.length) record(group, result.pending, {...(failure ? {compilerFailure: failure} : {}), ...(interaction ? {batchInteraction: interaction} : {})});
    }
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
