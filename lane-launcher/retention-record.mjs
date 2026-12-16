// Read terminal evidence before a run becomes eligible for retention.
import fs from 'node:fs';
import path from 'node:path';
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
export function terminalRecord(folder, config) {
  const launch = readJson(path.join(folder, 'launch.json'));
  if (fs.lstatSync(path.join(folder, 'worker.lock'), {throwIfNoEntry: false}) ||
      launch?.interruptedRecovery ||
      launch?.outcomeRecovery?.state === 'pending' || launch && checkoutPresent(launch)) return null;
  const owner = readJson(path.join(folder, '.retention-owner.json'));
  let lockPid;
  try { lockPid = Number(fs.readFileSync(path.join(folder, '.lock'), 'utf8').trim()); } catch {}
  if ([launch?.worker?.pid, launch?.launchPgid, owner?.pid, lockPid].some(alive)) return null;
  const dolber = Boolean(launch?.config?.id);
  const native = dolber && launch.runFolder?.startsWith(folder + path.sep) && directory(launch.runFolder) ?
    fs.readdirSync(launch.runFolder).sort().reverse().map(name => path.join(launch.runFolder, name))
      .find(file => directory(file) && fs.existsSync(path.join(file, 'outcome.json'))) : null;
  const recordFolder = native || launch?.medullaRun || folder;
  if (recordFolder !== folder && (!(dolber ? recordFolder.startsWith(folder + path.sep) :
      path.dirname(recordFolder) === path.dirname(folder)) || !directory(recordFolder))) return null;
  try { if (alive(Number(fs.readFileSync(path.join(recordFolder, '.lock'), 'utf8').trim()))) return null; } catch {}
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
    result: dolber ? launch.result : result, outcome,
    selected: selected?.address || launch?.address || launch?.task || launch?.ticket,
    title: selected?.document?.data?.title || selected?.data?.title || selected?.title || launch?.ticket || item,
    started_at: launch?.worker?.startedAt || launch?.createdAt ||
      started,
    tasks,
    reason_code: (dolber ? reasonCode(completionEvent(launch, launch.result, artifacts)) : result?.reason_code) || (success ? 'READY' : 'FAILED')};
}
