// Ask the broker to create the connector. Keep listener details inside the broker.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

export function connect(args, {target = 'container'} = {}) {
  if (!['container', 'host'].includes(target)) throw new Error('Unsupported connector target');
  const joppa = args[0] === '--joppa';
  let output, command, options = [];
  if (joppa) {
    if (args.length !== 2) throw new Error('Use cbm:connect --joppa OUTPUT');
    output = args[1];
    command = JSON.parse(process.env.LANE_JOPPA_MCP_COMMAND_JSON);
    // Keep the host server in the caller's root across package updates.
    options = ['--root', fs.realpathSync(process.cwd())];
  } else {
    if (args.length !== 4) throw new Error('Use cbm:connect COMMAND SOURCE_ROOT CACHE_DIR OUTPUT');
    const [executable, source, cache, out] = args;
    output = out;
    command = [executable];
    const root = fs.realpathSync(source), directory = fs.realpathSync(cache);
    options = ['--env', 'CBM_ALLOWED_ROOT=' + root, '--env', 'CBM_CACHE_DIR=' + directory, '--root', root];
  }
  if (!Array.isArray(command) || !command.length || command.some(arg => typeof arg !== 'string' || !arg))
    throw new Error('MCP command needs executable arguments');
  const filename = path.resolve(output);
  const result = spawnSync('broker', ['box', 'connect', joppa ? 'joppa' : 'codebase-memory', '--out', filename,
    '--lang', 'js', '--target', target, ...options, '--', ...command], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit']});
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Broker connect failed: ' + (result.signal || result.status));
  // Broker can add a unique suffix to the requested filename.
  const connector = result.stdout.trimEnd().split('\n').at(-1).trim();
  if (!path.isAbsolute(connector) || !fs.statSync(connector, {throwIfNoEntry: false})?.isFile())
    throw new Error('Broker returned no MCP connector');
  console.log(connector);
  console.error('run.sh: shared ' + (joppa ? 'Joppa reader' : 'CBM bridge') + ' ready (broker)');
  return connector;
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2), host = args[0] === '--host';
    if (host) args.shift();
    connect(args, {target: host ? 'host' : 'container'});
  }
  catch (error) { console.error('MCP bridge: failed: ' + error.message); process.exitCode = 2; }
}
