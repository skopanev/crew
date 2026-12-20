// A recycled PID can belong to another process. Group membership alone cannot prove a stop.
import {execFileSync} from 'node:child_process';

function present(pid, group = false) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff) throw Error('invalid process identity');
  try { process.kill(group ? -pid : pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

function identity(pid) {
  if (!present(pid)) return null;
  try {
    const row = execFileSync('/bin/ps', ['-o', 'pgid=,lstart=', '-p', String(pid)], {
      encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'], env: {LC_ALL: 'C', TZ: 'UTC'}
    }).trim();
    const match = /^(\d+)\s+(.+)$/.exec(row);
    const start = match && Date.parse(match[2] + ' GMT');
    if (!Number.isSafeInteger(start) || Number(match[1]) <= 1) throw Error('unknown process start');
    return {start, group: Number(match[1])};
  } catch (error) {
    if (!present(pid)) return null;
    throw error;
  }
}

export function buildProcesses(launchGroup) {
  const wrapper = process.pid, owner = process.ppid;
  const {group, start} = identity(wrapper);
  const starts = {[wrapper]: start};
  for (const pid of new Set([owner, group, launchGroup])) {
    if (pid > 1 && pid !== wrapper) starts[pid] = identity(pid)?.start ?? null;
  }
  return {wrapper, owner, group, starts};
}

export function buildStopped(pending, launchGroup) {
  const {starts, wrapper, owner, group} = pending;
  const gone = (pid, pgid = false) => {
    if (!present(pid, pgid)) return true;
    const saved = starts?.[pid];
    if (!Number.isSafeInteger(saved) || saved <= 0) throw Error('missing saved start for ' + pid);
    const current = identity(pid);
    if (!current) return !present(pid, pgid);
    // A group can outlive its leader. Only a new leader of that group proves reuse.
    return current.start > saved && (!pgid || current.group === pid);
  };
  const writer = !gone(wrapper), parent = owner !== 1 && !gone(owner);
  if (writer && parent) return false;
  if (writer || parent || !gone(group, true) || group !== launchGroup && !gone(launchGroup, true))
    throw Error('build process or group still active');
  return true;
}

// A missing leader alone cannot prove that the group and its children exited.
export function requireExited(identities, guard) {
  const ids = new Set([...identities, guard.root.pid, ...guard.stopped_pids.map(p => p.pid)]);
  for (const pid of ids) {
    if (present(pid) || present(pid, true)) throw Error('process or group still present');
  }
  const rows = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,pgid='], {encoding: 'utf8', timeout: 5000});
  const table = rows.trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
  if (!(table.some(row => row[0] === process.pid) && table.every(row => row.length === 3 &&
    row.every(value => Number.isSafeInteger(value) && !ids.has(value))))) throw Error('process snapshot did not confirm exit');
}
