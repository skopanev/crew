import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {setTimeout as sleep} from 'node:timers/promises';
import {FLOW_OPERATION_MS, read, require, run, write} from './common.mjs';
import {Joppa, Maintenance} from './mcp.mjs';
import {fail} from './flow-failure.mjs';
import {observeRelease} from './flow-recovery.mjs';
import {recordHistory} from './run-history.mjs';
import {notifyRepeat} from './repeat-notify.mjs';
import {scheduleRetention} from '../lane-launcher/run-retention.mjs';

export function timeoutDiagnosis(folder) {
  let outcome;
  try { outcome = read(path.join(folder, 'outcome.json')); } catch { return null; }
  const error = outcome?.error ?? {};
  if (error.code !== 'E_DEADLINE' && outcome?.outcome !== 'timed_out') return null;
  return {status: 'blocked', reason_code: 'TIMEOUT', error,
    reason: error.message || 'The configured workflow exceeded its time limit'};
}

export function groupAlive(pgid) {
  try {
    const rows = run(['ps', '-axo', 'pgid=,stat='], 2);
    return rows.split('\n').some(row => { const [group, state] = row.trim().split(/\s+/); return Number(group) === pgid && state && !state.startsWith('Z'); });
  } catch { return true; }
}

export const transient = error => error instanceof Maintenance || error.name === 'TimeoutError' ||
  /transport failed|disconnected|timed out/.test(error.message);

export async function releaseOnce(config, target, reason) {
  const signal = AbortSignal.timeout(FLOW_OPERATION_MS), api = new Joppa(config.url, config.token_file, config.mcp_command, {signal});
  if (!await observeRelease(api, config, target)) await fail(api, config, target, reason);
}

export async function release(config, folder, reason, stopped) {
  const target = path.join(folder, 'artifacts'), resultFile = path.join(target, 'result.json');
  const delays = [0, 5, 15, 30, 60, 120, 180, 240, 300];
  try {
    require(stopped, 'Medulla shutdown was not confirmed; claim retained');
    for (const [attempt, delay] of delays.entries()) {
      if (delay) {
        console.error(`flow claim release waits ${delay} s for Joppa to answer (${attempt} of ${delays.length - 1})`);
        await sleep(delay * 1000);
      }
      try { await releaseOnce(config, target, reason); return; }
      catch (error) {
        if (!transient(error) || attempt === delays.length - 1) throw error;
        write(resultFile, {status: 'blocked', reason, release_error: error.message,
          claim_released: false, release_pending: true, acceptance_verified: false});
      }
    }
  } catch (error) {
    write(resultFile, {status: 'blocked', reason, release_error: error.message,
      claim_released: false, needs_recovery: true, acceptance_verified: false});
    console.error('flow claim needs recovery: ' + error.message);
  }
}

