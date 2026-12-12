import path from 'node:path';
import {read, write} from './common.mjs';
import {currentOwned, runId} from './planning-claims.mjs';

export async function observeRelease(api, config, target, {apply = true} = {}) {
  if (Object.keys(await currentOwned(api, config.workspace, target)).length) return null;
  const proof = {method: 'observed_no_owned_claims', run: runId(target), observed_at: new Date().toISOString()};
  if (apply) {
    const filename = path.join(target, 'result.json');
    let prior;
    try { prior = read(filename); } catch { prior = {}; }
    if (!prior || typeof prior !== 'object' || Array.isArray(prior)) prior = {};
    write(filename, {...prior, status: prior.status ?? 'blocked', reason: prior.reason ?? 'This finished run no longer owns its claim.',
      claim_released: true, needs_recovery: false, release_pending: false, claim_resolution: proof, acceptance_verified: false});
  }
  return proof;
}
