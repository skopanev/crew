import fs from 'node:fs';
import {batchSettings, batchField, batchProjection, batchItems, batchUrgent, batchReady} from './flow-batch.mjs';
import {urgentBatchSettings} from './urgent-batch.mjs';

export {batchMixesUrgent as mixesUrgent} from './flow-batch.mjs';
export {batchField as field, batchProjection as projection, batchItems as select, batchUrgent as isUrgent};
export const members = assignment => assignment.items?.length ? assignment.items : [assignment.selected];
export function settings(config) {
  const batch = batchSettings(config.batch === null ? undefined : config.batch);
  urgentBatchSettings(config);
  return batch;
}

export function ordered(rows, config) {
  if (config.urgent_tag !== undefined || config.order?.some(item => item.field === 'parent.dependents')) return rows;
  return [...rows].sort((left, right) => {
    for (const order of config.order ?? []) {
      let a = batchField(left, order.field) ?? null, b = batchField(right, order.field) ?? null;
      if (a === b) continue;
      if (a === null || b === null) return a === null ? 1 : -1;
      if (order.values) {
        const rank = value => order.values.includes(value) ? order.values.indexOf(value) : order.values.length;
        a = rank(a); b = rank(b);
      }
      if (!(typeof a === 'number' && typeof b === 'number')) { a = String(a); b = String(b); }
      const result = Number(a > b) - Number(a < b);
      if (result) return order.direction === 'desc' ? -result : result;
    }
    return Number(left.address > right.address) - Number(left.address < right.address);
  });
}

export function ready(batch, rows, urgentTag, parents = new Set(), {consume = false} = {}) {
  const normal = batchReady({...batch, manual_start_file: undefined}, rows, urgentTag, parents);
  if (!rows.length || !batch.manual_start_file || normal && !consume) return rows.length > 0 && normal;
  const stat = fs.lstatSync(batch.manual_start_file, {throwIfNoEntry: false});
  if (!stat?.isFile() || stat.size) return normal;
  if (consume) fs.unlinkSync(batch.manual_start_file);
  return true;
}
