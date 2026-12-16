#!/usr/bin/env node
import {scheduleRetention} from './run-retention.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {save, read, alive, command, runDirectories} from './runtime.mjs';
import {runScope} from './scope.mjs';
import {createDashboard} from './dashboard.mjs';
import {nextTask, executionId, claimTask} from './joppa.mjs';
import {runDispatchGate} from './dispatch-gate.mjs';
import {formatDependencyIssue} from './dependencies.mjs';
import {configFrom, dolberIdentity, preflight} from './launcher-config.mjs';
import {configReloader} from './config-reload.mjs';
import {reportSelectionIssues} from './selection-notify.mjs';
import {selectionProgress} from './selection-progress.mjs';
import {publicationReader} from './publication-guard.mjs';
import {api} from './joppa-common.mjs';
import {dispatchLane} from './lane-dispatch.mjs';
import {startHostMaintenance} from './host-maintenance.mjs';
import {refreshAvailability} from './availability.mjs';
import {monitorDashboard} from './monitor.mjs';
import {dolberPace} from './dolber-pace.mjs';
import {dashboardHeader, reasonCounts} from './dashboard-header.mjs';
export {configFrom} from './launcher-config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const useColor = process.env.NO_COLOR === undefined && process.env.FORCE_COLOR !== '0' &&
  (process.stdout.isTTY || (process.env.FORCE_COLOR !== undefined && process.env.FORCE_COLOR !== '0'));
const tones = {red: 31, blue: '1;34', yellow: '1;33', orange: '38;5;208', gray: 90, description: 33, ready: '1;38;2;70;230;90', available: '1;32', accent: '1;36', line: 36, finished: 37};
const paint = (tone, value) => useColor ? `\x1b[${tones[tone]}m${value}\x1b[0m` : String(value);
const divider = () => console.log(paint('line', '─'.repeat(Math.min(process.stdout.columns || 64, 64))));
export const usage = 'dolber-joppa.sh [config.json | --config <file>] [--once | --dry-run | --monitor]';
export function dockerLanes(output, config) {
  return output.split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(row =>
    row.workflow === 'lane' && runScope(row.runFolder) === config.id);
}

export function activeCount(config, containers) {
  let count = containers.length;
  for (const dir of runDirectories(config.stateDir)) {
    const stateFile = path.join(dir, 'launch.json');
    if (!fs.existsSync(stateFile)) continue;
    let run;
    try { run = read(stateFile); }
    catch (error) { if (error instanceof SyntaxError || error.code === 'ENOENT') continue; throw error; }
    const worker = run.worker;
    const containerRunning = containers.some(container => container.runFolder === run.runFolder);
    if (containerRunning) continue; // Already counted by Docker.
    if (alive(worker?.pid)) {
      try { if (command('ps', ['-p', String(worker.pid), '-o', 'command=']).includes(stateFile)) count++; }
      catch (error) { if (error.status !== 1) throw error; }
    }
  }
  return count;
}

function snapshots(config) {
  if (!config.launchLanes || config.laneRuntime === 'host') return [];
  // Read labels individually: Docker's comma-joined .Labels corrupts paths
  // containing commas. JSON quoting also preserves spaces and escapes.
  const format = '{"workflow":{{json (.Label "medulla.workflow")}},"runFolder":{{json (.Label "medulla.runs_under")}}}';
  return dockerLanes(command('docker', ['ps', '--format', format]), config);
}