export async function execute(command, env, cwd, config, snapshot) {
  let child, folder, timer, stopped, finished = false;
  const root = fs.realpathSync(config.runs_folder), selectedClaim = env.PLANNING_JOPPA_CLAIM;
  const send = signal => {
    if (!child?.pid) return;
    try { process.kill(-child.pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  const stop = signal => {
    if (stopped) return;
    stopped = signal;
    if (finished) return;
    send('SIGTERM'); timer = setTimeout(() => send('SIGKILL'), 10_000);
  };
  const handlers = Object.fromEntries(['SIGINT', 'SIGTERM'].map(signal => [signal, () => stop(signal)]));
  for (const [signal, handler] of Object.entries(handlers)) process.on(signal, handler);
  try {
    child = spawn(command[0], command.slice(1), {env, cwd, stdio: ['ignore', 'pipe', 'inherit'], detached: true});
    const exit = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code, signal) =>
      resolve(code ?? 128 + (os.constants.signals[signal] ?? 0))); });
    // Attach a rejection handler before consuming stdout. Spawn failure also closes the stream.
    exit.catch(() => {});
    if (stopped) send('SIGTERM');
    for await (const line of createInterface({input: child.stdout, crlfDelay: Infinity})) {
      const candidate = line.trim();
      if (!folder && path.isAbsolute(candidate) && fs.statSync(candidate, {throwIfNoEntry: false})?.isDirectory() &&
          path.dirname(fs.realpathSync(candidate)) === root) {
        folder = fs.realpathSync(candidate);
        let pinned = {};
        try { pinned = read(path.join(path.dirname(env.CREW_CONFIG_SNAPSHOT), 'runtime.json')); } catch {}
        write(path.join(folder, 'runtime.json'), {engine: {root: env.CREW_ENGINE_ROOT ?? null, version: env.CREW_ENGINE_VERSION ?? null},
          workflow_hash: env.CREW_WORKFLOW_HASH ?? null, workflow: pinned.workflow || {root: env.CREW_WORKFLOW_ROOT ?? null}});
        write(path.join(folder, '.retention-owner.json'), {pid: process.pid, config_snapshot: env.CREW_CONFIG_SNAPSHOT ?? null});
      }
      console.log(line);
    }
    const code = await exit;
    finished = true;
    if (code && folder) {
      let lines = [];
      try { lines = fs.readFileSync(path.join(folder, 'journal.jsonl'), 'utf8').split('\n'); } catch {}
      for (const line of lines) {
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        if (entry?.signal === '__failed__' && entry.message) console.error(`Configured workflow ${entry.node ?? '?'}: ${entry.message}`);
      }
    }
    return stopped ? 128 + os.constants.signals[stopped] : code;
  } finally {
    clearTimeout(timer);
    for (const [signal, handler] of Object.entries(handlers)) process.off(signal, handler);
    const nativeFolder = folder;
    folder ||= selectedClaim ? path.dirname(path.dirname(selectedClaim)) : null;
    if (folder) {
      const claimFile = path.join(folder, 'artifacts/claim.json');
      if (selectedClaim && !fs.existsSync(claimFile)) write(claimFile, read(selectedClaim));
      const diagnosis = timeoutDiagnosis(folder);
      const reason = diagnosis?.reason || (stopped ? 'Configured workflow interrupted' : 'Configured workflow stopped before it confirmed claim release');
      try { recordHistory(config, folder, {finished: true}); }
      catch (error) { console.error('Workflow history could not be saved before claim release: ' + error.message); }
      const shutdownConfirmed = !child?.pid || (child.exitCode !== null || child.signalCode !== null) && !groupAlive(child.pid);
      await release(config, folder, reason, shutdownConfirmed);
      // A parent hold blocks normal release. Only a terminal refusal can prove that no push occurred.
      if (nativeFolder && finished && child.exitCode > 0 && shutdownConfirmed && !stopped && !diagnosis &&
          snapshot && config.repair_budget && fs.existsSync(path.join(folder, 'artifacts/parent-hold.json'))) {
        try {
          const {releaseHeldPrepush} = await import('../lander/recover-prepush.mjs');
          await releaseHeldPrepush(snapshot, config, folder);
        } catch (error) {
          console.error('Held prepush release needs inspection: ' + error.message);
        }
      }
      if (diagnosis) {
        const resultFile = path.join(folder, 'artifacts/result.json');
        write(resultFile, {...(fs.existsSync(resultFile) ? read(resultFile) : {}), ...diagnosis});
      }
      let summary, reported = false;
      const report = async issue => {
        if (issue) console.error(issue.code + ' ' + issue.message);
        try { await notifyRepeat(config, summary, issue, !finished || !shutdownConfirmed || stopped || diagnosis || child?.signalCode); }
        catch (error) { console.error('Lander repeat notification failed: ' + error.message); }
        reported = true;
      };
      try { summary = recordHistory(config, folder, {finished: true}); }
      catch (error) { console.error('Workflow history could not be saved: ' + error.message); }
      // Only the final release observation proves that this run no longer owns any Task.
      if (snapshot && shutdownConfirmed && !stopped && !diagnosis && config.repair_budget &&
          summary?.publication_confirmed && summary.reason_code === 'PREPUSH_FAILED') {
        try {
          const {returnReleasedSize} = await import('../lander/size-return.mjs');
          await returnReleasedSize(snapshot, config, folder, report);
        } catch (error) {
          console.error(error.sizeReturnIssue ? 'Size return stopped.' : 'Size return apply did not start.', error.message);
        }
      }
      if (!reported) await report();
      scheduleRetention(config);
    }
  }
}
