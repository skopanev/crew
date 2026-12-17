// Display retained summaries after Medulla removes the detailed run folders.
import fs from 'node:fs';
import path from 'node:path';
import {landingPace} from '../lane-launcher/avg-pace.mjs';

export function historyRows(root, present, scope) {
  const folder = scope?.history_folder || root + '-history';
  if (!fs.existsSync(folder)) return [];
  return fs.readdirSync(folder).filter(name => name.endsWith('.json')).flatMap(name => {
    let row;
    try { row = JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return []; throw error; }
    if (row.source !== 'lander' || !row.ended_at || present.has(row.run_id) ||
        scope?.workspace && row.workspace !== scope.workspace || scope?.url && row.server !== scope.url) return [];
    const pace = landingPace(null, null, null, row), count = pace?.paceCount || 0;
    const code = row.reason_code || 'INTERRUPTED', status = count ? count === row.batch_size ? 'READY' : 'PARTIAL' : 'BLOCKED';
    return [{ticket: (row.tasks || []).join(', '), batchLabel: `${row.batch_size} Tasks`,
      ac: row.selected || row.tasks?.[0], repository:row.repository, runFolder: path.join(root, row.run_id),
      runId: row.run_id.slice(20), engine: row.engine?.version, start: row.started_at, end: row.ended_at,
      active: false, status, reasonCode: code, displayStatus: count ? `LANDED ${count}/${row.batch_size}` : code,
      stage: code, outcomeTone: count ? 'ready' : 'red', ...pace,
      attemptKeys: Object.entries(row.item_revisions || {}).map(([address, revision]) => JSON.stringify([address, revision]))}];
  });
}
