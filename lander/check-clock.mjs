import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {blocked, duration, validIntervals} from '../lane/bin/queue-intervals.mjs';

export function checkClock(repo, started, seconds) {
  const outer = started + seconds * 1000;
  if (repo.checkExecutionSeconds === undefined && repo.checkWaitSeconds === undefined)
    return Number.isFinite(seconds) && seconds > 0 ? {checkDeadline: outer} : {};
  const work = repo.checkExecutionSeconds, wait = repo.checkWaitSeconds;
  if (![work, wait].every(x => Number.isSafeInteger(x) && x > 0) || !Number.isSafeInteger(outer) ||
      !(seconds > 0) || (work + wait) * 1000 + 30000 > 2147483647)
    throw new Error('Expected bounded checkExecutionSeconds, checkWaitSeconds and a workflow deadline');
  const end = Math.min(outer, started + work * 1000);
  return {checkDeadline: end, clock: {started, end, cap: Math.min(outer, end + wait * 1000), waits: [], credit: 0}};
}

// State copies used for diagnosis share one clock. Reloaded runs keep only their existing credit.
export const checkEnd = state => state.clock ? state.clock.end + state.clock.credit : state.checkDeadline;

export function credit(clock, waits) {
  clock.waits = blocked([...clock.waits, ...waits], []);
  clock.credit = Math.min(clock.cap - clock.end, duration(clock.waits));
}

// A worker with no verified wait counts as work for its complete lifetime.
export function creditParallel(clock, workers, start, end) {
  if (!clock || !workers.length) return;
  const wait = [], work = [];
  for (const row of workers) {
    if (!validIntervals([[row.start, row.end]], start, end) ||
        !validIntervals(row.waits, row.start, row.end)) return;
    wait.push(...row.waits);
    work.push(...blocked([[row.start, row.end]], row.waits));
  }
  credit(clock, blocked(wait, work));
}

export function creditGate(state, repo, attempt, commands, receipt, start, end) {
  if (!state.clock || !receipt || receipt.schema !== 1 || receipt.interrupted ||
      receipt.unchanged !== true || receipt.execution_finished !== true || receipt.repository !== repo.path ||
      !equal(receipt.commands, commands) || !Array.isArray(receipt.checks) || !receipt.checks.length) return;
  try {
    if (receipt.cwd !== fs.realpathSync(state.checkout) || receipt.run !== fs.realpathSync(attempt)) return;
    const waits = [];
    let last = start;
    for (const [i, check] of receipt.checks.entries()) {
      if (i < (receipt.resumed_from?.commands ?? 0)) continue;
      const from = Math.round(check.started_at * 1000), to = Math.round(check.finished_at * 1000);
      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < last || to < from || to > end ||
          check.cwd !== receipt.cwd || check.command !== commands[i] || check.timed_out !== false ||
          ![0, 1].includes(check.exit_code) || check.stdout_matches !== true ||
          !validIntervals(check.queue_wait ?? [], from, to)) return;
      last = to;
      if (check.reused_from || !check.queue_wait?.length || check.resource?.reused) continue;
      if (!fs.realpathSync(check.log).startsWith(receipt.run + '/artifacts/gates/') ||
          createHash('sha256').update(fs.readFileSync(check.log)).digest('hex') !== check.sha256) return;
      waits.push(...check.queue_wait);
    }
    credit(state.clock, waits);
  } catch { /* Missing evidence gives no credit. */ }
}
