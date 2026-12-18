// Compact summaries survive deletion of detailed run folders.
import fs from 'node:fs';
import path from 'node:path';
export function readHistory(folder, includeLander = false) {
  const retained = [], lander = [];
  let names;
  try { names = fs.readdirSync(folder); }
  catch (error) { if (error.code === 'ENOENT') return {retained, lander}; throw error; }
  for (const name of names) {
    const summary = name.endsWith('.retention.json');
    if (!summary && !(includeLander && name.endsWith('.json'))) continue;
    try {
      const row = JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8'));
      if (summary) retained.push(row);
      if (includeLander && row?.source === 'lander') lander.push(row);
    } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  }
  return {retained, lander};
}

export function retentionHistory(root, history = root + '-history') {
  return readHistory(history).retained;
}

export function plannerHistoryRows(retained, present, config) {
  return retained.filter(row => row.source === 'planner' &&
    !present.has(row.run_id) && (!config?.workspace || row.workspace === config.workspace) &&
    (!config?.url || row.server === config.url)).map(row => {
    const result = row.result || {}, selected = row.assignment?.selected;
    const revision = result.selected_revision ?? selected?.current_revision ?? selected?.revision;
    const status = row.status || (row.success ? 'READY' : result.status === 'blocked' ? 'BLOCKED' : 'FAILED');
    const count = row.lander ? row.landed_tasks.length : row.success ? 1 : 0;
    return {ticket: row.title || row.selected, acTitle: row.title, ac: row.selected,
      runFolder: row.folder, runId: row.run_id.slice(20), engine: row.engine?.version,
      start: row.started_at, end: row.ended_at, active: false, status,
      reasonCode: row.reason_code, stage: row.reason_code, displayStatus: row.lander && count ? `LANDED ${count}/${row.tasks.length}` : row.reason_code || status,
      outcomeTone: config?.result_colors?.[row.reason_code] || (row.success ? 'ready' : 'red'), paceCount: count,
      ...(row.tasks.length ? {batchLabel: `${row.tasks.length} Tasks`} : {}),
      ...(Number.isSafeInteger(revision) ? {attemptKey: JSON.stringify([row.selected, revision])} : {}),
      attemptKeys: Object.entries(result.item_revisions || {}).map(([address, value]) => JSON.stringify([address, value]))};
  });
}