export async function tick(config, display = null, {signal} = {}) {
  const print = display ? message => { display.message = message; } : console.log;
  const countsState = display || {};
  if (display) { display.message = 'Checking tickets'; display.error = null; }
  if (config.launchLanes === true) scheduleRetention(config);
  const containers = snapshots(config);
  const active = activeCount(config, containers);
  if (display) { display.containers = containers; display.idle = active < config.limit ? {CHECKING: config.limit - active} : {}; }
  // Owner, 3 Dec 2026: show the real count of Tasks the filter admits, also while the gate pauses Dispatch.
  await refreshAvailability(config, countsState, signal, {diagnostics: active < config.limit});
  if (display) display.counts = {...(display.counts || {}), open: Number(display.available) || 0, ready: display.available};
  let exclusions;
  try {
    exclusions = await runDispatchGate(config, {signal, announce: print});
    signal?.throwIfAborted();
  } catch (error) {
    countsState.idle = error.threshold ? {[error.reasonCode]: `${error.threshold.current}>${error.threshold.limit}`} :
      {DISPATCH_GATE: Math.max(0, config.limit - active)};
    print('Dispatch paused: ' + error.message);
    return;
  }
  if (!display) divider();
  print(dashboardHeader({step: 'DOLBER', running: active, limit: config.limit, pace: dolberPace(config),
    availability: countsState.nativeAvailability, idle: countsState.idle, paint, labels: config.idle_reason_labels}).join('\n'));
  if (active >= config.limit) { if (display) display.message = ''; return; }
  const preparationIssues = [];
  const selected = await nextTask(config, {freeSlots: config.limit - active, exclusions, accept: async (candidate, {worker, read}) => {
    if (!config.launchLanes) return true;
    const prepared = {config, workspace: config.workspace, task: candidate.id, tasks: candidate.tasks,
      executionId: executionId(candidate.id), joppaWorker: worker};
    try {
      const readiness = await claimTask(prepared, () => {
        throw new Error('Dispatch preflight must not persist a claim');
      }, randomUUID(), {preflight: true});
      // The ordinary worker returns this consumer before claim or Medulla startup.
      if (!readiness.replan) await publicationReader(config, read)(prepared);
      return true;
    } catch (error) {
      if (!error.rejected || error.name === 'JoppaTransportError' || error.code === 'JOPPA_UNAVAILABLE') throw error;
      preparationIssues.push({task: candidate.id, revision: candidate.revision,
        code: error.code || 'TASK_NOT_READY', message: error.message});
      print(`SKIPPED ${candidate.id}: ${error.message}`);
      return false;
    }
  }});
  const selectionIssues = [...(selected.selectionIssues || []), ...preparationIssues];
  const candidate = selected.candidate;
  const dependencyIssues = selected.dependencyIssues || [];
  countsState.idle = {...countsState.idle, ...reasonCounts(selectionIssues, 'code'), ...reasonCounts(dependencyIssues, 'code')};
  if (!candidate && !Object.keys(countsState.idle).length) countsState.idle.NO_WORK = config.limit - active;
  const dependencySummary = dependencyIssues.length ? ` · ${dependencyIssues.length} DEPENDENCY_STALE_PIN` : '';
  if (candidate &&
      (candidate.tasks?.length !== 1 || candidate.tasks[0].address !== candidate.id)) {
    throw new Error('A new Joppa lane must contain exactly its selected Task');
  }
  if (display) display.counts = {open: Number(display.available) || selected.available, ready: display.available ?? String(selected.available),
    blocked: candidate === null && selected.available > 0, dependencyIssues, selectionIssues};
  else {
    print(`Joppa Tasks [workspace=${config.workspace}, repositories=${config.repositories.map(repo => repo.id).join(',')}]: ${selected.available} available${dependencySummary}`);
    for (const issue of dependencyIssues.slice(0, 5)) print(formatDependencyIssue(issue));
    print('checking params:');
    print(`  repositories: ${config.repositories.map(repo => repo.id).join(', ')}` +
      (config.joppa.filter ? `\n  filter: ${JSON.stringify(config.joppa.filter)}` : ''));
  }
  const report = async () => {
    try { await reportSelectionIssues(config, selectionIssues, {terminal: Boolean(display)}); }
    catch (error) { if (display) display.error = error.message; else console.error(error.message); }
  };
  if (!candidate) { if (display) display.message = 'No ready tickets'; await report(); return; }
  if (typeof candidate.id !== 'string' || !candidate.id) throw new Error('Joppa returned a Task without an id');
  try {
    const progress = await selectionProgress(config, selected);
    if (display) display.progress = progress.line;
    else print(progress.line);
    if (progress.error) { if (display) display.error = progress.error; else console.error(progress.error); }
  } catch (error) { if (display) display.error = error.message; else console.error(error.message); }
  print(`Starting new one with ticket: ${paint('accent', candidate.id)}${config.launchLanes ? '' : ' (preview: запуск отключён)'}`);
  if (!display && candidate.title) print(`  ${paint('description', candidate.title.replace(/[\r\n\x1b]/g, ' '))}`);
  if (!config.launchLanes) { await report(); return; }
  for (const candidate of selected.candidates ?? [selected.candidate]) {
    const dir = path.join(config.stateDir, 'runs', randomUUID());
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    const runFolder = path.join(fs.realpathSync(dir), 'lane');
    fs.mkdirSync(runFolder);
    const run = {ticket: candidate.id, workspace: config.workspace, config,
      runFolder, args: null, createdAt: new Date().toISOString(),
      task: candidate.id, taskRevision: candidate.revision, tasks: candidate.tasks,
      repositoryId: candidate.repository,
      executionId: executionId(candidate.id),
      deliveryBranch: `ticket-${executionId(candidate.id)}-${path.basename(dir)}`,
      joppaWorker: selected.worker};
    const stateFile = path.join(dir, 'launch.json');
    save(stateFile, run);
    // Reserve capacity before dispatch; the worker claims before startup.
    await dispatchLane(config, run, stateFile);
    print(display ? '' : `started ${candidate.id} in ${run.pane || 'headless mode'}; logs: ${dir}`);
  }
  await report();
}

