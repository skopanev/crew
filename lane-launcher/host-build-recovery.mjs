// The wrapper creates the private index before it publishes a running invocation.
// A maintenance pass can finish verification if the wrapper dies before the final write.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {isDeepStrictEqual as equal} from 'node:util';
import {bytes, directory, exists, json, once, publishInvocation, sha, stop} from './host-pressure.mjs';
import {buildProcesses, buildStopped} from './build-process-identity.mjs';
import {workflowTreeDigest} from './workflow-config.mjs';

const need = (ok, message) => { if (!ok) throw Error(message); };
const queue = state => path.join(state, 'host-build-recovery');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const receiptPath = (control, id) => path.join(control, 'crew-host-exec-guard-' + id + '.json');

export function registerBuild(control, id, initial) {
  const folder = path.dirname(control), runs = path.dirname(folder), state = path.dirname(runs);
  need(path.basename(runs) === 'runs' && uuid.test(path.basename(folder)) &&
    path.basename(control).startsWith('host-control-') && uuid.test(id), 'invalid build location');
  const root = queue(directory(state));
  fs.mkdirSync(root, {recursive: true, mode: 0o700});
  const file = path.join(directory(root), id + '.json');
  const launch = path.join(folder, 'launch.json');
  const processes = buildProcesses(exists(launch) ? json(launch).launchPgid : undefined);
  const prepared = path.join(control, 'build-prepared-' + id + '.json');
  const intent = path.join(control, 'invocation-' + id + '.json');
  need(!exists(intent) && !exists(receiptPath(control, id)), 'build already started');
  // The rename consumes the only pre-start proof before any supervisor can start.
  publishInvocation(prepared, initial);
  publishInvocation(file, {schema: 1, id, control, ...processes, initial: sha(JSON.stringify(initial))});
  fs.renameSync(prepared, intent);
  const fd = fs.openSync(control, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  return file;
}

export function checkedStop(control, id, row) {
  const digest = guardDigest(control, id, row);
  if (row.state === 'finished') need(row.verified === true, 'checkout verification failed');
  return digest;
}

function guardDigest(control, id, row) {
  need(row.schema === 1 && row.build === id && row.receipt === receiptPath(control, id) &&
    (!row.binding || row.binding.uuid === id && row.binding.name === 'crew-host-exec' &&
      equal(row.binding, json(path.join(control, 'attempt-' + id + '.json')))), 'invocation differs');
  need(exists(row.receipt), 'missing supervisor receipt');
  const raw = bytes(row.receipt), proof = JSON.parse(raw);
  need(proof.stop_confirmed === true && equal(proof.survivors, []) && proof.survivors_unknown !== true &&
    proof.fail_closed !== true && (proof.invocation_uuid === undefined || proof.invocation_uuid === id),
  'supervisor stop is unconfirmed');
  const digest = sha(raw);
  if (row.state === 'finished') need(row.sha256 === digest, 'supervisor digest differs');
  return digest;
}

export function verifyEnvironment(config, root) {
  const env = Object.fromEntries(['HOME', 'PATH', 'LANG', 'LC_ALL', 'TZ']
    .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  return Object.assign(env, config.env, {WORKFLOW_ROOT: root,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0'});
}

function inspect(state, file, id, remaining, mode = 'auto', status = {}) {
  const pending = json(file), control = pending.control, folder = path.dirname(control);
  need(pending.schema === 1 && pending.id === id && uuid.test(path.basename(folder)) &&
    path.dirname(folder) === path.join(state, 'runs') && path.basename(control).startsWith('host-control-') &&
    directory(control) && !(fs.statSync(control).mode & 0o077), 'invalid build index');
  Object.assign(status, {control, stop_confirmed: false, checkout_verified: false});
  const launch = path.join(folder, 'launch.json'), run = json(launch);
  need(run.config.laneRuntime === 'host' && run.hostStartup.control === control &&
    run.runFolder === path.join(control, 'runs'), 'launch differs');
  const stopped = () => buildStopped(pending, run.launchPgid);
  if (!stopped()) return 'active';
  const intent = path.join(control, 'invocation-' + id + '.json');
  const prepared = path.join(control, 'build-prepared-' + id + '.json');
  if (exists(prepared)) {
    const row = json(prepared);
    need(row.schema === 1 && row.build === id && row.state === 'running' &&
      row.receipt === receiptPath(control, id) && sha(JSON.stringify(row)) === pending.initial &&
      !exists(intent) && !exists(row.receipt) && stopped(), 'ambiguous build start');
    return 'not-started';
  }
  const original = bytes(intent), row = JSON.parse(original);
  const retry = row.state === 'finished' && row.verified === false;
  const digest = guardDigest(control, id, row);
  status.stop_confirmed = true;
  if (row.state === 'finished' && row.verified === true) {
    status.checkout_verified = true;
    return 'finished';
  }
  const initial = {schema: 1, state: 'running', receipt: row.receipt,
    ...(row.binding ? {binding: row.binding} : {}), build: id};
  need((retry || equal(row, initial)) && sha(JSON.stringify(initial)) === pending.initial,
    'original invocation differs');
  need(mode !== 'recheck' || retry, 'only a finished checkout refusal supports recheck');
  if (mode === 'list' && !retry) return 'running';
  const descriptor = path.join(control, 'crew-host-exec.json');
  const raw = bytes(descriptor), config = JSON.parse(raw);
  const checkout = path.join(run.config.worktreeRoot, run.executionId);
  const record = path.join(control, 'build-recheck-' + id + '.json');
  const proof = {schema: 1, id, control, invocation_sha256: sha(original), guard_sha256: digest,
    descriptor_sha256: sha(raw), stop_confirmed: true, checkout_verified: true};
  if (retry) {
    status.checkout = checkout;
    need(proof.descriptor_sha256 === run.hostStartup.buildDescriptor, 'verifier descriptor changed');
    if (exists(record)) {
      need(equal(json(record), proof), 'checkout recheck evidence differs');
      status.checkout_verified = true;
      return 'rechecked';
    }
    if (mode === 'list') return 'checkout-refused';
    if (mode !== 'recheck') throw Object.assign(Error('stop confirmed, use --recheck ' + id),
      {code: 'HOST_BUILD_CHECKOUT_REFUSED'});
  }
  const validate = () => {
    const stat = fs.lstatSync(checkout);
    need(sha(raw) === run.hostStartup.buildDescriptor && bytes(descriptor).equals(raw) &&
      config.name === 'crew-host-exec' && config.runs === run.runFolder &&
      config.workflowDirectory === path.dirname(run.workflow.file) && config.env.WORKFLOW_ROOT === run.workflow.root &&
      workflowTreeDigest(directory(run.workflow.root)) === run.workflow.treeDigest &&
      fs.realpathSync(checkout) === checkout && stat.isDirectory() && stat.uid === process.getuid() &&
      stat.dev === run.hostStartup.buildCheckout.dev && stat.ino === run.hostStartup.buildCheckout.ino,
    'pinned verifier or checkout changed');
    const latest = json(launch);
    need(equal(latest.hostStartup, run.hostStartup) && equal(latest.workflow, run.workflow) &&
      latest.launchPgid === run.launchPgid && latest.executionId === run.executionId &&
      latest.config.worktreeRoot === run.config.worktreeRoot && latest.runFolder === run.runFolder &&
      bytes(intent).equals(original) && equal(json(file), pending) && stopped() &&
      guardDigest(control, id, row) === digest,
    'build evidence changed');
  };
  validate();
  if (remaining() < 5000) return 'defer';
  const [binary, ...args] = config.verify;
  try {
    execFileSync(binary, args, {cwd: checkout, env: verifyEnvironment(config, config.workflowDirectory),
      timeout: 5000, killSignal: 'SIGKILL', stdio: 'ignore'});
  } catch { throw Error('checkout verification failed'); }
  validate();
  if (retry) {
    // Preserve the refusal. Only the CPU ledger consumes this separate proof.
    once(record, proof);
    status.checkout_verified = true;
    return 'rechecked';
  }
  if (row.binding) stop(control);
  // A verified stop does not prove a successful command. Never reuse this result.
  publishInvocation(intent, {...row, state: 'finished', recovered: true, verified: true,
    sha256: digest, code: null, signal: null}, true);
  return 'recovered';
}

function operator(state, mode, id) {
  const root = queue(directory(state));
  if (mode === '--recheck') {
    need(uuid.test(id), 'use the original build UUID');
    const status = {id};
    const result = inspect(state, path.join(directory(root), id + '.json'), id, () => Infinity, 'recheck', status);
    need(result === 'rechecked', 'expected a stopped build with a checkout refusal');
    console.log(JSON.stringify({...status, result}));
    return;
  }
  const cases = [];
  for (const name of exists(root) ? fs.readdirSync(directory(root)).sort() : []) {
    const id = name.slice(0, -5);
    if (!name.endsWith('.json') || !uuid.test(id)) continue;
    const status = {id, warning: exists(path.join(root, id + '.warning'))};
    try {
      status.result = inspect(state, path.join(root, name), id, () => Infinity, 'list', status);
    } catch (error) {
      status.result = 'held';
      status.reason = error.code || error.message;
    }
    cases.push(status);
  }
  console.log(JSON.stringify(cases, null, 2));
}

export function recoverBuilds(state, announce = console.error) {
  const root = queue(directory(state));
  if (!exists(root)) return;
  const end = performance.now() + 13000;
  const remaining = () => end - performance.now();
  const items = fs.readdirSync(directory(root)).filter(name => name.endsWith('.json') && uuid.test(name.slice(0, -5)));
  const ordered = items.map(name => ({name, time: fs.lstatSync(path.join(root, name),
    {throwIfNoEntry: false})?.mtimeMs ?? 0})).sort((a, b) => a.time - b.time);
  for (const {name} of ordered) {
    if (remaining() < 5000) break;
    const file = path.join(root, name), id = name.slice(0, -5);
    try {
      const result = inspect(state, file, id, remaining);
      if (result === 'active' || result === 'defer') continue;
      if (result === 'recovered') announce('HOST_BUILD_STOP_RECOVERED ' + id);
      if (result === 'rechecked') announce('HOST_BUILD_CHECKOUT_RECHECKED ' + id);
      fs.unlinkSync(file);
    } catch (error) {
      if (!exists(file)) continue;
      const warning = path.join(root, id + '.warning');
      const message = error.code === 'HOST_BUILD_CHECKOUT_REFUSED' ? error.code + ' ' + id + ' ' + error.message :
        'HOST_BUILD_STOP_UNCONFIRMED ' + id + ' ' + (error.code || error.message);
      try {
        fs.writeFileSync(warning, message + '\n', {flag: 'wx', mode: 0o600, flush: true});
        announce(message);
      } catch (err) { if (err.code !== 'EEXIST') throw err; }
      // Move checked failures behind queued attempts. The timestamp grants no release.
      if (fs.lstatSync(file, {throwIfNoEntry: false})?.isFile()) fs.lutimesSync(file, new Date(), new Date());
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [, script, state, mode, id] = process.argv;
    need(state && path.isAbsolute(state) && (mode === '--recheck' ? process.argv.length === 5 :
      process.argv.length <= 4 && [undefined, '--list', '--scan'].includes(mode)),
    'use STATE [--list | --recheck UUID]');
    if (mode === '--list' || mode === '--recheck') operator(state, mode, id);
    else if (mode === '--scan') recoverBuilds(state);
    else if (exists(queue(directory(state)))) {
      // Bound the entire pass, including directory reads and hashing a frozen workflow.
      execFileSync(process.execPath, [script, state, '--scan'], {stdio: 'inherit', timeout: 14000, killSignal: 'SIGKILL'});
    }
  } catch (error) { console.error('HOST_BUILD_RECOVERY_FAILED', error.message); process.exitCode = 2; }
}
