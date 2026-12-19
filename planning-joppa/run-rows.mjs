// Planner run rows read from existing run folders. No history store.
import {markRepeatedInvalid} from './retry.mjs';
import {readLanderInput} from './lander-input.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {tail} from './run-files.mjs';
import {landingPace} from '../lane-launcher/avg-pace.mjs';
import {historyRows} from '../lander/history-rows.mjs';
import {plannerHistoryRows, readHistory} from '../lane-launcher/retention-history.mjs';

const json = file => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw new Error('Run state unavailable: ' + file);
  }
};
const alive = pid => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
};
const modified = file => {
  try { return fs.statSync(file).mtime.toISOString(); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
};

function readFolders(root) {
  let folders;
  try { folders = fs.readdirSync(root, {withFileTypes: true}); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const launches = new Map(folders.filter(entry => entry.isDirectory())
    .map(entry => [entry.name, json(path.join(root, entry.name, 'launch.json'))]));
  return {folders, launches};
}

// A snapshot belongs to one synchronous read. Admission still checks live workers.
export function plannerSnapshot(root, pool, scope) {
  const files = readFolders(root);
  if (!files) return {size: pool.size, rows: []};
  const {current, size} = pool.snapshot ? pool.snapshot(files.launches) : pool;
  return {size, rows: plannerRows(root, current, Infinity, scope, files)};
}

export function plannerRows(root, current = null, limit = 30, scope = null, files = readFolders(root)) {
  if (!files) return [];
  const invalid = scope?.retry_by_reason?.REPEATED_INVALID === 'on_revision' ? new Map() : null;
  const {folders, launches} = files;
  const readJson = file => json(file);
  const tracked = new Map((Array.isArray(current) ? current : [current]).filter(Boolean).map(run => [run.folder, run]));
  const nested = new Set([...launches.values()].map(run => run?.medullaRun).filter(Boolean).map(folder => path.resolve(folder)));
  const rows = folders.filter(entry => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}_/.test(entry.name))
    .filter(entry => !nested.has(path.resolve(root, entry.name)))
    .sort((a, b) => b.name.localeCompare(a.name)).flatMap(entry => {
      const folder = path.join(root, entry.name);
      const launch = launches.get(entry.name);
      if (scope?.dispatcherId && launch?.dispatcherId && scope.dispatcherId !== launch.dispatcherId) return [];
      const recordFolder = launch?.medullaRun || folder;
      const engine = launch?.engine || readJson(path.join(recordFolder, 'runtime.json'))?.engine;
      const artifacts = path.join(recordFolder, 'artifacts');
      const input = readLanderInput(artifacts)?.assignment;
      const result = readJson(path.join(artifacts, 'result.json'));
      if (invalid && result) invalid.set(folder, result);
      const landing = landingPace(input, readJson(path.join(artifacts, 'lander.json')), result);
      let vars = '';
      try { vars = fs.readFileSync(path.join(recordFolder, 'vars.yaml'), 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      const subject = input?.joppa?.scope === 'requirement' ? input.requirement : input?.ac;
      // A configured flow records the complete selected object. Its identity and revision dedupe later passes.
      // The claim and its release change the item revision, so a finished run records the revision it left.
      const selected = input?.selected && typeof input.selected === 'object' ? input.selected :
        launch?.address ? {address: launch.address} : null;
      const ac = selected?.address || subject?.id || /^PLANNING_JOPPA_(?:REQ|AC|ITEM):\s*["']?([^\n"']+)/m.exec(vars)?.[1]?.trim();
      if (!ac) return [];
      const revision = Number.isSafeInteger(result?.selected_revision) ? result.selected_revision :
        selected?.current_revision ?? selected?.revision;
      const title = item => {
        if (!item) return '';
        const data = input?.joppa?.objects?.[item.id]?.document?.data;
        if (data?.title) return data.title;
        try { return JSON.parse(item.text).data?.title || item.id; } catch { return item.id; }
      };
      const label = selected ? selected.document?.data?.title || selected.data?.title || selected.title || ac :
        input ? title(subject) : ac;
      const batch = [...new Set((input?.items || []).map(item => item.address).filter(Boolean))];
      const batchKind = batch.every(address => input?.schema?.types?.[address.split(':')[0]]?.role === 'task') ? 'Tasks' : 'items';
      const batchLabel = batch.length ? `${batch.length} ${batchKind}` : null;
      const journal = tail(path.join(recordFolder, 'journal.jsonl')).split('\n').flatMap(line => {
        try { return [JSON.parse(line)]; } catch { return []; }
      });
      const last = journal.at(-1);
      const trackedRun = tracked.get(folder);
      const active = trackedRun?.ended === false && alive(trackedRun.pid);
      const released = readJson(path.join(artifacts, 'release.json'));
      const claim = readJson(path.join(artifacts, 'claim.json'));
      if (scope && (input?.workspace && input.workspace !== scope.workspace ||
          claim?.server && claim.server !== scope.url)) return [];
      const publication = readJson(path.join(artifacts, 'publication.json'));
      const writtenStage = publication?.status === 'confirmed' ? publication.arguments?.operations?.flatMap(({command}) =>
        command?.op === 'save_object' && `${command.kind}:${command.id}` === ac &&
        typeof command.data?.stage === 'string' ? [command.data.stage] : []).at(-1) : undefined;
      const status = active ? 'RUNNING' : ['published', 'unchanged'].includes(result?.status) ? 'READY' :
        result?.reason?.startsWith('Required owner decision:') ? 'HUMAN' :
        result?.status === 'blocked' ? 'BLOCKED' : last?.next === '__exit_fail__' || launch?.result?.code ? 'FAILED' : 'STOPPED';
      // Historical active-work refusals are selection skips, not work results.
      if (!active && ['ACTIVE_TASK', 'HELD_RUN', 'LIVE_TASK', 'AC_STAGE', 'TASK_PREREQUISITE'].includes(result?.reason_code)
          && !Object.hasOwn(scope?.retry_by_reason || {}, result?.reason_code)
          && !Object.hasOwn(scope?.retry_delay_seconds_by_reason || {}, result?.reason_code)) return [];
      let stage = '';
      let reasonCode = result?.reason_code;
      if (active) {
        stage = last?.next && !last.next.startsWith('__') ? last.next : last?.node || 'prepare';
        try {
          const step = fs.readdirSync(path.join(recordFolder, 'steps')).sort().at(-1);
          if (step) stage = step.replace(/^\d+-/, '');
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      } else if (status !== 'READY') {
        const failure = [...journal].reverse().find(row => ['failed', 'needs_human', '__exit_fail__'].includes(row.next)
          && !['failed', 'needs_human'].includes(row.node));
        reasonCode ||= failure?.node === 'rejected' ? 'REJECTED' : failure?.signal;
        stage = status === 'HUMAN' ? 'HUMAN' :
          reasonCode || (released?.status === 'confirmed' && !result ? 'INTERRUPTED' : status);
      }
      if (!active && (publication?.status === 'confirmed' || reasonCode)) {
        // Owner: STATUS already shows the reason code. The stage column shows only the written stage.
        stage = writtenStage ? `→ ${writtenStage}` : reasonCode || 'NO_STAGE_WRITE';
      }
      const partial = !active && reasonCode === 'PARTIAL_LANDING' && landing?.paceCount > 0;
      const displayStatus = partial ? `LANDED ${landing.paceCount}/${landing.taskCount}` :
        !active && typeof reasonCode === 'string' && reasonCode ? reasonCode : status;
      const negative = ['FAIL', 'DISPUTED', 'REJECTED'].includes(reasonCode) || writtenStage === 'to_decide';
      const outcomeTone = !active ? negative ? 'red' : scope?.result_colors ?
        scope.result_colors[reasonCode] || scope.result_colors[writtenStage] ||
        (status === 'FAILED' ? 'red' : scope.result_colors.default || 'yellow') : status === 'READY' ? 'ready' : undefined : undefined;
      const match = /^(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})-(.+)$/.exec(entry.name);
      const start = match ? new Date(`${match[1]}T${match[2]}:${match[3]}:${match[4]}`).toISOString() : modified(folder);
      const end = active ? undefined : trackedRun?.finishedAt || launch?.result?.finishedAt ||
        modified(path.join(artifacts, 'result.json')) || modified(path.join(artifacts, 'release.json')) ||
        modified(path.join(folder, 'journal.jsonl')) || start;
      const slot = launch?.slot || input?.slot;
      const prefix = slot ? `[${slot}] ` : '';
      return [{ticket: prefix + label, acTitle: selected ? prefix + label : input ? title(subject) : '', ac,
        slot, repository:selected?.document?.data?.repository, runFolder: folder,
        ...(batchLabel ? {batchLabel: prefix + batchLabel} : {}),
        ...(selected && Number.isSafeInteger(revision) ? {attemptKey: JSON.stringify([ac, revision])} : {}),
        ...(result?.item_revisions ? {attemptKeys: Object.entries(result.item_revisions)
          .filter(([address, value]) => address.includes(':') && Number.isSafeInteger(value))
          .map(([address, value]) => JSON.stringify([address, value]))} : {}),
        runId: match?.[5] || entry.name, engine: engine?.version, start, end, active, status, displayStatus, stage, reasonCode,
        ...(landing || {paceCount: status === 'READY' && !negative && publication?.status !== 'uncertain' ? 1 : 0}),
        ...(partial ? {status: 'PARTIAL', outcomeTone: 'ready'} : outcomeTone ? {outcomeTone} : {})}];
    });
  const present = new Set(folders.map(entry => entry.name));
  const history = readHistory(scope?.history_folder || root + '-history', true);
  const archived = plannerHistoryRows(history.retained, present, scope);
  for (const row of archived) present.add(path.basename(row.runFolder));
  if (invalid) for (const record of history.retained) {
    if (record.source === 'planner' && !invalid.has(record.folder) &&
        (!scope.workspace || record.workspace === scope.workspace) && (!scope.url || record.server === scope.url))
      invalid.set(record.folder, record.result);
  }
  const combined = [...rows, ...archived, ...historyRows(root, present, scope, history.lander)]
    .sort((a, b) => Number(b.active) - Number(a.active) || Date.parse(b.start) - Date.parse(a.start));
  if (invalid) markRepeatedInvalid(combined, invalid);
  return combined.slice(0, limit);
}

export function titleCell(row, width) {
  if (row.batchLabel) return '';
  const clip = (text, size) => {
    const chars = Array.from(text.replace(/[\x00-\x1f\x7f]/g, ' '));
    return chars.length > size ? chars.slice(0, size - 1).join('') + '…' : chars.join('');
  };
  return clip(row.acTitle || row.ticket, width);
}
