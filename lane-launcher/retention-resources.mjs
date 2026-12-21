// Remove only resources that belong to one archived, terminal run.
import fs from 'node:fs';
import path from 'node:path';
import {readJson, directory} from './retention-record.mjs';
import {removeHostScratch} from './host-cleanup.mjs';

export function removeResources(record) {
  const launch = readJson(path.join(record.folder, 'launch.json'));
  if (launch?.config?.laneRuntime === 'host') removeHostScratch(launch);
  const snapshots = path.join(path.dirname(record.folder), '.config-snapshots');
  const definition = record.workflow?.root && path.dirname(record.workflow.root);
  if (definition && record.engine?.root && directory(definition)) {
    const expected = path.join(record.engine.root, '.medulla', 'definitions');
    const snapshot = record.config_snapshot && path.dirname(record.config_snapshot);
    const owner = readJson(path.join(definition, 'owner.json'));
    const manifest = snapshot && readJson(path.join(snapshot, 'runtime.json'));
    const owned = owner?.folder && [record.folder, snapshot].includes(owner.folder) ||
      manifest?.workflow?.root === record.workflow.root && path.basename(definition) === path.basename(snapshot) ||
      record.source === 'dolber' && path.basename(definition) === record.run_id;
    if (path.dirname(definition) === expected && fs.realpathSync(definition) === definition && owned) {
      fs.rmSync(definition, {recursive: true});
    }
  }
  const copies = [record.config_snapshot && path.dirname(record.config_snapshot),
    path.join(snapshots, path.basename(record.record_folder))].filter(Boolean);
  for (const copy of copies) {
    const relative = path.relative(snapshots, copy);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue;
    const folder = path.join(snapshots, relative.split(path.sep)[0]);
    if (directory(folder) && fs.realpathSync(folder) === folder) fs.rmSync(folder, {recursive: true});
  }
}

// Keep the original paths in the gate receipts until all members of this group land.
export function unresolvedBatch(config, record) {
  if (record.lander?.batchInteraction?.status !== 'REPRODUCED_ON_COMBINED') return false;
  if (!config.retained_runs_folder) return true;
  const id = path.basename(record.record_folder).replace(/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-/, '');
  const folder = path.join(config.retained_runs_folder, id);
  const owner = readJson(path.join(folder, 'owner.json'));
  const saved = readJson(path.join(folder, 'artifacts', 'lander.json'))?.batchInteraction;
  return owner?.run !== record.record_folder || saved?.status !== 'REPRODUCED_ON_COMBINED' ||
    !Array.isArray(saved.outstanding) || saved.outstanding.length !== 0;
}

// Keep the small red-branch proof at its existing path until its Task lands.
export function compactEvidence(config, terminal, history, policy, {dryRun, now}) {
  const root = config.retained_runs_folder, removed = [];
  if (!root || !directory(root) || fs.realpathSync(root) !== root) return removed;
  const records = [...terminal];
  if (directory(history)) for (const name of fs.readdirSync(history).filter(name => name.endsWith('.retention.json'))) {
    const record = readJson(path.join(history, name));
    if (record?.source === 'planner' && record.result?.claim_released === true && !record.result.needs_recovery) records.push(record);
  }
  const entries = fs.readdirSync(root, {withFileTypes: true}).filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
    .flatMap(entry => {
      const folder = path.join(root, entry.name), owner = readJson(path.join(folder, 'owner.json'));
      const record = records.find(row => row.folder === owner?.run || row.run_id.endsWith('-' + entry.name));
      return record ? [{folder, record}] : [];
    }).sort((a, b) => Date.parse(b.record.ended_at) - Date.parse(a.record.ended_at));
  for (const [{folder, record}, index] of entries.map((entry, index) => [entry, index])) {
    if (removed.length >= policy.maxRemovals) break;
    if (index < policy.maxRuns && now - Date.parse(record.ended_at) < policy.failedHours * 3600000) continue;
    const checks = path.join(folder, 'artifacts', 'checks');
    const state = readJson(path.join(folder, 'artifacts', 'lander.json'));
    const group = state?.batchInteraction;
    if (group?.status === 'REPRODUCED_ON_COMBINED' &&
        (!Array.isArray(group.outstanding) || group.outstanding.length)) continue;
    if (!directory(checks) || !state || !readJson(path.join(folder, 'artifacts', 'input.json')) ||
        !fs.existsSync(path.join(history, record.run_id + '.json')) &&
        !fs.existsSync(path.join(history, record.run_id + '.retention.json'))) continue;
    if (!dryRun) fs.rmSync(checks, {recursive: true});
    removed.push(checks);
  }
  return removed;
}
