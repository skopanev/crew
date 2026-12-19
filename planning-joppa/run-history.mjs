import fs from 'node:fs';
import path from 'node:path';
import {read, require, write} from './common.mjs';

const load = filename => { try { const value = read(filename); return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; } catch { return {}; } };

// A branch conflict can precede a different failure of the whole batch.
function failedTask(result, failures, reason, tasks) {
  if (!reason || result.reason_code !== reason) return null;
  if (Object.hasOwn(result, 'failed_task')) {
    const address = result.failed_task;
    if (typeof address !== 'string' || !tasks.includes(address)) return null;
    return !Object.hasOwn(failures, address) || failures[address] === reason ? address : null;
  }
  const matches = Object.keys(failures).filter(address => failures[address] === reason);
  return matches.length === 1 && tasks.includes(matches[0]) ? matches[0] : null;
}

export function recordHistory(config, folder, {finished = false} = {}) {
  const artifacts = path.join(folder, 'artifacts'), state = load(path.join(artifacts, 'lander.json'));
  if (!Object.keys(state).length) return;
  const runs = config.runs_folder, history = config.history_folder || runs + '-history';
  require(path.isAbsolute(history) && path.resolve(history) !== path.resolve(runs) && !path.resolve(history).startsWith(path.resolve(runs) + path.sep),
    'history_folder must be absolute and outside runs_folder');
  const target = path.join(history, path.basename(folder) + '.json'), old = load(target);
  const assignment = load(path.join(artifacts, 'input.json')), items = assignment.items?.length ? assignment.items : assignment.selected ? [assignment.selected] : [];
  const result = load(path.join(artifacts, 'result.json')), outcome = load(path.join(folder, 'outcome.json'));
  const runtime = load(path.join(folder, 'runtime.json')), publication = load(path.join(artifacts, 'publication.json'));
  const confirmed = publication.status === 'confirmed' && result.claim_released === true && !result.needs_recovery;
  const archived = new Set(confirmed ? (publication.arguments?.operations ?? []).filter(row => row.command?.op === 'archive_object').map(row => row.command.target) : []);
  const tasks = items.map(item => item.address), landed = tasks.filter(address => archived.has(address)), now = new Date().toISOString();
  const stamp = /^(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})/.exec(path.basename(folder));
  const parsed = stamp ? new Date(`${stamp[1]}T${stamp[2]}:${stamp[3]}:${stamp[4]}`) : null;
  const started = old.started_at || (parsed && Number.isFinite(parsed.getTime()) ? parsed.toISOString() : now);
  const ended = finished ? now : old.ended_at ?? null;
  const elapsed = typeof outcome.duration_s === 'number' ? outcome.duration_s : Math.max(0, (Date.parse(ended || now) - Date.parse(started)) / 1000);
  const checked = state.checked ?? {}, compiler = checked.compilerFailure ?? {}, error = outcome.error ?? {};
  const checks = [...(state.fullCheckHistory ?? []), ...Object.values(state.redFullChecks ?? {}), ...(state.branchChecks ?? [])];
  const first = old.first_error || compiler.diagnostics?.find(row => row.message)?.message || checks.find(check => check?.error)?.error ||
    checked.error || error.message || (result.status === 'blocked' ? result.reason : null);
  const cloud = [];
  if (fs.existsSync(artifacts)) for (const filename of fs.globSync('checks/**/gate-metadata.json', {cwd: artifacts})) {
    const value = load(path.join(artifacts, filename));
    if (Object.keys(value).length) cloud.push({attempt: path.dirname(filename), ...Object.fromEntries(
      ['operation_id', 'operations', 'phases', 'provider'].filter(key => key in value).map(key => [key, value[key]]))});
  }
  const reason = error.code === 'E_DEADLINE' ? 'TIMEOUT' : result.reason_code || state.pending || null;
  const failures = state.failed ?? {};
  const summary = {schema: 1, source: 'lander', run_id: path.basename(folder), engine: runtime.engine ?? null,
    workspace: config.workspace, server: config.url, selected: assignment.selected?.address ?? null, item_revisions: result.item_revisions ?? {},
    repository: state.repository ?? null, tasks, batch_size: tasks.length, landed_tasks: landed, landed_count: landed.length,
    target: state.target ?? null, tree: checked.tree ?? checked.prepushFailure?.tree ?? state.checkpoint?.tree ?? null,
    failed_tasks: failures, failed_task: failedTask(result, failures, reason, tasks), minutes: Math.round(elapsed / 60 * 100) / 100,
    started_at: started, ended_at: ended, reason_code: reason,
    publication_confirmed: confirmed, first_error: first ?? null, compiler_failure: Object.keys(compiler).length ? compiler : null,
    cloud, delivery: {head: state.landed ?? null}, candidate: state.checkpoint ?? null, merge_order: state.checkpoint?.mergeOrder ?? state.mergeOrder ?? [],
    batch_interaction: state.batchInteraction ?? null, updated_at: now};
  write(target, summary);
  return summary;
}
