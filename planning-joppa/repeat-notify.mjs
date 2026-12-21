import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createHash, randomUUID} from 'node:crypto';
import {read, write} from './common.mjs';
import {withFileLock} from './file-lock.mjs';
import {validateSelectionNotify, reportSelectionIssues, closeSelectionClients} from '../lane-launcher/selection-notify.mjs';

function alert(first, next) {
  const change = !first.tree || !next.tree ? 'unknown' : first.tree === next.tree ? 'same' : 'changed';
  return {task: next.repository + '/' + next.target, revision: next.run_id, code: 'LANDER_REPEAT',
    message: 'Two consecutive runs landed zero tasks. Reason ' + next.reason_code + '. Tree ' + change +
      '. Runs ' + first.run_id + ' (' + (first.tree || 'unknown') + ') and ' + next.run_id + ' (' + (next.tree || 'unknown') + ').'};
}

// Use a stable revision for the existing delivery receipt, even if a later run reorders the same heads.
function combinedAlert(config, summary) {
  const {base, heads, groups, full, pending} = summary.batch_interaction;
  const sample = groups?.[0];
  if (!summary.publication_confirmed || summary.reason_code !== 'BATCH_INTERACTION' || pending !== summary.reason_code ||
      !summary.batch_size || summary.landed_count !== 0 || summary.delivery?.head ||
      !base || !Array.isArray(heads) || !heads.length || !heads.every(head => typeof head === 'string' && head) ||
      full?.passed !== false || full.infrastructure || sample?.passed !== false || sample.infrastructure ||
      !sample.failedTests?.length || !full.receipt || !sample.receipt) return;
  const run = summary.run_id;
  const id = run.replace(/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-/, '');
  const checks = path.join(config.runs_folder, run, 'artifacts', 'checks');
  const link = file => {
    const relative = path.relative(checks, file);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return;
    const kept = path.join(config.retained_runs_folder, id, 'artifacts', 'checks', relative);
    return [kept, file];
  };
  const original = link(full.receipt), focused = link(sample.receipt);
  if (!original || !focused) return;
  const revision = createHash('sha256').update(JSON.stringify([base, heads.toSorted()])).digest('hex');
  return {task: summary.repository + '/' + summary.target, revision, code: 'REPRODUCED_ON_COMBINED',
    recipient: config.repeatNotify.to, reports: [original, focused],
    message: 'BATCH_INTERACTION in run ' + run + '. Claims released. Review the failure before assigning a branch.'};
}

// A queued warning can outlive either copy. Resolve the links just before delivery.
function withReports(issue) {
  if (!issue.reports) return issue;
  const lines = issue.reports.map((copies, index) => {
    const label = index ? 'Combined sample' : 'Full report';
    const file = copies.find(copy => {
      try { return fs.lstatSync(copy).isFile(); } catch { return false; }
    });
    return file ? label + ' ' + pathToFileURL(file).href : label + ' unavailable. Both copies are missing or inaccessible.';
  });
  return {...issue, message: [issue.message, ...lines].join('\n')};
}

// A warning survives a busy mutex. Fold its receipt into the normal pending list under that mutex.
function restoreWarnings(file) {
  const dir = path.dirname(file);
  const receipts = fs.readdirSync(dir).filter(name => /^warning-[0-9a-f-]{36}\.json$/.test(name));
  const state = fs.existsSync(file) ? read(file) : {};
  if (receipts.length) {
    state.pending ??= [];
    for (const name of receipts) {
      const issue = read(path.join(dir, name));
      if (!state.pending.some(item => item.code === issue.code && item.task === issue.task && item.revision === issue.revision))
        state.pending.unshift(issue);
    }
    write(file, state);
    for (const name of receipts) fs.unlinkSync(path.join(dir, name));
  }
  return state.pending ?? [];
}

// Only the final summary after claim release counts. Keep one streak per destination branch.
export async function notifyRepeat(config, summary, issue, interrupted = false) {
  const route = config.repeatNotify;
  if (!route || !summary?.repository || !summary.target || !summary.ended_at) return;
  const enabled = config.repositories?.some(repo => repo.id === summary.repository && repo.stopAfterReproduction);
  const silent = enabled && (interrupted || ['TIMEOUT', 'GATE_TIMEOUT', 'GATE_INTERRUPTED'].includes(summary.reason_code));
  const combined = enabled && summary.batch_interaction?.status === 'REPRODUCED_ON_COMBINED';
  if (combined && !silent) issue ??= combinedAlert(config, summary);
  validateSelectionNotify(route);
  const key = createHash('sha256').update(JSON.stringify([summary.server, summary.workspace,
    summary.repository, summary.target])).digest('hex');
  const dir = path.join(config.history_folder || config.runs_folder + '-history', 'repeat-notify', key);
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  const file = path.join(dir, 'streak.json'), mutex = path.join(dir, 'mutex');
  fs.closeSync(fs.openSync(mutex, 'a', 0o600));
  if (issue) write(path.join(dir, 'warning-' + randomUUID() + '.json'), issue);
  const pending = await withFileLock(mutex, async () => {
    const old = fs.existsSync(file) ? read(file) : {};
    if (old.last !== summary.run_id && (!old.ended || summary.ended_at >= old.ended)) {
      const zero = !combined && !silent && summary.publication_confirmed && summary.batch_size > 0 && summary.landed_count === 0 &&
        !summary.delivery?.head && summary.reason_code && !['LANDED', 'PARTIAL_LANDING'].includes(summary.reason_code);
      const same = zero && old.first?.reason_code === summary.reason_code;
      const next = {last: summary.run_id, ended: summary.ended_at, pending: old.pending ?? []};
      if (zero) next.first = same ? old.first : {run_id: summary.run_id, tree: summary.tree, reason_code: summary.reason_code};
      if (same) {
        next.repeated = true;
        if (!old.repeated) next.pending.push(alert(old.first, summary));
      }
      write(file, next);
    }
    return restoreWarnings(file).length;
  }, {localOnly: true, timeoutMs: 250}).catch(error => {
    if (!issue || error.name !== 'AbortError' && error.name !== 'TimeoutError') throw error;
    return true;
  });
  if (silent || !pending) return;
  // The slot waits only for local persistence. Delivery can fail without losing the alert.
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--deliver'],
    {detached: true, stdio: ['pipe', 'ignore', 'ignore']});
  child.on('error', error => console.error('Repeat notification deferred', error.message));
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify({id: key, workspace: summary.workspace, stateDir: dir, selectionNotify: route}));
  child.unref();
}

async function deliver(config) {
  const dir = config.stateDir, file = path.join(dir, 'streak.json'), mutex = path.join(dir, 'mutex');
  const delivery = path.join(dir, 'delivery.lock');
  fs.closeSync(fs.openSync(delivery, 'a', 0o600));
  // Serialize senders separately. Never hold the workflow lock during a network operation.
  await withFileLock(delivery, async () => {
    const pending = (await withFileLock(mutex, async () => restoreWarnings(file), {localOnly: true}))
      .filter(item => !item.recipient || item.recipient === config.selectionNotify.to);
    if (!pending?.length) return;
    try {
      await reportSelectionIssues(config, pending.map(withReports), {terminal: true});
      await withFileLock(mutex, async () => {
        const current = read(file);
        current.pending = current.pending.filter(item => !pending.some(sent =>
          sent.code === item.code && sent.task === item.task && sent.revision === item.revision));
        write(file, current);
      }, {localOnly: true});
    } finally { closeSelectionClients(); }
  }, {localOnly: true});
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === '--deliver') {
  await deliver(JSON.parse(fs.readFileSync(0, 'utf8')));
}
