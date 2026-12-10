import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';

export function candidatePolicy(state, repo, heads, check, git) {
  const file = repo.redCandidateCache;
  if (file !== undefined && (typeof file !== 'string' || !path.isAbsolute(file))) {
    throw new Error('redCandidateCache must name an absolute file');
  }
  // A changed target, candidate or check configuration invalidates the remembered refusal.
  const key = createHash('sha256').update(JSON.stringify([state.base, heads.map(item => item.head).sort(), repo])).digest('hex');
  let red = {};
  if (file) {
    try { red = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') console.error('Lander red candidate cache unreadable'); }
    if (!red || typeof red !== 'object' || Array.isArray(red)) red = {};
    if (red[key]) {
      const saved = typeof red[key] === 'string' ? {code: 'BASELINE_RED', at: red[key]} : red[key];
      return {accepted: [], failed: {}, pending: saved.code, deferred: [],
        ...(saved.batchInteraction ? {batchInteraction: saved.batchInteraction} : {}),
        checked: {passed: false, commit: state.base, ...(saved.compilerFailure ? {compilerFailure: saved.compilerFailure} : {}),
          skipped: `same candidate was ${saved.code} at ${saved.at}`}};
    }
  }
  const result = check();
  if (file && ['BASELINE_RED', 'BUILD_FAILED', 'BATCH_INTERACTION'].includes(result.pending)) {
    red[key] = {code: result.pending, at: new Date().toISOString(),
      ...(result.batchInteraction ? {batchInteraction: result.batchInteraction} : {}),
      ...(result.checked?.compilerFailure ? {compilerFailure: result.checked.compilerFailure} : {})};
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
