// Read terminal evidence before a run becomes eligible for retention.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {alive} from './runtime.mjs';
import {completionEvent, reasonCode} from '../notify.mjs';
import {branchOutcome} from './branch-outcome.mjs';
import {testResultsInspection} from './test-results-publish.mjs';
import {readLanderInput} from '../planning-joppa/lander-input.mjs';

export const readJson = file => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
};
export const directory = file => {
  try { const stat = fs.lstatSync(file); return stat.isDirectory() && !stat.isSymbolicLink() ? stat : null; }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
};
function checkoutPresent(launch) {
  const owner = launch.discardCheckout;
  for (const file of [owner?.path, owner?.discardedPath].filter(Boolean)) {
    const stat = directory(file);
    if (stat && stat.dev === owner.dev && stat.ino === owner.ino) return true;
  }
  const retained = launch.retained?.checkout;
  if (retained && retained !== owner?.path && retained !== owner?.discardedPath && directory(retained)) return true;
  return false;
}
export function processStarts() {
  const starts = new Map();
  const result = spawnSync('ps', ['-ax', '-o', 'pid=,lstart='], {
    encoding: 'utf8', timeout: 5000, maxBuffer: 8 << 20, env: {...process.env, LC_ALL: 'C', TZ: 'UTC'}
  });
  if (result.error || result.status !== 0) return starts;
  for (const line of result.stdout.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length !== 6) continue;
    const [pid, day, month, date, time, year] = fields;
    const stamp = `${day}, ${date.padStart(2, '0')} ${month} ${year} ${time} GMT`;
    const start = Date.parse(stamp);
    if (Number.isFinite(start) && new Date(start).toUTCString() === stamp) starts.set(Number(pid), start);
  }
  return starts;
}

// Share one lazy process snapshot within a scan. Take another before archiving.
export function retentionLocks() {
  let starts;
  return (folder, launch) => {
    const file = path.join(folder, '.lock');
    const stat = fs.lstatSync(file, {throwIfNoEntry: false});
    if (!stat) return false;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32 || fs.realpathSync(file) !== file) return true;
    const text = fs.readFileSync(file, 'utf8').trim();
    const pid = Number(text);
    if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff) return true;
    if (!alive(pid)) return false;

    // A container PID can match a later host process. Only relax the nested Docker lock.
    if (!launch || (launch.config.laneRuntime ?? 'docker') !== 'docker' || !launch.config.image ||
        path.dirname(folder) !== launch.runFolder || stat.uid !== process.getuid() ||
        !Number.isSafeInteger(launch.launchPgid) || launch.launchPgid <= 1 || launch.launchPgid > 0x7fffffff ||
        !Number.isInteger(readJson(path.join(folder, 'outcome.json'))?.exit_code)) return true;
    const created = Date.parse(launch.createdAt), finished = Date.parse(launch.result?.finishedAt);
    if (!(created <= stat.mtimeMs && stat.mtimeMs <= finished && stat.ctimeMs <= finished) ||
        new Date(created).toISOString() !== launch.createdAt || new Date(finished).toISOString() !== launch.result.finishedAt) return true;
    try { process.kill(-launch.launchPgid, 0); return true; }
    catch (error) { if (error.code !== 'ESRCH') return true; }
    starts ??= processStarts();
    const start = starts.get(pid);
    return !start || start <= finished || start > Date.now();
  };
}

