// A terminal integration clone can be removed only when no host or container writes there.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {directory} from '../lane-launcher/retention-record.mjs';
import {cleanup} from './git.mjs';
let observation;
function writers() {
  if (observation && Date.now() - observation.at < 5000) {
    if (observation.error) throw observation.error;
    return observation;
  }
  const run = (bin, args) => {
    const result = spawnSync(bin, args, {encoding: 'utf8', timeout: 10000, maxBuffer: 16 * 1024 * 1024});
    if (result.status !== 0 || result.error) {
      const error = new Error('Cannot confirm checkout writers: ' + bin);
      observation = {at: Date.now(), error};
      throw error;
    }
    return result.stdout;
  };
  const cwd = run('lsof', ['-nP', '-d', 'cwd', '-Fn']).split('\n').filter(line => line.startsWith('n')).map(line => line.slice(1));
  const commands = run('ps', ['-ax', '-o', 'command=']);
  const ids = run('docker', ['ps', '-q']).trim().split(/\s+/).filter(Boolean);
  const mounts = ids.length ? JSON.parse(run('docker', ['inspect', ...ids]))
    .flatMap(row => (row.Mounts || []).filter(mount => mount.RW).map(mount => mount.Source)) : [];
  return observation = {at: Date.now(), cwd, commands, mounts};
}
const inside = (a, b) => a === b || a.startsWith(b + path.sep);
export function noRunWriters(folder) {
  const active = writers();
  return !active.cwd.some(cwd => inside(cwd, folder)) && !active.commands.includes(folder) &&
    !active.mounts.some(mount => inside(mount, folder) || inside(folder, mount));
}
export function checkoutRemovable(state, config) {
  if (!state?.checkout || !directory(state.checkout)) return true;
  const root = config.vars?.WORKTREE_ROOT;
  if (!root || path.dirname(state.checkout) !== root || !directory(root) || fs.realpathSync(root) !== root) return false;
  const stat = directory(state.checkout);
  if (stat.dev !== state.dev || stat.ino !== state.ino || stat.uid !== process.getuid()) return false;
  return noRunWriters(state.checkout);
}
export function removeTerminalCheckout(record, config) {
  const state = record.lander;
  if (!state?.checkout || !directory(state.checkout)) return;
  observation = null;
  if (!checkoutRemovable(state, config)) throw new Error('Integration checkout still has a writer or its identity changed');
  const repository = config.repositories?.find(repo => repo.id === state.repository);
  cleanup({...state, checked: {...state.checked, retainCheckout: false}}, config.vars.WORKTREE_ROOT, repository?.cleanupCommand);
}
