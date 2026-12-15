// Keep source evidence outside the run retention root.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {saveRecovery} from './failed-checkout.mjs';
import {laneGit} from './retained-checkout.mjs';
import {claimTasks} from './joppa-common.mjs';

const need = (ok, message) => { if (!ok) throw new Error('OUTCOME_RECOVERY: ' + message); };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function sync(file) {
  const fd = fs.openSync(file, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function write(file, bytes) {
  try { fs.writeFileSync(file, bytes, {flag: 'wx', mode: 0o600}); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  need(fs.lstatSync(file).isFile() && fs.realpathSync(file) === file &&
    fs.readFileSync(file).equals(bytes), 'Saved source evidence differs');
  sync(file);
}
export function preserveOutcomeWork(run, stateFile, checkout, artifacts) {
  const snapshot = saveRecovery(run, checkout, artifacts, {details: true});
  const state = fs.realpathSync(run.config.stateDir), runId = path.basename(path.dirname(stateFile));
  need(typeof run.executionId === 'string' && /^[a-zA-Z0-9_-]+$/.test(run.executionId), 'Invalid execution ID');
  const root = path.join(state, 'outcome-recovery'), execution = path.join(root, run.executionId);
  const folder = path.join(execution, runId);
  fs.mkdirSync(folder, {recursive: true, mode: 0o700});
  need(fs.realpathSync(folder) === folder, 'Source evidence directory has a symlink');
  need(!folder.startsWith(path.dirname(stateFile) + path.sep), 'Source evidence remains inside its run');
  const bytes = fs.readFileSync(snapshot.patch), patch = path.join(folder, 'recovery.patch');
  need(digest(bytes) === snapshot.sha256, 'Source patch changed before its copy');
  write(patch, bytes);
  const git = laneGit(checkout, {allowInProgress: true});
  const {dev, ino} = fs.lstatSync(checkout);
  const proof = {kind: 'source-copy-only-not-an-owner-claim', patch, base: snapshot.base,
    tree: snapshot.tree, sha256: snapshot.sha256, bytes: bytes.length,
    head: git('rev-parse', '--verify', 'HEAD^{commit}'), checkout: {path: checkout, dev, ino},
    task: claimTasks(run)[0].address, run: runId};
  const manifest = path.join(folder, 'recovery.json');
  if (fs.existsSync(manifest)) need(isDeepStrictEqual(JSON.parse(fs.readFileSync(manifest, 'utf8')), proof),
    'Saved source manifest differs');
  write(manifest, Buffer.from(JSON.stringify(proof) + '\n'));
  for (const directory of [folder, execution, root, state]) sync(directory);
  return proof;
}
