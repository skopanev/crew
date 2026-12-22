import fs from 'node:fs';
import os from 'node:os';
import {checkBroker} from './host-broker.mjs';
import path from 'node:path';
import {secretFileMapping} from './native-secret-files.mjs';
import {failedScratchCleanupNames} from './terminal-scratch.mjs';

const need = (ok, message) => { if (!ok) throw new Error('HOST_RUNTIME: ' + message); };
export function laneRuntime(config) {
  const mode = config.laneRuntime ?? 'docker';
  need(['docker', 'host'].includes(mode), 'laneRuntime must be docker or host');
  return mode;
}
export function hostSettings(config) {
  need(laneRuntime(config) === 'host', 'the preparation check requires laneRuntime: host');
  const host = config.host;
  need(host && typeof host === 'object' && !Array.isArray(host), 'host settings are required');
  need(Object.keys(host).every(key => ['medulla', 'nofile', 'checkRoot', 'timeoutSeconds', 'agents', 'agentPrefix', 'path',
    'verifyCommand', 'snapshotModule', 'brokers', 'cbmConnector', 'trustedSecretFiles', 'agentPrefixes', 'scratchCleanup', 'failedScratchCleanup'].includes(key)),
    'host has an unsupported setting');
  need(typeof host.medulla === 'string' && path.isAbsolute(host.medulla) && !/[\0\r\n]/.test(host.medulla),
    'host.medulla must name the installed executable by its absolute path');
  need(Number.isSafeInteger(host.nofile) && host.nofile > 0, 'host.nofile must be a positive integer');
  need(host.checkRoot === undefined || typeof host.checkRoot === 'string' && path.isAbsolute(host.checkRoot),
    'host.checkRoot must be an absolute scratch directory');
  const seconds = host.timeoutSeconds ?? 30;
  need(Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 300, 'host.timeoutSeconds must be 1..300');
  need(!config.dockerEngine && ['dockerCpus', 'dockerMemory', 'dockerMemorySwap'].every(key => config[key] === undefined),
    'Docker engine and resource settings do not apply to host execution');
  need(!(config.sourcePrivateDirs?.length || config.repositories?.some(repo => repo.privateDirs?.length)),
    'private directory mounts do not provide host isolation');
  need(!(config.readOnlyRepos?.length || config.readWriteDirs?.length),
    'Docker mount lists do not provide host access; configure prepared sandbox inputs');
  secretFileMapping(host);
  failedScratchCleanupNames(host);
  return {...host, timeoutSeconds: seconds};
}
// Validate the configured native backend before the dispatcher or worker can claim work.
export function requireLaneRuntimeReady(config) {
  if (laneRuntime(config) === 'docker') return;
  const host = hostSettings(config);
  const command = value => Array.isArray(value) && value.length > 0 && value.every(item =>
    typeof item === 'string' && !/[\0\r\n]/.test(item));
  need(command(host.agentPrefix) && host.agentPrefix.includes('{receipt}'), 'agentPrefix requires a supervisor receipt');
  need(command(host.verifyCommand), 'verifyCommand is required');
  need(typeof host.path === 'string' && host.path.split(path.delimiter).every(item => item && path.isAbsolute(item)),
    'host.path requires absolute search directories');
  const agents = Object.keys(host.agents ?? {});
  need(agents.length > 0 && agents.every(name => ['codex', 'claude', 'opencode', 'agy'].includes(name)),
    'configure the required agent executables');
  if (host.brokers !== undefined) {
    need(host.brokers && typeof host.brokers === 'object' && !Array.isArray(host.brokers) &&
      Object.keys(host.brokers).every(name => agents.includes(name)), 'brokers must name configured agents');
    const checkout = path.resolve(config.worktreeRoot);
    const scratch = fs.realpathSync(host.checkRoot ?? os.tmpdir()), brokerHome = fs.realpathSync(os.homedir());
    for (const [name, settings] of Object.entries(host.brokers))
      checkBroker(settings, {name, checkout, scratch, brokerHome});
  }
  const overrides = host.agentPrefixes ?? {};
  need(overrides && typeof overrides === 'object' && !Array.isArray(overrides) &&
    Object.entries(overrides).every(([name, value]) => agents.includes(name) && command(value) && value.includes('{receipt}')),
  'agentPrefixes must map configured agents to supervised commands');
  need(typeof host.snapshotModule === 'string' && host.snapshotModule && !path.isAbsolute(host.snapshotModule) &&
    !host.snapshotModule.split(/[\\/]/).includes('..'), 'configure a relative tracker snapshot producer');
}
export function hostLayout(root) {
  root = fs.realpathSync(root);
  const layout = {root, cwd: path.join(root, 'checkout'), home: path.join(root, 'home'),
    tmp: path.join(root, 'tmp'), codex: path.join(root, 'codex-home'), claude: path.join(root, 'claude-home'),
    agy: path.join(root, 'agy-home'), runs: path.join(root, 'runs')};
  for (const dir of Object.values(layout)) if (dir !== root) fs.mkdirSync(dir, {mode: 0o700});
  return layout;
}
export function hostEnvironment(layout, inherited = process.env) {
  const env = {};
  // Credentials, proxy settings, shell startup files and local MCP configuration are not inherited.
  for (const key of ['PATH', 'LANG', 'LC_ALL', 'TZ']) if (inherited[key]) env[key] = inherited[key];
  // This UUID identifies descendants for the supervisor. It grants no service access.
  if (inherited.CREW_HOST_RUN_TOKEN !== undefined) {
    need(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(inherited.CREW_HOST_RUN_TOKEN),
      'the process tracking nonce must be a UUID');
    env.CREW_HOST_RUN_TOKEN = inherited.CREW_HOST_RUN_TOKEN;
  }
  return {...env, HOME: layout.home, TMPDIR: layout.tmp, TMP: layout.tmp, TEMP: layout.tmp,
    CODEX_HOME: layout.codex, CLAUDE_CONFIG_DIR: layout.claude, AGY_PROFILE_HOME: layout.agy,
    XDG_CONFIG_HOME: path.join(layout.home, '.config'), XDG_CACHE_HOME: path.join(layout.home, '.cache'),
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
    GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false',
    PYTHONDONTWRITEBYTECODE: '1'};
}
export function validateHostVariables(vars) {
  for (const [key, value] of Object.entries(vars)) {
    need(/^[A-Za-z_][A-Za-z0-9_]*$/.test(key), 'invalid workflow variable name');
    need(typeof value === 'string' && !value.includes('\0'), `invalid workflow variable value for ${key}`);
  }
}
export function hostCommand(config, layout, workflow, vars) {
  validateHostVariables(vars);
  const host = hostSettings(config);
  const executable = fs.realpathSync(host.medulla);
  fs.accessSync(executable, fs.constants.X_OK);
  const args = ['--noprofile', '--norc', '-c', 'set -eu; ulimit -Sn "$1"; ulimit -Hn "$1"; shift; exec "$@"',
    'crew-host', String(host.nofile), executable, '-w', fs.realpathSync(workflow),
    '--runs-folder', layout.runs, '--print-run-dir'];
  for (const [key, value] of Object.entries(vars)) {
    args.push('--var', key + '=' + value);
  }
  return {command: '/bin/bash', args, cwd: layout.cwd, env: hostEnvironment(layout),
    timeoutSeconds: host.timeoutSeconds};
}
