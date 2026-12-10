// Fresh entrypoints let an already running dispatcher select the next worker's engine.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {engineVersion} from './engine-version.mjs';
import {pinLaneRun} from './lane-dispatch.mjs';
import {pinPlannerConfig} from '../planning-joppa/planner-runs.mjs';
import {read, save} from './runtime.mjs';

const [mode, legacy, ...args] = process.argv.slice(2);
let stateFile;
try {
  if (!['planner', 'lane'].includes(mode)) throw new Error('Use planner or lane');
  if (typeof process.execve !== 'function') throw new Error('Engine switching requires Node.js with process.execve');
  const file = path.resolve(mode === 'lane' ? args[0] : args[args.indexOf('--config') + 1]);
  const raw = fs.readFileSync(file), run = JSON.parse(raw);
  if (mode === 'lane') stateFile = file;
  const config = mode === 'lane' ? run.config : run;
  if (mode === 'planner' && process.env.PLANNING_JOPPA_HANDOFF_DIGEST &&
      createHash('sha256').update(raw).digest('hex') !== process.env.PLANNING_JOPPA_HANDOFF_DIGEST) {
    process.exitCode = 75;
    throw new Error('Planner config changed after selection');
  }
  const engine = engineVersion(config.engine);
  const original = execFileSync('git', ['-C', legacy, 'rev-parse', 'HEAD'], {encoding: 'utf8', timeout: 30000}).trim();
  let command, env = {...process.env};
  if (engine.commit === original) {
    command = mode === 'lane' ? [process.execPath, path.join(legacy, 'lane-launcher/.worker-original.mjs'), ...args] :
      ['/bin/sh', path.join(legacy, 'planning-joppa/.run-original.sh'), ...args];
  } else if (mode === 'planner') {
    const folder = path.join(path.dirname(file), '.runtime', randomUUID());
    fs.mkdirSync(folder, {recursive: true, mode: 0o700});
    const pinned = pinPlannerConfig(raw, folder, ['', ...args], env);
    command = ['/bin/sh', ...pinned.args];
    env = pinned.env;
    process.chdir(pinned.engine.root);
  } else {
    if (run.worker || run.claimRequest || run.result) throw new Error('Lane already started');
    pinLaneRun(config, run, file);
    command = [process.execPath, path.join(run.engine.root, 'lane-launcher/worker.mjs'), ...args];
    process.chdir(run.engine.root);
  }
  process.execve(command[0], command, env);
} catch (error) {
  if (stateFile) {
    const run = read(stateFile);
    if (!run.worker && !run.claimRequest && !run.claim && !run.result && !fs.existsSync(path.join(path.dirname(stateFile), 'worker.lock'))) {
      save(stateFile, {...run, result: {status: 'failed', error: error.message, finishedAt: new Date().toISOString()}});
    }
  }
  console.error('planning-joppa: engine entry: ' + error.message);
  process.exitCode ||= 2;
}