export function terminalRecord(folder, config, locked = retentionLocks()) {
  const launch = readJson(path.join(folder, 'launch.json'));
  if (fs.lstatSync(path.join(folder, 'worker.lock'), {throwIfNoEntry: false}) ||
      launch?.interruptedRecovery ||
      launch?.outcomeRecovery?.state === 'pending' || launch && checkoutPresent(launch)) return null;
  const owner = readJson(path.join(folder, '.retention-owner.json'));
  if ([launch?.worker?.pid, launch?.launchPgid, owner?.pid].some(alive) || locked(folder)) return null;
  const dolber = Boolean(launch?.config?.id);
  const native = dolber && launch.runFolder?.startsWith(folder + path.sep) && directory(launch.runFolder) ?
    fs.readdirSync(launch.runFolder).sort().reverse().map(name => path.join(launch.runFolder, name))
      .find(file => directory(file) && fs.existsSync(path.join(file, 'outcome.json'))) : null;
  const recordFolder = native || launch?.medullaRun || folder;
  if (recordFolder !== folder && (!(dolber ? recordFolder.startsWith(folder + path.sep) :
      path.dirname(recordFolder) === path.dirname(folder)) || !directory(recordFolder))) return null;
  if (recordFolder !== folder && locked(recordFolder, native ? launch : undefined)) return null;
  const artifacts = path.join(recordFolder, 'artifacts');
  const result = readJson(path.join(artifacts, 'result.json'));
  const outcome = readJson(path.join(recordFolder, 'outcome.json'));
  const publication = readJson(path.join(artifacts, 'publication.json'));
  if (publication && ['uncertain', 'pending', 'started'].includes(publication.status)) return null;
  if (dolber && testResultsInspection(launch)) return null;
  const finished = dolber ? launch.result?.finishedAt : outcome &&
    result?.claim_released === true && !result.needs_recovery && !result.release_pending;
  if (!finished || launch && !launch.result?.finishedAt) return null;
  if (dolber && (launch.result.held || !(launch.result.completed || branchOutcome(launch) || launch.result.pendingDelivery ||
      launch.result.released || launch.result.blockConfirmed))) return null;
  const state = readJson(path.join(artifacts, 'lander.json'));
  const input = readLanderInput(artifacts)?.assignment || readJson(path.join(artifacts, 'run-subject.json'));
  let item;
  try { item = /^PLANNING_JOPPA_(?:ITEM|AC|REQ):\s*["']?([^\n"']+)/m.exec(fs.readFileSync(path.join(recordFolder, 'vars.yaml'), 'utf8'))?.[1]?.trim(); } catch {}
  const selected = input?.selected || (item ? {address: item} : null);
  const runtime = readJson(path.join(recordFolder, 'runtime.json')) || {};
  const stamp = /^(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})/.exec(path.basename(folder));
  const started = stamp ? new Date(`${stamp[1]}T${stamp[2]}:${stamp[3]}:${stamp[4]}`).toISOString() : null;
  const ended = launch?.result?.finishedAt || fs.statSync(path.join(artifacts, 'result.json')).mtime.toISOString();
  const landed = publication?.status === 'confirmed' ? (publication.arguments?.operations || [])
    .filter(row => row.command?.op === 'archive_object').map(row => row.command.target) : [];
  const tasks = (input?.items || []).map(item => item.address);
  const success = dolber ? launch.result.code === 0 : state ? tasks.length > 0 && tasks.every(task => landed.includes(task)) :
    outcome.exit_code === 0 && ['published', 'unchanged'].includes(result.status);
  return {schema: 1, source: dolber ? 'dolber' : 'planner', run_id: path.basename(folder), folder,
    record_folder: recordFolder, ended_at: ended, success, workspace: config.workspace, server: config.url,
    engine: launch?.engine || runtime.engine, workflow: launch?.workflow || runtime.workflow,
    config_snapshot: owner?.config_snapshot, assignment: input, lander: state,
    landed_tasks: landed,
    status: dolber ? launch.result.requeued ? 'REQUEUED' : branchOutcome(launch) || (success ? 'READY' : launch.result.blocked ? 'BLOCKED' : 'FAILED') :
      state ? landed.length ? success ? 'READY' : 'PARTIAL' : 'BLOCKED' : success ? 'READY' : result.status === 'blocked' ? 'BLOCKED' : 'FAILED',
    result: dolber ? launch.result : result,
    outcome: dolber && launch.result.gateFailure && outcome ? {
      exit_code: Number.isInteger(outcome.exit_code) ? outcome.exit_code : null, outcome: outcome.outcome === 'failed' ? 'failed' : 'unknown',
    } : outcome,
    selected: selected?.address || launch?.address || launch?.task || launch?.ticket,
    title: selected?.document?.data?.title || selected?.data?.title || selected?.title || launch?.ticket || item,
    started_at: launch?.worker?.startedAt || launch?.createdAt ||
      started,
    tasks,
    reason_code: (dolber ? reasonCode(completionEvent(launch, launch.result, artifacts)) : result?.reason_code) || (success ? 'READY' : 'FAILED')};
}
