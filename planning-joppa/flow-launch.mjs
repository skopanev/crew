import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {digest, require, run, write} from './common.mjs';
import {configuration} from './flow-config.mjs';
import {admittedRows} from './flow-admission.mjs';
import {execute, release} from './flow-runtime.mjs';

export {configuration};
export async function launch(filename, raw, item, dryRun = false) {
  const parsed = JSON.parse(raw.toString()), profiled = 'inputs' in parsed || 'slots' in parsed;
  const config = configuration(filename, raw, Number(process.env.PLANNING_JOPPA_INPUT ?? 0));
  require(typeof item === 'string' && item.includes(':'), 'configured workflows need a full object address');
  const executable = process.env.MEDULLA_BIN || 'medulla', stages = fileURLToPath(new URL('./flow-stages.mjs', import.meta.url));
  const vars = {...config.vars, PLANNING_JOPPA_CONFIG: filename, PLANNING_JOPPA_CONFIG_DIGEST: digest(config),
    PLANNING_JOPPA_ITEM: item, CREW_FLOW_WORKFLOW_DIR: path.dirname(config.workflow),
    CREW_ENGINE_ROOT: fileURLToPath(new URL('../', import.meta.url)),
    CREW_FLOW_STAGES: stages, CREW_FLOW_STAGES_NODE: stages, FLOW_PUBLICATION: config.publication};
  const claim = process.env.PLANNING_JOPPA_CLAIM;
  if (claim) vars.PLANNING_JOPPA_CLAIM = claim;
  if ('urgent_tag' in config) vars.URGENT_TAG = config.urgent_tag;
  const command = [executable, '-w', config.workflow, '--runs-folder', config.runs_folder, '--print-run-dir'];
  if (dryRun) {
    console.log('ITEM: ' + item); console.log('Workflow: ' + config.workflow);
    console.log('Publication: ' + JSON.stringify(config.publication)); console.log('Dry run: no MCP calls, claims, agents, or writes');
    return 0;
  }
  if (!claim && !(await admittedRows(config, [{address: item}], {full: true})).length) {
    console.log('SKIPPED: configured admission refused ' + item); return 0;
  }
  let memory, agy, started = false;
  try {
    memory = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-planner-memory-'));
    agy = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-planner-agy-'));
    run(['which', executable]);
    if (config.workflow_timeout_seconds != null) {
      const source = fs.readFileSync(config.workflow, 'utf8');
      require(/^  CONFIGURED_TIMEOUT_PROTOCOL: ['"]?1['"]?[ \t]*$/m.test(source),
        "Workflow must declare CONFIGURED_TIMEOUT_PROTOCOL: '1' before configuring its timeout");
      let count = 0;
      const rendered = source.replace(/^(timeout:[ \t]*(?:&[\w-]+[ \t]+)?)[0-9]+([ \t]*(?:#.*)?)$/gm, (_, prefix, tail) => {
        count++; return prefix + config.workflow_timeout_seconds + tail;
      });
      require(count === 1, 'Configured workflow timeout needs one top-level integer timeout');
      if (rendered !== source) {
        const definition = path.join(memory, path.basename(path.dirname(config.workflow)));
        fs.cpSync(path.dirname(config.workflow), definition, {recursive: true, dereference: true});
        command[2] = path.join(definition, 'workflow.yaml'); fs.writeFileSync(command[2], rendered);
      }
    }
    command.push('--var', 'AGY_PROFILE_HOME=' + agy);
    const snapshot = path.join(fs.realpathSync(memory), 'config.json');
    fs.writeFileSync(snapshot, profiled ? JSON.stringify(config) : raw, {mode: 0o600});
    vars.PLANNING_JOPPA_CONFIG_SNAPSHOT = snapshot; vars.PLANNING_JOPPA_CONFIG = snapshot;
    for (const [name, value] of Object.entries(vars)) command.push('--var', name + '=' + (typeof value === 'string' ? value : JSON.stringify(value)));
    const working = process.env.CREW_ENGINE_ROOT || path.join(memory, 'work');
    fs.mkdirSync(working, {recursive: true}); fs.mkdirSync(config.runs_folder, {recursive: true});
    const env = {...process.env, CREW_CONFIG_SNAPSHOT: filename, LANE_MEMORY_CONFIG: ''};
    if (config.context) { env.LANE_MEMORY_CONFIG = path.join(memory, 'context.json'); write(env.LANE_MEMORY_CONFIG, config.context); }
    started = true;
    const code = await execute(command, env, working, config, snapshot);
    return code === 75 ? 1 : code;
  } finally {
    if (claim && !started) await release(config, path.dirname(path.dirname(claim)), 'Selected worker stopped before Medulla startup', true);
    if (memory) fs.rmSync(memory, {recursive: true, force: true});
    if (agy) fs.rmSync(agy, {recursive: true, force: true});
  }
}
