import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';

const need = (ok, text) => { if (!ok) throw new Error('HOST_EXEC: ' + text); };
const inside = (root, value) => value === root || value.startsWith(root + path.sep);
async function child(command, env) {
  const task = spawn(command[0], command.slice(1), {env, stdio: 'inherit'});
  const handlers = new Map();
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const handler = () => task.kill(signal);
    handlers.set(signal, handler);
    process.on(signal, handler);
  }
  try {
    return await new Promise((resolve, reject) => {
      task.once('error', reject);
      task.once('exit', (code, signal) => resolve({code, signal}));
    });
  } finally { for (const [signal, handler] of handlers) process.off(signal, handler); }
}
export async function executeHost(file, args) {
  need(fs.realpathSync(file) === file && fs.statSync(file).isFile() &&
    (fs.statSync(file).mode & 0o077) === 0, 'descriptor must be private and canonical');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  const receipt = path.join(path.dirname(file), config.name + '-guard-' + randomUUID() + '.json');
  const expand = values => values.map(value => value === '{receipt}' ? receipt : value);
  const env = {...process.env, ...config.env};
  const workflow = process.env.MEDULLA_WORKFLOW_DIR || process.env.WORKFLOW_ROOT;
  if (workflow) {
    const root = fs.realpathSync(workflow);
    need(root === config.env.WORKFLOW_ROOT || inside(config.runs, root), 'workflow copy leaves the trusted run');
    env.WORKFLOW_ROOT = root;
  }
  env.SANDBOX_PASS_ENV = [...new Set([config.env.SANDBOX_PASS_ENV, process.env.SANDBOX_PASS_ENV]
    .filter(Boolean).join(' ').split(/\s+/))].join(' ');
  delete env.MEDULLA_RUN_DIR;
  const body = config.binary ? [config.binary, ...args] : args;
  need(body.length > 0 && path.isAbsolute(body[0]), 'body executable must be absolute');
  const result = await child([...expand(config.prefix), ...body], env);
  const verifyEnv = Object.fromEntries(['HOME', 'PATH', 'LANG', 'LC_ALL', 'TZ']
    .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  Object.assign(verifyEnv, config.env, {WORKFLOW_ROOT: env.WORKFLOW_ROOT,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0'});
  const checked = await child(config.verify, verifyEnv);
  need(checked.code === 0 && !checked.signal, 'checkout verification failed after candidate execution');
  return result;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await executeHost(process.argv[2], process.argv.slice(3));
    if (result.signal) process.kill(process.pid, result.signal);
    else process.exitCode = result.code;
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}
