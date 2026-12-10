// Read and validate the planner dispatcher config. Start and reload use the same checks.
import fs from 'node:fs';
import {retentionSettings} from '../lane-launcher/run-retention.mjs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {flowSettings} from './queue.mjs';
import {normalizeSlots} from './slots.mjs';
import {validateEngine} from '../lane-launcher/engine-version.mjs';

const expand = value => value.startsWith('~/') ? path.join(process.env.HOME, value.slice(2)) : value;
const real = folder => fs.existsSync(folder) ? fs.realpathSync(folder) : folder;

// launch.py exits with this status only when the config bytes differ from the handoff digest.
// Nothing started, so the dispatcher may select the same item again.
export const HANDOFF_CHANGED = 75;

// The pass receives the digest of these exact bytes and refuses a file that differs.
export function plannerConfig(configFile, {ac = null, automatic = false} = {}, bytes = fs.readFileSync(configFile)) {
  const config = normalizeSlots(JSON.parse(bytes.toString('utf8')));
  validateEngine(config.engine);
  retentionSettings(config);
  if (config.result_colors !== undefined && (!config.result_colors || typeof config.result_colors !== 'object' ||
      Array.isArray(config.result_colors) || Object.entries(config.result_colors).some(([key, value]) => !key.trim() ||
        !['ready', 'red', 'yellow', 'blue', 'gray', 'orange', 'finished'].includes(value)))) {
    throw new Error('result_colors must map stage or reason codes to supported display colors');
  }
  if (config.execution !== undefined && (!config.workflow || !['inline', 'detached'].includes(config.execution))) {
    throw new Error('execution must be inline or detached for a configured workflow');
  }
  if (typeof config.workspace !== 'string' || typeof config.runs_folder !== 'string') throw new Error('Config needs workspace and runs_folder');
  // Each planner names its configured Medulla workflow.
  if (flowSettings(config)) {
    const workflow = expand(config.workflow);
    if (!path.isAbsolute(workflow) || path.basename(workflow) !== 'workflow.yaml' ||
        !fs.statSync(workflow, {throwIfNoEntry: false})?.isFile()) throw new Error('workflow must be an absolute path to a workflow.yaml file');
  }
  const root = real(path.resolve(path.dirname(configFile), expand(config.runs_folder)));
  const interval = config.interval_seconds ?? 60;
  if (!Number.isInteger(interval) || interval < 1 || interval > 3600) throw new Error('interval_seconds must be 1 to 3600');
  const concurrency = config.concurrency ?? 1;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error('concurrency must be a positive integer');
  const tokenFile = config.token_file ? path.resolve(path.dirname(configFile), expand(config.token_file)) : null;
  if (!config.mcp_command) throw new Error('Config needs mcp_command for Joppa OAuth');
  return {config, root, interval, concurrency, tokenFile, digest: createHash('sha256').update(bytes).digest('hex')};
}

// The dispatch lock and run folders belong to these fields. A reload never changes them.
export const plannerIdentity = loaded => ({workspace: loaded.config.workspace, url: loaded.config.url ?? null,
  mcpCommand: loaded.config.mcp_command ?? null, root: real(loaded.root),
  detached: loaded.config.execution === 'detached'});

export function dashboardArgs(argv) {
  const positional = argv[0] && !argv[0].startsWith('--') ? argv.shift() : null;
  const option = name => {
    const index = argv.indexOf(name);
    if (index < 0) return null;
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${name} needs a value`);
    argv.splice(index, 2);
    return value;
  };
  const file = option('--config') || positional;
  const ac = option('--ac-id');
  const item = option('--item-id');
  const stopRun = option('--stop-run');
  const fixed = ac || item;
  const once = argv.includes('--once');
  const monitor = argv.includes('--monitor');
  const dryRun = argv.includes('--dry-run');
  if (!file || argv.some(value => !['--once', '--dry-run', '--monitor'].includes(value)) ||
      Number(Boolean(ac)) + Number(Boolean(item)) + Number(monitor) > 1) {
    throw new Error('Usage: sh lane-launcher/planner-joppa.sh CONFIG [--ac-id AC | --item-id ITEM | --monitor | --stop-run RUN_ID] [--once] [--dry-run]');
  }
  if (dryRun && !fixed) throw new Error('--dry-run needs --ac-id or --item-id');
  return {file, ac, item, stopRun, fixed, once, monitor, dryRun};
}
