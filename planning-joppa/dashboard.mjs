import {scheduleRetention} from '../lane-launcher/run-retention.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createScreen, renderRunTable} from '../lane-launcher/dashboard.mjs';
import {lock as dispatcherLock} from './run-files.mjs';
import {plannerSnapshot, titleCell} from './run-rows.mjs';
import {HANDOFF_CHANGED, plannerConfig, plannerIdentity, dashboardArgs} from './planner-config.mjs';
import {configReloader} from '../lane-launcher/config-reload.mjs';
import {PlannerRuns} from './planner-runs.mjs';
import {DetachedPlannerRuns, dispatcherId, stopDetachedRun} from './detached-runs.mjs';
import {hasSlots} from './slots.mjs';
import {availableCounts} from './availability.mjs';
import {admissionForItem} from './configured-admission.mjs';
import {pinnedPlanningSelection} from '../lane-launcher/dispatcher-version.mjs';
import {configuredSelection} from './configured-selection.mjs';
import {returnConflicts} from '../lander/return-conflicts.mjs';
import {avgPace} from '../lane-launcher/avg-pace.mjs';
import {dashboardHeader, reasonCounts} from '../lane-launcher/dashboard-header.mjs';
import {queueDiagnostics} from '../lane-launcher/queue-diagnostics.mjs';
import {api} from '../lane-launcher/joppa.mjs';
import {closeJoppaClients} from '../lane-launcher/joppa-api.mjs';
export {plannerRows, titleCell} from './run-rows.mjs';
export {nextConfiguredItem} from './queue.mjs';
const here = path.dirname(fileURLToPath(import.meta.url));
const tones = {blue: '1;34', yellow: '1;33', orange: '38;5;208', gray: '90', red: '1;31', ready: '1;38;2;70;230;90', finished: '37'};
const paint = (tone, value) => process.stdout.isTTY && !process.env.NO_COLOR ?
  `\x1b[${tones[tone]}m${value}\x1b[0m` : String(value);
