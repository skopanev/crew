// Preserve verified source changes outside expiring run folders.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {saveRecovery} from './failed-checkout.mjs';
import {checkoutPath} from './retained-checkout.mjs';
import {save} from './runtime.mjs';
import {contractDigest} from './joppa-common.mjs';
import {overtimeState, overtimeContexts, OVERTIME_CONTEXT_CHANGED} from './overtime-policy.mjs';
import {supportsOvertimeRecovery} from './workflow-config.mjs';
const need = (ok, message) => { if (!ok) throw new Error('OVERTIME_RECOVERY: ' + message); };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const plain = file => fs.lstatSync(file).isFile() && fs.realpathSync(file) === file;
const identity = run => JSON.stringify([run.workspace, run.config.joppa.url, run.repository.id,
  run.repository.path, run.repository.targetBranch]);
// Queue priority does not change the work in a saved patch.
function recoveryContract(object) {
  const data = {...object.document.data};
  delete data.priority;
  return contractDigest({...object, document: {...object.document, data}});
}
function sync(file) {
  const fd = fs.openSync(file, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
export function preserveOvertimeWork(run, stateFile, artifacts, object) {
  if (run.claim?.ticket?.readyBranch) return null;
  const checkout = checkoutPath(run);
  if (!fs.existsSync(checkout) || !fs.readdirSync(checkout).length) return null;
  need(fs.existsSync(path.join(checkout, '.git')), 'The checkout has files but no private Git directory');
  const snapshot = saveRecovery(run, checkout, artifacts, {details: true});
  return preserveSnapshot(run, stateFile, snapshot, object);
}
export function preserveSnapshot(run, stateFile, snapshot, object, admission) {
  const root = path.join(fs.realpathSync(run.config.stateDir), 'overtime-recovery');
  const directory = path.join(root, run.executionId, path.basename(path.dirname(stateFile)));
  fs.mkdirSync(directory, {recursive: true, mode: 0o700});
  need(fs.realpathSync(directory) === directory, 'Recovery directory has a symlink');
  const patch = path.join(directory, 'recovery.patch'), bytes = fs.readFileSync(snapshot.patch);
  need(digest(bytes) === snapshot.sha256, 'Recovery patch changed before its copy');
  try { fs.writeFileSync(patch, bytes, {flag: 'wx', mode: 0o600}); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  need(plain(patch) && digest(fs.readFileSync(patch)) === snapshot.sha256, 'Saved recovery patch differs');
  sync(patch);
  const proof = {patch, sha256: snapshot.sha256, bytes: bytes.length, base: snapshot.base,
    task: object.address, contract: recoveryContract(object), contexts: overtimeContexts(run.claim.contexts),
    identity: identity(run), ...(admission ? {admission} : {})};
  const manifest = path.join(directory, 'recovery.json');
  if (fs.existsSync(manifest)) need(plain(manifest) &&
    isDeepStrictEqual(JSON.parse(fs.readFileSync(manifest, 'utf8')), proof), 'Saved recovery manifest differs');
  else save(manifest, proof);
  sync(manifest); sync(directory);
  return proof;
}
export function overtimeRecoveryInput(config, object, contexts, repository) {
  const state = overtimeState(object);
  if (!state?.requeued || !state.count || !state.recovery) return null;
  return savedRecoveryInput(config, object, contexts, repository, state.recovery);
}
export function savedRecoveryInput(config, object, contexts, repository, proof) {
  need(!Object.hasOwn(proof, 'review'), 'Review recovery needs a fresh host claim');
  need(!Object.hasOwn(proof, 'pressure'), 'Archived pressure imports cannot restore work');
  need(supportsOvertimeRecovery(config.workflow), 'the configured workflow cannot restore saved work');
  const root = path.join(fs.realpathSync(config.stateDir), 'overtime-recovery');
  need(typeof proof.patch === 'string' && proof.patch.startsWith(root + path.sep) &&
    path.basename(proof.patch) === 'recovery.patch' && plain(proof.patch), 'Recovery patch is missing or outside its root');
  const directory = path.dirname(proof.patch), manifest = path.join(directory, 'recovery.json');
  need(fs.realpathSync(directory) === directory && plain(manifest) &&
    isDeepStrictEqual(JSON.parse(fs.readFileSync(manifest, 'utf8')), proof), 'Task recovery differs from its host manifest');
  const expected = JSON.stringify([config.workspace, config.joppa.url, repository.id, repository.path, repository.targetBranch]);
  // Old manifests include priority. Keep exact matching for those manifests.
  need(proof.task === object.address && proof.identity === expected &&
    (proof.contract === contractDigest(object) || proof.contract === recoveryContract(object)),
    'Task or repository changed');
  if (Array.isArray(contexts) && proof.contexts !== overtimeContexts(contexts)) {
    throw Object.assign(new Error('OVERTIME_RECOVERY: Acceptance context changed; return this Task to planning'),
      {code: OVERTIME_CONTEXT_CHANGED});
  }
  const bytes = fs.readFileSync(proof.patch);
  need(bytes.length === proof.bytes && digest(bytes) === proof.sha256, 'Recovery patch hash changed');
  if (!bytes.length) return null;
  return {...proof, hostDirectory: directory,
    sourcePatch: proof.patch,
    patch: config.laneRuntime === 'host' ? proof.patch : '/workspace/' + path.basename(directory) + '/recovery.patch',
    instruction: 'Continue the restored changes. Complete only this Task. Run all current checks and reviews.'};
}
export function attachOvertimeMount(run) {
  const recovery = run.claim?.ticket?.overtimeRecovery;
  if (!recovery) return;
  need(fs.realpathSync(recovery.hostDirectory) === recovery.hostDirectory, 'Recovery mount changed');
  run.config.readOnlyRepos = [...new Set([...(run.config.readOnlyRepos || []), recovery.hostDirectory])];
}
