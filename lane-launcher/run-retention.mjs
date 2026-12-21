// Detailed runs expire only after their compact history is durable.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {alive, save} from './runtime.mjs';
import {terminalRecord, retentionLocks, readJson, directory} from './retention-record.mjs';
import {removeResources, compactEvidence, unresolvedBatch} from './retention-resources.mjs';
import {checkoutRemovable, removeTerminalCheckout, noRunWriters} from '../lander/checkout-retention.mjs';
import {hostWriterGone} from './host-cleanup.mjs';

export function retentionSettings(config) {
  const value = config.retention ?? {};
  if (value === false) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('retention must be an object or false');
  const options = {successHours: 24, failedHours: 72, maxRuns: 200, maxRemovals: 25, ...value};
  for (const key of ['successHours', 'failedHours', 'maxRuns', 'maxRemovals']) {
    if (!Number.isSafeInteger(options[key]) || options[key] < 1)
      throw new Error(`retention.${key} must be a positive integer`);
  }
  return options;
}
function durable(file, value) {
  const temporary = file + '.' + process.pid + '.tmp';
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value) + '\n'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file);
  const parent = fs.openSync(path.dirname(file), 'r');
  try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
}
export function retentionRoot(config) {
  if (config.runs_folder) return config.runs_folder;
  const scoped = path.basename(config.stateDir) === String(config.id).toLowerCase() &&
    path.basename(path.dirname(config.stateDir)) === 'crew-dispatchers';
  return path.join(config.stateDir, ...(scoped ? [] : ['crew-dispatchers', String(config.id).toLowerCase()]), 'runs');
}
function archive(record, history) {
  fs.mkdirSync(history, {recursive: true, mode: 0o700});
  const selected = record.assignment?.selected;
  const compact = {...record, assignment: selected ? {selected: {address: selected.address,
    current_revision: selected.current_revision, revision: selected.revision,
    document: {data: {title: record.title}}}} : null,
    lander: record.lander ? {repository: record.lander.repository, failed: record.lander.failed} : null};
  durable(path.join(history, record.run_id + '.retention.json'), compact);
  if (record.lander && Object.keys(record.lander.failed || {}).length) {
    const artifacts = path.join(history, 'evidence', record.run_id, 'artifacts');
    fs.mkdirSync(artifacts, {recursive: true, mode: 0o700});
    durable(path.join(artifacts, 'input.json'), record.assignment);
    durable(path.join(artifacts, 'lander.json'), record.lander);
    const ended = new Date(record.ended_at);
    fs.utimesSync(path.join(artifacts, 'lander.json'), ended, ended);
  }
}
export function retainRuns(config, {dryRun = false, now = Date.now()} = {}) {
  const policy = retentionSettings(config), root = path.resolve(retentionRoot(config));
  const report = {root, terminal: 0, protected: 0, removed: [], errors: []};
  if (!policy || !directory(root) || fs.realpathSync(root) !== root) return report;
  const history = path.resolve(config.history_folder || root + '-history');
  if (history === root || history.startsWith(root + path.sep)) throw new Error('Retention history must be outside runs_folder');
  const lock = path.join(root, '.retention.lock');
  if (!dryRun) {
    try { fs.mkdirSync(lock, {mode: 0o700}); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let pid;
      try { pid = Number(fs.readFileSync(path.join(lock, 'pid'), 'utf8')); } catch {}
      if (!Number.isSafeInteger(pid) || alive(pid)) return {...report, busy: true};
      const reap = path.join(lock, 'reap');
      try { fs.mkdirSync(reap); } catch { return {...report, busy: true}; }
      const current = Number(fs.readFileSync(path.join(lock, 'pid'), 'utf8'));
      if (current !== pid || alive(current)) { fs.rmdirSync(reap); return {...report, busy: true}; }
      fs.rmSync(lock, {recursive: true});
      try { fs.mkdirSync(lock, {mode: 0o700}); } catch { return {...report, busy: true}; }
    }
    fs.writeFileSync(path.join(lock, 'pid'), String(process.pid), {mode: 0o600});
  }
  try {
    const entries = fs.readdirSync(root, {withFileTypes: true})
      .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith('.'));
    const referenced = new Set(entries.map(entry => readJson(path.join(root, entry.name, 'launch.json'))?.medullaRun).filter(Boolean));
    const terminal = [], scanLocks = retentionLocks();
    for (const entry of entries) {
      const folder = path.join(root, entry.name);
      if (referenced.has(folder)) continue;
      try {
        const record = terminalRecord(folder, config, scanLocks);
        if (record && Number.isFinite(Date.parse(record.ended_at)) && !unresolvedBatch(config, record) &&
            checkoutRemovable(record.lander, config)) terminal.push(record);
        else report.protected++;
      } catch (error) { report.errors.push({run: entry.name, error: error.message}); }
    }
    terminal.sort((a, b) => Date.parse(b.ended_at) - Date.parse(a.ended_at));
    report.terminal = terminal.length;
    const victims = terminal.filter((record, index) => index >= policy.maxRuns ||
      now - Date.parse(record.ended_at) >= (record.success ? policy.successHours : policy.failedHours) * 3600000)
      .reverse().slice(0, policy.maxRemovals);
    const checkLocks = retentionLocks();
    for (const record of victims) {
      try {
        const before = directory(record.folder);
        const launch = readJson(path.join(record.folder, 'launch.json'));
        const stopped = launch?.config?.laneRuntime === 'host' ? hostWriterGone(launch) :
          noRunWriters(record.folder) && (record.record_folder === record.folder || noRunWriters(record.record_folder));
        const current = before && stopped && terminalRecord(record.folder, config, checkLocks, {beforeArchive: true});
        if (!current || unresolvedBatch(config, current) || current.ended_at !== record.ended_at ||
            current.record_folder !== record.record_folder) { report.protected++; continue; }
        if (!dryRun) {
          archive(record, history);
          removeTerminalCheckout(record, config);
          removeResources(record);
          const after = directory(record.folder);
          if (!after || after.dev !== before.dev || after.ino !== before.ino) throw new Error('Run identity changed before removal');
          if (record.record_folder !== record.folder && !record.record_folder.startsWith(record.folder + path.sep))
            fs.rmSync(record.record_folder, {recursive: true});
          fs.rmSync(record.folder, {recursive: true});
        }
        report.removed.push(record.folder);
      } catch (error) { report.errors.push({run: record.run_id, error: error.message}); }
    }
    report.compactedEvidence = compactEvidence(config, terminal, history, policy, {dryRun, now});
    if (!dryRun) save(path.join(root, '.retention-last.json'), {...report, at: new Date().toISOString()});
  } finally { if (!dryRun) fs.rmSync(lock, {recursive: true}); }
  return report;
}
// A separate process keeps filesystem removal out of dispatcher rendering and selection.
const lastSweep = new Map();
export function scheduleRetention(config) {
  if (!retentionSettings(config)) return;
  const root = retentionRoot(config), now = Date.now();
  if (now - (lastSweep.get(root) || 0) < 60000) return;
  lastSweep.set(root, now);
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--stdin'],
    {detached: true, stdio: ['pipe', 'ignore', 'ignore'], env: process.env});
  child.on('error', error => console.error('Retention: ' + error.message));
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify(config));
  child.unref();
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const config = JSON.parse(fs.readFileSync(process.argv.includes('--stdin') ? 0 : process.argv[2], 'utf8'));
    const report = retainRuns(config, {dryRun: process.argv.includes('--dry-run')});
    if (report.errors.length) console.error('Retention: ' + JSON.stringify(report.errors));
    if (!process.argv.includes('--stdin')) console.log(JSON.stringify(report, null, 2));
  } catch (error) { console.error('Retention: ' + error.message); process.exitCode = 2; }
}