export async function main(argv) {
  const {file, ac, item, stopRun, fixed, once, monitor, dryRun} = dashboardArgs(argv);
  const configFile = path.resolve(file), automatic = !fixed && !monitor;
  const bytes = fs.readFileSync(configFile);
  let {config, root, interval, concurrency, tokenFile, digest} = plannerConfig(configFile, {ac, automatic}, bytes);
  const detached = config.execution === 'detached';
  const owner = dispatcherId(plannerIdentity({config, root}));
  if (fixed && hasSlots(config) && !dryRun) throw new Error('Configured slots require automatic selection');
  if (stopRun) {
    if (!detached || fixed || monitor || dryRun) throw new Error('--stop-run requires a detached configured flow');
    console.log(`Stopping ${stopDetachedRun(root, owner, stopRun)}`);
    return;
  }
  const handoff = () => ({...process.env, PLANNING_JOPPA_HANDOFF_DIGEST: digest});
  const args = [path.join(here, 'run.sh'), '--config', configFile, ...(ac ? ['--ac-id', ac] : []),
    ...(item ? ['--item-id', item] : []), ...(dryRun ? ['--dry-run'] : [])];
  if (dryRun) {
    const child = spawn('sh', args, {stdio: 'inherit', env: handoff()});
    process.exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
    return;
  }
  const state = {message: fixed ? `Planning ${fixed}` : monitor ? 'Monitoring existing runs' : 'Checking configured items', error: null};
  let screen, stopped = false, changed = false, wake, termination, selection, resolveStop;
  const dashboardStopped = new Promise(resolve => { resolveStop = resolve; });
  const attempted = new Set(), cooldowns = new Map();
  const Runs = detached ? DetachedPlannerRuns : PlannerRuns;
  const finished = run => {
    // A refused handoff started nothing. Only this unstarted selection may be tried again.
    if (run.code === HANDOFF_CHANGED && run.attemptKey && !run.current) attempted.delete(run.attemptKey);
    if (run.code !== 0) state.error = run.error || `Planning exited ${run.code}`;
    cooldowns.set(run.address, Date.now() + interval * 1000);
    changed = true;
    draw();
    wake?.();
  };
  const pool = detached ? new Runs(root, owner, finished, config) : new Runs(root, finished);
  const render = (_left, closed = false) => {
    const width = Math.max(30, process.stdout.columns || 80);
    const {rows, size} = plannerSnapshot(root, pool, {...config, dispatcherId: owner});
    const name = typeof config.display_name === 'string' && config.display_name.trim();
    const header = dashboardHeader({step: name || (config.workflow ? path.basename(path.dirname(config.workflow)).toUpperCase() : 'PLANNING JOPPA'),
      running: Math.max(size, rows.filter(row => row.active).length), limit: concurrency, pace: avgPace(rows),
      availability: state.nativeAvailability || {text: state.available}, idle: state.idle, paint, width, labels: config.idle_reason_labels});
    const table = renderRunTable(rows.map(row => ({...row, status: row.displayStatus, title: titleCell(row, 60),
      ticket: row.batchLabel || (row.slot ? `[${row.slot}] ${row.ac}` : row.ac)})),
      paint, header.length + 4 + Number(Boolean(state.message)) + Number(Boolean(state.error)),
      {identityLabel: config.workflow ? 'ITEM' : 'REQ / AC', titleLabel: 'TEXT', statusWidth: Infinity});
    return [...header,
      '─'.repeat(width), ...table,
      ...(state.message ? [String(state.message).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, width)] : []),
      ...(state.error ? [String(state.error).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, width)] : []),
      '', closed ? (stopped ? 'Stopped' : 'Completed') : 'Ctrl+C to stop'].join('\n');
  };
  const draw = () => {
    try { if (screen) screen.draw(); else process.stdout.write(render() + '\n'); }
    catch (error) { state.error = `Display error: ${error.message}`; }
  };
  const stop = signal => {
    stopped = true;
    selection?.abort();
    process.exitCode = signal === 'SIGTERM' ? 143 : 130;
    resolveStop(process.exitCode);
    termination ??= pool.stop(signal);
    wake?.();
  };
  const interrupt = () => stop('SIGINT');
  const terminate = () => stop('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  if (detached) process.on('SIGHUP', terminate);
  let ticker, lock, reload, select;
  const pause = () => new Promise(resolve => {
    if (changed) { changed = false; resolve(); return; }
    draw();
    const finish = () => { wake = null; changed = false; resolve(); };
    const timer = setTimeout(finish, interval * 1000);
    wake = () => { clearTimeout(timer); finish(); };
    if (stopped) wake();
  });
  try {
    if (automatic) {
      lock = await dispatcherLock(root);
      select = once ? configuredSelection : pinnedPlanningSelection(configFile, config, root, configuredSelection);
      const parse = raw => plannerConfig(configFile, {automatic}, raw);
      reload = configReloader(configFile, parse, plannerIdentity, {config, root, interval, concurrency, tokenFile, digest}, bytes);
    }
    if (process.stdout.isTTY) screen = createScreen(state, paint, render);
    draw();
    ticker = setInterval(() => { if (screen) draw(); }, 5000);
    const tick = async () => {
      let selected, selectedRevision, mergeSelection, attemptKey = null, inputIndex, slot, scope = '--item-id', candidates = [];
      if (automatic) {
        state.error = null;
        const loaded = reload();
        ({config, interval, concurrency, tokenFile, digest} = loaded.config);
        if (!loaded.error) scheduleRetention({...config, runs_folder: root});
        const notice = loaded.reloaded ? 'config reloaded · ' : '';
        if (loaded.error) {
          state.error = loaded.error;
          draw();
          if (once) process.exitCode = 2;
          return;
        }
        if (config.workflow && loaded.reloaded) { state.available = undefined; state.queueCounts = undefined; }
        try {
          const {rows, size} = plannerSnapshot(root, pool, {...config, dispatcherId: owner});
          let availability;
          if (config.workflow) {
            selection = new AbortController();
            state.idle = size < concurrency ? {CHECKING: concurrency - size} : {};
            const read = args => api({joppa: {url: config.url, mcpCommand: config.mcp_command}}, {tokenFile},
              'joppa_objects', {...args, workspace: config.workspace}, {signal: selection.signal});
            const [counts, diagnostics] = await Promise.all([
              availableCounts(config, tokenFile, selection.signal, true, read),
              size < concurrency ? queueDiagnostics((config.inputs || [{}]).map(profile =>
                ({...config, ...profile, inputs: undefined})), read) : null]);
            availability = counts;
            state.available = availability.text;
            state.nativeAvailability = availability;
            state.idle = diagnostics?.reasons || {};
            if (availability.summaryError) state.idle.SUMMARY_READ_ERROR = 1;
            if (availability.repositorySlots) state.queueCounts = availability;
            selection = null;
            if (loaded.reloaded) { state.skipped = undefined; state.skippedReasons = undefined; }
          }
          if (pool.size >= concurrency && !(config.workflow && (config.batch?.by || hasSlots(config)))) {
            state.error = loaded.error || null;
            draw(); return;
          }
          if (loaded.error) state.error = loaded.error;
          else if (config.workflow) {
            selection = new AbortController();
            const {next, candidates: window, queue, occupied, stats, queueComplete} = await select({
              config, root, tokenFile, signal: selection.signal, rows, pool, detached, concurrency, attempted, cooldowns});
            await returnConflicts(config, stats, {root, tokenFile, configFile, digest, lock, rows, pool, signal: selection.signal});
            state.occupied = occupied;
            state.queueComplete = queueComplete;
            state.skipped = stats.rejections.length;
            state.skippedReasons = reasonCounts(stats.rejections);
            state.idle = {...state.idle, ...state.skippedReasons, ...stats.waiting};
            if (!next && !Object.keys(state.idle).length)
              state.idle[availability.values.every(entry => entry.value === 0) ? 'NO_WORK' : 'SELECTION_WAIT'] = concurrency - pool.size;
            for(const item of stats.rejections)if(!process.stdout.isTTY)
              console.error(`${item.at} ${item.address} ${item.reason}${item.child?' '+item.child:''}`);
            state.queue = config.batch?.by || hasSlots(config) ? queue : undefined;
            selection = null;
            if (next) {
              candidates = window.slice(1);
              ({address: selected, attemptKey, mergeSelection} = next);
              ({revision: selectedRevision, input: inputIndex, slot} = next);
              scope = '--item-id';
              state.message = notice.trim();
            } else state.message = `${notice}next check in ${interval}s`;
          }
        } catch (error) { state.error = `Selection failed: ${error.message}`; }
        if (state.error && once && !stopped) process.exitCode = 2;
        draw();
      }
      if (stopped) return;
      if (ac || item || selected) {
        if (fixed && config.workflow && !await admissionForItem(config, tokenFile, ac || item)) {
          state.skipped = 1;
          state.message = 'SKIPPED: configured admission refused ' + (ac || item);
          draw();
          return;
        }
        if (stopped || automatic && pool.size >= concurrency) return;
        const onPinned = key => { if (automatic) attempted.add(key); };
        const runArgs = fixed ? args : [...args, scope, selected];
        const env = {...handoff(), ...(inputIndex === undefined ? {} : {PLANNING_JOPPA_INPUT: String(inputIndex)})};
        const run = await pool.start(ac || item || selected, runArgs, env, attemptKey || JSON.stringify([ac || item || selected, 0]), Boolean(config.workflow), {slot, owner, config, onPinned, revision: selectedRevision, mergeSelection});
        if (once || fixed) {
          const code = await (detached ? Promise.race([run.completion, dashboardStopped]) : run.completion);
          await termination;
          if (!stopped) process.exitCode = code;
        }
        draw();
        if (automatic && !once && !stopped) {
          for (const candidate of candidates) {
            if (pool.size >= concurrency || stopped) break;
            await pool.start(candidate.address, [...args, '--item-id', candidate.address],
              {...handoff(), ...(candidate.input === undefined ? {} : {PLANNING_JOPPA_INPUT: String(candidate.input)})},
              candidate.attemptKey, true, {slot: candidate.slot, owner, config, onPinned, revision: candidate.revision, mergeSelection: candidate.mergeSelection});
            draw();
          }
          return true;
        }
      }
    };
    do {
      try { if (await tick()) continue; }
      catch (error) {
        if (!automatic || once) throw error;
        if (stopped) break;
        state.error = `Planner tick failed: ${error.message}`;
        changed = false;
      }
      if (once || stopped || fixed || monitor) break;
      await pause();
    } while (!stopped);
    if (!once && !stopped && (fixed || monitor)) await new Promise(resolve => { wake = resolve; });
  } finally {
    try {
      if (pool.size && !termination) termination = pool.stop('SIGTERM');
      await termination;
    } finally {
      clearInterval(ticker);
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
      if (detached) process.off('SIGHUP', terminate);
      lock?.();
      screen?.close();
      closeJoppaClients();
    }
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(`planning-joppa: ${error.message}`); process.exitCode = 2; });
}
