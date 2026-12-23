import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {hostSettings, hostLayout, hostCommand} from './host-runtime.mjs';
import {workflowDigest, workflowTreeDigest} from './workflow-config.mjs';
import {captureHostSnapshots} from './host-snapshot.mjs';
import {sha, preparePressure} from './host-pressure.mjs';
import {brokerWrapper} from './host-broker.mjs';

const need = (ok, text) => { if (!ok) throw new Error('HOST_STARTUP: ' + text); };
const inside = (parent, child) => child === parent || child.startsWith(parent + path.sep);
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const ownRoot = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
function directory(value) {
  need(typeof value === 'string' && path.isAbsolute(value), 'directory must be absolute');
  const resolved = fs.realpathSync(value);
  need(resolved === value && fs.statSync(value).isDirectory(), 'directory must be canonical');
  return value;
}
function executable(value) {
  need(typeof value === 'string' && path.isAbsolute(value) && !/[\0\r\n]/.test(value),
    'executable must be an absolute path');
  const resolved = fs.realpathSync(value);
  need(fs.statSync(resolved).isFile(), 'executable must be a regular file');
  fs.accessSync(resolved, fs.constants.X_OK);
  return resolved;
}

// Prepare only. The caller retains claims, publication and the durable run record.
export async function prepareHostWorkerStartup(run, {checkout, controlRoot, variables = {}, read, rawRead, persist}) {
  const host = hostSettings(run.config);
  need(directory(run.engine?.root) === ownRoot && /^[a-f0-9]{40}$/.test(run.engine?.commit ?? ''),
    'use the pinned engine module');
  need(execFileSync('git', ['-C', ownRoot, 'rev-parse', 'HEAD'], {encoding: 'utf8', timeout: 5000,
    stdio: ['ignore', 'pipe', 'pipe']}).trim() === run.engine.commit, 'pinned engine commit changed');
  const workflow = run.workflow;
  directory(workflow?.root);
  need(path.isAbsolute(workflow.file ?? '') && inside(workflow.root, workflow.file) &&
    fs.realpathSync(workflow.file) === workflow.file && workflowDigest(workflow.file) === workflow.digest &&
    workflowTreeDigest(workflow.root) === workflow.treeDigest, 'pinned workflow changed');
  checkout = directory(checkout);
  const sourceRoot = directory(run.config.sourceRoot);
  controlRoot = directory(controlRoot);
  need(!inside(checkout, controlRoot), 'control files cannot enter the writable checkout');
  need(!run.laneTmp && !run.hostStartup, 'do not prepare the same host run twice');
  const staticPath = value => typeof value === 'string'
    ? value.replaceAll('{workflow}', workflow.root).replaceAll('{engine}', run.engine.root) : value;
  const prefix = host.agentPrefix;
  need(Array.isArray(prefix) && prefix.length > 0 && prefix.every(value => typeof value === 'string' &&
    !/[\0\r\n]/.test(value)), 'host.agentPrefix must be a nonempty argument array');
  const prefixBinary = executable(staticPath(prefix[0]));
  need(Array.isArray(host.verifyCommand) && host.verifyCommand.length > 0 &&
    host.verifyCommand.every(value => typeof value === 'string' && !/[\0\r\n]/.test(value)),
  'host.verifyCommand must name the trusted checkout check');
  const verifyBinary = executable(staticPath(host.verifyCommand[0]));
  const basePath = host.path;
  need(typeof basePath === 'string' && basePath.split(path.delimiter).every(value => value && path.isAbsolute(value)) &&
    !/[\0\r\n]/.test(basePath), 'host.path must contain absolute search directories');
  const agents = Object.entries(host.agents ?? {});
  need(agents.length > 0 && agents.every(([name]) => ['codex', 'claude', 'opencode', 'agy'].includes(name)),
    'host.agents must name configured Medulla executables');
  const binaries = agents.map(([name, value]) => [name, executable(staticPath(value))]);
  const scratch = directory(fs.realpathSync(host.checkRoot ?? os.tmpdir()));
  need(!inside(checkout, scratch) && !inside(scratch, controlRoot), 'control files must stay outside writable scratch');
  need([prefixBinary, verifyBinary, ...binaries.map(([, binary]) => binary)].every(binary =>
    !inside(checkout, binary) && !inside(scratch, binary)), 'launch executables cannot enter writable roots');
  need(persist === undefined || typeof persist === 'function', 'persist must save the run record');
  const control = fs.mkdtempSync(path.join(controlRoot, 'host-control-'));
  fs.chmodSync(control, 0o700);
  const laneTmp = fs.mkdtempSync(path.join(scratch, 'crew-host-run-'));
  const {dev, ino} = fs.lstatSync(laneTmp);
  run.laneTmp = laneTmp;
  const ownerFile = path.join(control, 'host-scratch.json');
  run.hostStartup = {control, scratch: {path: laneTmp, dev, ino}, ownerFile,
    ...(host.failedScratchCleanup?.length ? {failedScratchCleanup: [...host.failedScratchCleanup]} : {}),
    agents: binaries.map(([name]) => name), preparedAt: new Date().toISOString()};
  const hold = preparePressure(run, control);
  const fd = fs.openSync(ownerFile, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify({schema: 1, executionId: run.executionId, engine: run.engine,
      checkout, pid: process.pid, ...run.hostStartup}));
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  const parent = fs.openSync(control, 'r');
  try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
  await persist?.(run);
  fs.chmodSync(laneTmp, 0o700);
  const layout = hostLayout(laneTmp);
  layout.cwd = checkout;
  layout.runs = path.join(control, 'runs');
  fs.mkdirSync(layout.runs, {mode: 0o700});
  const snapshot = await captureHostSnapshots(run, {control, read, rawRead});
  const bin = path.join(control, 'bin');
  fs.mkdirSync(bin, {mode: 0o700});
  const values = {checkout, laneTmp, engine: run.engine.root, workflow: workflow.root};
  const expand = value => value.replace(/\{([A-Za-z]+)\}/g, (_, key) => {
    need(Object.hasOwn(values, key), 'unknown command prefix variable');
    return values[key];
  });
  const createWrapper = (name, binary) => {
    const selected = host.agentPrefixes?.[name] ?? prefix;
    need(Array.isArray(selected) && selected.length > 0 && selected.every(value => typeof value === 'string' &&
      !/[\0\r\n]/.test(value)), 'each agent prefix must be a command argument array');
    const selectedBinary = executable(staticPath(selected[0]));
    need(!inside(checkout, selectedBinary) && !inside(scratch, selectedBinary), 'agent prefix executable enters writable roots');
    const args = selected.slice(1).map(value => value === '{receipt}' ? value : expand(value));
    const wrapperEnv = {LANE_PATH: basePath, TOOLING_ROOT: run.engine.root, WORKFLOW_ROOT: workflow.root,
      SOURCE_ROOT: sourceRoot, CODEX_HOME: layout.codex, CLAUDE_CONFIG_DIR: layout.claude,
      AGY_PROFILE_HOME: layout.agy, SANDBOX_PASS_ENV: 'CODEX_HOME CLAUDE_CONFIG_DIR AGY_PROFILE_HOME'};
    if (snapshot) wrapperEnv.JOPPA_SNAPSHOT_ROOT = snapshot.root;
    if (name === 'claude') wrapperEnv.CREW_CLAUDE_BIN = binary;
    if (binary) wrapperEnv.CREW_AGENT_BINS = binary;
    const descriptor = path.join(control, name + '.json');
    const broker = binary ? host.brokers?.[name] : undefined;
    fs.writeFileSync(descriptor, JSON.stringify({name, ...(hold ? {holdProtocol: 1} : {}), binary: broker ? null : binary, allowedBinary: broker ? binary : null,
      env: wrapperEnv, prefix: [selectedBinary, ...args],
      verify: [verifyBinary, ...host.verifyCommand.slice(1).map(expand)], runs: layout.runs,
      workflowDirectory: path.dirname(workflow.file)}), {flag: 'wx', mode: 0o600});
    const launch = [fs.realpathSync(process.execPath), path.join(ownRoot, 'lane-launcher/host-exec.mjs'), descriptor];
    const body = brokerWrapper(broker, {name, binary, prefix: launch, checkout, scratch, brokerHome: fs.realpathSync(os.homedir()),
      profiles: {CODEX_HOME: layout.codex, CLAUDE_CONFIG_DIR: layout.claude, AGY_PROFILE_HOME: layout.agy}}) ??
      '#!/bin/bash\nset -eu\nexec ' + launch.map(quote).join(' ') + ' "$@"\n';
    fs.writeFileSync(path.join(bin, name), body, {flag: 'wx', mode: 0o700});
  };
  for (const [name, binary] of binaries) createWrapper(name, binary);
  for (const name of ['codex', 'claude', 'opencode', 'agy']) if (!binaries.some(([configured]) => configured === name))
    fs.writeFileSync(path.join(bin, name), '#!/bin/sh\necho HOST_UNCONFIGURED_AGENT >&2\nexit 2\n', {flag: 'wx', mode: 0o700});
  createWrapper('crew-host-exec', null);
  run.hostStartup.buildDescriptor = sha(fs.readFileSync(path.join(control, 'crew-host-exec.json')));
  const current = fs.lstatSync(checkout);
  run.hostStartup.buildCheckout = {dev: current.dev, ino: current.ino};
  const vars = {...variables, LANE_RUNTIME: 'host', LANE_TMP: laneTmp, LANE_PATH: basePath,
    ...(snapshot ? {HOST_JOPPA_SNAPSHOT_DIR: snapshot.root} : {}),
    HOST_UNTRUSTED_COMMAND: path.join(bin, 'crew-host-exec'),
    HOST_CANDIDATE_PREFIX: JSON.stringify([path.join(bin, 'crew-host-exec')]),
    HOST_AGENT_PATH: bin + path.delimiter + basePath, HOST_CODEX_HOME: layout.codex,
    HOST_CLAUDE_HOME: layout.claude, HOST_AGY_HOME: layout.agy};
  delete vars.HOST_CHECKOUT_PREPARED;
  const command = hostCommand(run.config, layout, workflow.file, vars);
  // Medulla resolves bare harness names through its parent path.
  Object.assign(command.env, {PATH: vars.HOST_AGENT_PATH, LANE_RUNTIME: 'host', LANE_PATH: basePath, LANE_TMP: laneTmp});
  if (snapshot) run.hostSnapshot = snapshot;
  run.hostStartup.bin = bin;
  return {command, variables: vars, layout, control, productionReady: false};
}
