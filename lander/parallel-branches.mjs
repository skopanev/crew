import {creditParallel} from './check-clock.mjs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

export function parallelBranchSettings(repo) {
  const command = repo.branchCheckCapacityCommand;
  if (command === undefined) return null;
  if (!Array.isArray(command) || !command.length || command.some(arg => typeof arg !== 'string' || !arg.trim() || arg.includes('\0'))) {
    throw new Error('branchCheckCapacityCommand must contain executable arguments');
  }
  const seconds = repo.branchCheckTimeoutSeconds;
  const poll = repo.branchCheckPollSeconds ?? 5;
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 2147483)
    throw new Error('branchCheckTimeoutSeconds is required to bound the complete parallel search');
  if (!Number.isSafeInteger(poll) || poll < 1 || poll > 2147483)
    throw new Error('branchCheckPollSeconds must be a positive bounded integer');
  return {command, seconds, poll};
}

export function parallelBranchChecks(state, repo, units, root, failures, deadline) {
  const settings = parallelBranchSettings(repo);
  if (!settings) return null;
  if (deadline) {
    settings.seconds = Math.ceil((deadline - Date.now()) / 1000);
    if (settings.seconds <= 0) throw Object.assign(new Error('Parallel branch checks timed out'), {infrastructure:'GATE_TIMEOUT'});
  }
  const start = Date.now();
  const job = {clock:state.clock && {...state.clock, waits:[], end:state.clock.end + state.clock.credit, credit:0}, state: {checkout: state.checkout, base: state.base, target: state.target, introducedTests: state.introducedTests},
    repo, units, root: path.resolve(root), settings, offset: state.branchChecks?.length || 0,
    failures: failures ? [...failures].map(([file, names]) => [file, [...names]]) : null};
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./parallel-driver.mjs', import.meta.url))],
    {input: JSON.stringify(job), encoding: 'utf8', timeout: (settings.seconds + 20) * 1000,
      maxBuffer: 8 * 1024 * 1024});
  if (result.error || result.signal || result.status !== 0) throw new Error('Parallel branch checks interrupted');
  const value = JSON.parse(result.stdout);
  if (value.error) throw Object.assign(new Error(value.error), {infrastructure: value.infrastructure});
  const rows = value.results;
  if (!Array.isArray(rows) || !rows.length || rows.length > units.length ||
      rows.length < units.length && !(failures && rows.some(row => row.failedTests?.length || row.infrastructure)))
    throw new Error('Parallel branch results are incomplete');
  if (value.workers?.length === rows.length) creditParallel(state.clock, value.workers, start, Date.now());
  state.branchChecks ??= [];
  state.branchChecks.push(...value.results.filter(result => result.attempt));
  return value.results;
}
