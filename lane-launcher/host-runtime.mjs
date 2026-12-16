import fs from 'node:fs';
import path from 'node:path';
import {secretFileMapping} from './native-secret-files.mjs';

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
    'verifyCommand', 'snapshotModule', 'brokers', 'cbmConnector', 'trustedSecretFiles'].includes(key)),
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
  return {...host, timeoutSeconds: seconds};
}
// Host preparation cannot authorize a production claim or an agent launch.
export function requireLaneRuntimeReady(config) {
  if (laneRuntime(config) === 'docker') return;
  hostSettings(config);
  throw Object.assign(new Error('HOST_PREPARE_ONLY: use bun run host:check; production needs verified OS isolation, ' +
    'Docker API and local MCP denial, process-tree resource control and shutdown'), {code: 'HOST_PREPARE_ONLY'});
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
export function hostCommand(config, layout, workflow, vars) {
  const host = hostSettings(config);
  const executable = fs.realpathSync(host.medulla);
  fs.accessSync(executable, fs.constants.X_OK);
  const args = ['--noprofile', '--norc', '-c', 'set -eu; ulimit -Sn "$1"; ulimit -Hn "$1"; shift; exec "$@"',
    'crew-host', String(host.nofile), executable, '-w', fs.realpathSync(workflow),
    '--runs-folder', layout.runs, '--print-run-dir'];
  for (const [key, value] of Object.entries(vars)) {
    need(/^[A-Z_][A-Z0-9_]*$/.test(key) && typeof value === 'string' && !value.includes('\0'), 'invalid workflow variable');
    args.push('--var', key + '=' + value);
  }
  return {command: '/bin/bash', args, cwd: layout.cwd, env: hostEnvironment(layout),
    timeoutSeconds: host.timeoutSeconds};
}
