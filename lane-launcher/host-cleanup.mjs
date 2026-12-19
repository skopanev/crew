import fs from 'node:fs';
import path from 'node:path';
import {checkedStop} from './host-build-recovery.mjs';
import {createHash} from 'node:crypto';

const plain = file => {
  const stat = fs.lstatSync(file);
  return stat.isFile() && !stat.isSymbolicLink() && fs.realpathSync(file) === file;
};
// Every wrapped body records its intent before spawn. Missing proof keeps the checkout and claim held.
export function hostWriterGone(run) {
  if (!Number.isSafeInteger(run.launchPgid) || run.launchPgid <= 1) return false;
  try { process.kill(-run.launchPgid, 0); return false; }
  catch (error) { if (error.code !== 'ESRCH') return false; }
  try {
    const root = run.hostStartup?.control;
    if (typeof root !== 'string' || !path.isAbsolute(root) || fs.realpathSync(root) !== root ||
      !fs.statSync(root).isDirectory() || (fs.statSync(root).mode & 0o077) !== 0) return false;
    for (const name of fs.readdirSync(root).filter(name => /^invocation-[a-f0-9-]{36}\.json$/.test(name))) {
      const file = path.join(root, name);
      if (!plain(file)) return false;
      const entry = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (entry.schema !== 1 || entry.state !== 'finished' || entry.verified !== true || path.dirname(entry.receipt ?? '') !== root ||
        !plain(entry.receipt) || createHash('sha256').update(fs.readFileSync(entry.receipt)).digest('hex') !== entry.sha256)
        return false;
      if (entry.build !== undefined) {
        if (name !== 'invocation-' + entry.build + '.json') return false;
        checkedStop(root, entry.build, entry);
      }
      const proof = JSON.parse(fs.readFileSync(entry.receipt, 'utf8'));
      if (proof.stop_confirmed !== true || proof.survivors_unknown === true ||
        !Array.isArray(proof.survivors) || proof.survivors.length !== 0) return false;
    }
    return true;
  } catch { return false; }
}
export function verifiedScratch(run) {
  const scratch = run.hostStartup?.scratch;
  if (!scratch || !fs.existsSync(scratch.path)) return;
  if (!hostWriterGone(run) || scratch.path !== run.laneTmp || fs.realpathSync(scratch.path) !== scratch.path ||
    !path.basename(scratch.path).startsWith('crew-host-run-')) throw new Error('HOST_SCRATCH: ownership is unconfirmed');
  const current = fs.lstatSync(scratch.path);
  if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== scratch.dev || current.ino !== scratch.ino ||
    current.uid !== process.getuid()) throw new Error('HOST_SCRATCH: directory identity changed');
  return scratch.path;
}
export function removeHostProfiles(run) {
  if (run.config?.laneRuntime !== 'host') return;
  const root = verifiedScratch(run);
  if (!root) return;
  for (const name of ['codex-home', 'claude-home', 'agy-home']) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) continue;
    const stat = fs.lstatSync(file);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid())
      throw new Error('HOST_PROFILE: directory identity is unconfirmed');
    fs.rmSync(file, {recursive: true});
  }
  run.hostStartup.profilesRemovedAt = new Date().toISOString();
}
export function removeHostScratch(run) {
  if (run.config?.laneRuntime !== 'host') return;
  const root = verifiedScratch(run);
  if (root) fs.rmSync(root, {recursive: true});
}
