import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {read, write} from './common.mjs';
import {withFileLock} from './file-lock.mjs';
import {validateSelectionNotify, reportSelectionIssues, closeSelectionClients} from '../lane-launcher/selection-notify.mjs';

function alert(first, next) {
  const change = !first.tree || !next.tree ? 'unknown' : first.tree === next.tree ? 'same' : 'changed';
  return {task: next.repository + '/' + next.target, revision: next.run_id, code: 'LANDER_REPEAT',
    message: 'Two consecutive runs landed zero tasks. Reason ' + next.reason_code + '. Tree ' + change +
      '. Runs ' + first.run_id + ' (' + (first.tree || 'unknown') + ') and ' + next.run_id + ' (' + (next.tree || 'unknown') + ').'};
}

// Only the final summary after claim release counts. Keep one streak per destination branch.
export async function notifyRepeat(config, summary) {
  const route = config.repeatNotify;
  if (!route || !summary?.repository || !summary.target || !summary.ended_at) return;
  validateSelectionNotify(route);
  const key = createHash('sha256').update(JSON.stringify([summary.server, summary.workspace,
    summary.repository, summary.target])).digest('hex');
  const dir = path.join(config.history_folder || config.runs_folder + '-history', 'repeat-notify', key);
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  const file = path.join(dir, 'streak.json'), mutex = path.join(dir, 'mutex');
  fs.closeSync(fs.openSync(mutex, 'a', 0o600));
  await withFileLock(mutex, async () => {
    let old = fs.existsSync(file) ? read(file) : {};
    if (old.last !== summary.run_id && (!old.ended || summary.ended_at >= old.ended)) {
      const zero = summary.publication_confirmed && summary.batch_size > 0 && summary.landed_count === 0 &&
        !summary.delivery?.head && summary.reason_code && !['LANDED', 'PARTIAL_LANDING'].includes(summary.reason_code);
      const same = zero && old.first?.reason_code === summary.reason_code;
      const next = {last: summary.run_id, ended: summary.ended_at, pending: old.pending ?? []};
      if (zero) next.first = same ? old.first : {run_id: summary.run_id, tree: summary.tree, reason_code: summary.reason_code};
      if (same) {
        next.repeated = true;
        if (!old.repeated) next.pending.push(alert(old.first, summary));
      }
      write(file, next);
      old = next;
    }
    if (!old.pending?.length) return;
    try {
      await reportSelectionIssues({id: key, workspace: summary.workspace, stateDir: dir, selectionNotify: route},
        old.pending, {terminal: true});
      write(file, {...old, pending: []});
    } finally { closeSelectionClients(); }
  });
}
