import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';

export function candidatePolicy(state, repo, heads, check, git) {
  const file = repo.redCandidateCache;
  if (file !== undefined && (typeof file !== 'string' || !path.isAbsolute(file))) {
    throw new Error('redCandidateCache must name an absolute file');
  }
  // A changed target, candidate or check configuration invalidates the remembered refusal.
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const units = new Map();
  for (const item of heads) {
    const unit = item.branch || item.address;
    units.set(unit, [...(units.get(unit) ?? []), item]);
  }
  const branchKey = unit => digest(['incomplete-branch-v1', state.base,
    unit.map(({address, branch, head}) => [address, branch, head]).sort(), repo, process.env.CREW_WORKFLOW_HASH || '']);
  let red = {};
  if (file) {
    try { red = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') console.error('Lander red candidate cache unreadable'); }
    if (!red || typeof red !== 'object' || Array.isArray(red)) red = {};
  }
  const excluded = {}, entries = [...units.values()];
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
  const key = digest([state.base, selected.map(item => item.head).sort(), repo]);
  if (file) {
    if (red[key]) {
      const saved = typeof red[key] === 'string' ? {code: 'BASELINE_RED', at: red[key]} : red[key];
      return {accepted: [], failed: excluded, pending: saved.code, deferred: [],
        ...(saved.batchInteraction ? {batchInteraction: saved.batchInteraction} : {}),
        checked: {passed: false, commit: state.base, ...(saved.compilerFailure ? {compilerFailure: saved.compilerFailure} : {}),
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
  if (file && ['BASELINE_RED', 'BUILD_FAILED', 'BATCH_INTERACTION'].includes(result.pending)) {
    red[key] = {code: result.pending, at: new Date().toISOString(),
      ...(result.batchInteraction ? {batchInteraction: result.batchInteraction} : {}),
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
