import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {decision, once, publishInvocation, stop} from './host-pressure.mjs';
import {beginAttempt, observeGuard} from './pressure-invocation.mjs';
import {registerBuild, checkedStop, verifyEnvironment} from './host-build-recovery.mjs';
import {spawn} from 'node:child_process';
import {randomUUID, createHash} from 'node:crypto';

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
  const reserved = process.env.CREW_HOST_BUILD_ID;
  if (reserved !== undefined) need(config.name === 'crew-host-exec' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(reserved),
  'invalid build reservation');
  const id = reserved ?? randomUUID(), root = path.dirname(file);
  const receipt = path.join(root, config.name + '-guard-' + id + '.json');
  const intent = path.join(root, 'invocation-' + id + '.json');
  const expand = values => values.map(value => value === '{receipt}' ? receipt : value);
  const env = {...process.env, ...config.env};
  delete env.CREW_HOST_BUILD_ID;
  const workflow = process.env.MEDULLA_WORKFLOW_DIR || process.env.WORKFLOW_ROOT;
  if (workflow) {
    const root = fs.realpathSync(workflow);
    const pinnedDirectory = root === config.workflowDirectory;
    need(pinnedDirectory || root === config.env.WORKFLOW_ROOT || inside(config.runs, root),
      'workflow copy leaves the trusted run');
    env.WORKFLOW_ROOT = root;
  }
  if (process.env.MEDULLA_RUN_DIR) {
    const native = fs.realpathSync(process.env.MEDULLA_RUN_DIR);
    need(inside(config.runs, native), 'artifacts leave the trusted run');
    const artifacts = path.join(native, 'artifacts');
    fs.mkdirSync(artifacts, {recursive: true, mode: 0o700});
    need(fs.realpathSync(artifacts) === artifacts, 'artifacts cannot be a symbolic link');
    env.RUN_ARTIFACTS_ROOT = artifacts;
  }
  env.SANDBOX_PASS_ENV = [...new Set([config.env.SANDBOX_PASS_ENV, process.env.SANDBOX_PASS_ENV]
    .filter(Boolean).join(' ').split(/\s+/))].join(' ');
  delete env.MEDULLA_RUN_DIR;
  const body = config.binary ? [config.binary, ...args] : args;
  need(body.length > 0 && path.isAbsolute(body[0]), 'body executable must be absolute');
  if (config.allowedBinary) {
    need(fs.realpathSync(body[0]) === config.allowedBinary, 'broker selected another executable');
    if (config.name === 'claude') need(fs.realpathSync(env.CLAUDE_CONFIG_DIR) === config.env.CLAUDE_CONFIG_DIR,
      'Claude profile must be the canonical run directory');
    if (config.name === 'codex') need(process.env.CODEX_HOME === config.env.CODEX_HOME,
      'broker profile must belong to this run');
    if (config.name === 'agy') need(process.env.HOME === config.env.AGY_PROFILE_HOME,
      'broker profile must belong to this run');
  }
  const guarded = config.holdProtocol === 1;
  const binding = guarded && beginAttempt(root, config.name, id, process.env);
  if (guarded && (!binding || decision(root, process.env) !== 'CONTINUE')) {
    if (reserved) once(path.join(root, 'build-hold-' + id + '.json'),
      {schema: 1, id, wrapper: process.pid, owner: process.ppid, state: 'not-started', reason: 'HOST_HOLD'});
    return {code: 10, signal: null};
  }
  const link = {...(binding ? {binding} : {}), ...(reserved ? {build: id} : {})};
  const initial = {schema: 1, state: 'running', receipt, ...link};
  const pending = reserved && registerBuild(root, id, initial);
  if (!pending) {
    if (guarded) publishInvocation(intent, initial);
    else fs.writeFileSync(intent, JSON.stringify(initial), {flag: 'wx', mode: 0o600});
  }
  try {
    return await runBody();
  } catch (error) {
    if (guarded) stop(root);
    throw error;
  }
  async function runBody() {
    const result = await child([...expand(config.prefix), ...body], env);
    const pressure = guarded && observeGuard(root, binding, result);
    const checked = await child(config.verify, verifyEnvironment(config, env.WORKFLOW_ROOT));
    const finished = {schema: 1, state: 'finished', receipt, ...link, ...(pressure ? {pressure} : {}),
      sha256: createHash('sha256').update(fs.readFileSync(receipt)).digest('hex'),
      verified: checked.code === 0 && !checked.signal, code: result.code, signal: result.signal};
    if (guarded || pending) publishInvocation(intent, finished, true);
    else {
      fs.writeFileSync(intent + '.tmp', JSON.stringify(finished), {flag: 'wx', mode: 0o600});
      fs.renameSync(intent + '.tmp', intent);
    }
    need(checked.code === 0 && !checked.signal, 'checkout verification failed after candidate execution');
    if (pending) {
      checkedStop(root, id, finished);
      fs.unlinkSync(pending);
    }
    return result;
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await executeHost(process.argv[2], process.argv.slice(3));
    if (result.signal) process.kill(process.pid, result.signal);
    else process.exitCode = result.code;
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}
