// Dispatch the same worker through Herdr or as a detached host process.
import fs from 'node:fs';
import path from 'node:path';
import {startDetached} from './detached-process.mjs';
import {save, quote, herdr} from './runtime.mjs';
import {engineVersion, engineFile} from './engine-version.mjs';
import {snapshotWorkflow} from './workflow-config.mjs';

export function pinLaneRun(config, run, stateFile) {
  try {
    run.engine = engineVersion(config.engine);
    run.workflow = snapshotWorkflow(engineFile(config.workflow, run.engine), path.dirname(stateFile), run.engine.root);
    run.config = {...run.config, workflow: run.workflow.file};
    save(stateFile, run);
  } catch (error) {
    save(stateFile, {...run, result: {status: 'failed', error: error.message, finishedAt: new Date().toISOString()}});
    throw new Error('Run version could not be pinned; no ticket was claimed: ' + error.message);
  }
  return run;
}

export async function dispatchLane(config, run, stateFile) {
  pinLaneRun(config, run, stateFile);
  const runtime = run.engine.root, worker = path.join(runtime, 'lane-launcher/worker.mjs');
  if (config.lanes === 'headless') {
    const log = fs.openSync(path.join(path.dirname(stateFile), 'output.log'), 'a', 0o600);
    try {
      await startDetached(process.execPath, [worker, stateFile],
        {cwd: runtime, stdio: ['ignore', 'ignore', log]});
    } catch (error) {
      save(stateFile, {...run, result: {status: 'failed', error: error.message, finishedAt: new Date().toISOString()}});
      throw new Error(`Worker could not start: ${error.message}; no ticket was claimed`);
    } finally { fs.closeSync(log); }
    // The worker now owns launch.json. The dispatcher must not overwrite its claim state.
    return;
  }
  let result;
  try {
    result = herdr(config, ['tab', 'create', '--workspace', config.herdrWorkspace,
      '--cwd', runtime, '--label', `lane:${run.ticket}`, '--no-focus']);
  } catch (error) {
    // No worker was dispatched, even if the tab response was lost.
    save(stateFile, {...run, result: {status: 'failed', error: error.message, finishedAt: new Date().toISOString()}});
    throw new Error(`Herdr could not open a tab: ${error.message}; no ticket was claimed`);
  }
  run.pane = result?.root_pane?.pane_id;
  if (!run.pane) {
    save(stateFile, {...run, result: {status: 'failed', finishedAt: new Date().toISOString()}});
    throw new Error('Herdr returned no pane; no ticket was claimed');
  }
  save(stateFile, run);
  herdr(config, ['pane', 'run', run.pane,
    `${quote(process.execPath)} ${quote(worker)} ${quote(stateFile)}`]);
}