export async function main(argv) {
  let file = path.join(here, 'dolber-joppa.json'), mode = 'loop', selectedConfig = false;
  for (let i = 0; i < argv.length; i++) {
    // Joppa is the only ticket source; the flag remains for existing launch scripts.
    if (argv[i] === '--source' && argv[i + 1] === 'joppa') i++;
    else if (argv[i] === '--config' && argv[i + 1] && !argv[i + 1].startsWith('-') && !selectedConfig) {
      file = path.resolve(argv[++i]); selectedConfig = true;
    }
    else if (!argv[i].startsWith('-') && !selectedConfig) {
      file = path.resolve(argv[i]); selectedConfig = true;
    }
    else if (['--once', '--dry-run', '--monitor'].includes(argv[i]) && mode === 'loop') mode = argv[i].slice(2);
    else if (['--help', '-h'].includes(argv[i])) { console.log(usage); return; }
    else throw new Error(`usage: ${usage}`);
  }
  if (!fs.existsSync(file)) throw new Error(`Configuration not found: ${file}. Copy ${path.join(here, 'dolber-joppa.example.json')} to this path and fill in workspace.`);
  const bytes = fs.readFileSync(file);
  let config = configFrom(file, process.env, {dryRun: mode === 'dry-run', bytes});
  if (mode === 'monitor') {
    if (!process.stdout.isTTY) throw new Error('--monitor needs a terminal');
    await monitorDashboard(config, paint);
    return;
  }
  preflight(config);
  const admissionAbort = new AbortController();
  if (mode === 'dry-run') {
    const abort = () => admissionAbort.abort(new Error('Dispatcher interrupted'));
    process.once('SIGINT', abort); process.once('SIGTERM', abort);
    try { await tick(config, null, {signal: admissionAbort.signal}); }
    finally { process.off('SIGINT', abort); process.off('SIGTERM', abort); }
    return;
  }
  fs.mkdirSync(config.stateDir, {recursive: true, mode: 0o700});
  // Running lanes keep the config saved in their launch.json; only new selections use a reload.
  const reload = configReloader(file, raw => { const next = configFrom(file, process.env, {bytes: raw}); preflight(next); return next; },
    dolberIdentity, config, bytes);
  let stopped = false, wake, maintenance;
  const stop = () => { stopped = true; admissionAbort.abort(new Error('Dispatcher interrupted')); maintenance?.stop(); wake?.(); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  let dashboard, ticker, unlock;
  try {
    const {lock} = await import('../planning-joppa/run-files.mjs');
    unlock = await lock(path.join(config.stateDir, 'dispatcher.lock'), 'mutex');
    dashboard = process.stdout.isTTY && mode === 'loop' ? createDashboard(config, paint) : null;
    if (mode === 'loop') maintenance = startHostMaintenance(config,
      message => { if (dashboard) dashboard.state.fail(message); else console.error(message); });
    let deadline = null;
    const draw = () => {
      try { dashboard.draw(deadline == null ? null : Math.max(0, Math.ceil((deadline - performance.now()) / 1000))); }
      catch (error) { dashboard.state.fail(error.message); }
    };
    if (dashboard) { draw(); ticker = setInterval(draw, 5000); }
    do {
      deadline = null;
      try {
        const loaded = reload();
        if (loaded.error) throw new Error(loaded.error);
        config = loaded.config;
        if (loaded.reloaded) maintenance?.use(config);
        dashboard?.use(config);
        if (loaded.reloaded && !dashboard) console.log('config reloaded');
        await tick(config, dashboard?.state, {signal: admissionAbort.signal});
        if (loaded.reloaded && dashboard) dashboard.state.message = `config reloaded · ${dashboard.state.message}`;
      }
      catch (error) {
        if (mode !== 'loop') throw error;
        if (dashboard) dashboard.state.fail(error.message);
        else console.error(paint('red', error.message));
      }
      if (dashboard) { dashboard.refresh(); draw(); }
      if (mode !== 'loop' || stopped) break;
      if (!process.stdout.isTTY) console.log(`pause ${config.intervalSeconds}s · Ctrl+C to stop\n`);
      await new Promise(resolve => {
        deadline = performance.now() + config.intervalSeconds * 1000;
        const timer = setTimeout(() => wake(), config.intervalSeconds * 1000);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
        if (dashboard) draw();
        if (stopped) wake();
      });
    } while (!stopped);
  } finally {
    clearInterval(ticker);
    await maintenance?.stop();
    try { dashboard?.close(); }
    finally {
      process.off('SIGINT', stop); process.off('SIGTERM', stop);
      unlock?.();
    }
    if (stopped && !dashboard) console.log('stopped');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => { console.error(paint('red', error.message)); process.exitCode = 1; });
}
