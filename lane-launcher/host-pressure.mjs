// An opt-in host workflow can stop new attempts without changing the guard.
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';

export const need = (condition, text) => { if (!condition) throw Error('HOST_HOLD: ' + text); };
export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const exists = file => !!fs.lstatSync(file, {throwIfNoEntry: false});
export const directory = file => {
  const stat = fs.lstatSync(file);
  need(stat.isDirectory() && fs.realpathSync(file) === file && stat.uid === process.getuid() &&
    !(stat.mode & 0o022), 'invalid directory');
  return file;
};
export function bytes(file) {
  const st = fs.lstatSync(file);
  need(st.isFile() && st.nlink === 1 && st.uid === process.getuid() && !(st.mode & 0o022) &&
    fs.realpathSync(file) === file, 'invalid evidence');
  return fs.readFileSync(file);
}
export const json = file => JSON.parse(bytes(file));
const sync = file => {
  const fd = fs.openSync(file, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
};
// UUID paths have one writer. Publish the whole record with a single link.
export function publishInvocation(file, record, replace = false) {
  const root = directory(path.dirname(file));
  const pending = path.join(root, '.writing-' + randomUUID());
  need(replace === exists(file), 'invocation state changed');
  fs.writeFileSync(pending, JSON.stringify(record) + '\n', {flag: 'wx', mode: 0o600});
  try {
    sync(pending);
    fs.renameSync(pending, file);
    sync(root);
  } finally { if (exists(pending)) fs.unlinkSync(pending); }
}
export function once(file, record) {
  const root = directory(path.dirname(file));
  const temp = path.join(root, '.pending-' + randomUUID());
  fs.writeFileSync(temp, JSON.stringify(record) + '\n', {flag: 'wx', mode: 0o600});
  try {
    sync(temp);
    try { fs.linkSync(temp, file); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally { fs.unlinkSync(temp); }
  sync(root);
  need(isDeepStrictEqual(json(file), record), 'different record for the same key');
}
const policyFile = root => path.join(root, 'host-hold.json');
export const stopped = root => exists(path.join(root, 'hold'));
export function stop(root) {
  const file = path.join(directory(root), 'hold');
  try { fs.mkdirSync(file, {mode: 0o700}); sync(root); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return 'HOLD';
}
export function policyFor(run) {
  const claim = run.claim, task = claim.tasks[0];
  need(claim.claimed && claim.tasks.length === 1 && task.address === run.task &&
    Number.isSafeInteger(task.revision) && task.revision > 0 && claim.runId && claim.assignee &&
    /^[a-f0-9]{64}$/.test(task.digest), 'expected one confirmed claim');
  return {schema: 1, task: task.address, revision: task.revision, contract: task.digest,
    launch: claim.runId, assignee: claim.assignee, lock: directory(run.config.sharedLockDir)};
}
export const pressureEnabled = run => /^# crew-host-hold: 1\r?$/m.test(fs.readFileSync(run.workflow.file, 'utf8'));
export function preparePressure(run, control) {
  if (!pressureEnabled(run)) return false;
  once(policyFile(control), policyFor(run));
  run.hostStartup.holdProtocol = 1;
  return true;
}
export function policy(root) {
  const record = json(policyFile(directory(root)));
  need(record.schema === 1 && record.launch === path.basename(path.dirname(root)) &&
    path.basename(root).startsWith('host-control-'), 'control does not match launch');
  return record;
}
// Use the marker identity and contents. A timestamp alone cannot identify an episode.
export function marker(lock) {
  const root = directory(lock);
  const names = ['host-pressure', 'host-pressure.fd'].filter(n => exists(path.join(root, n)));
  if (!names.length) return null;
  need(names.length === 1, 'overlapping pressure episodes');
  const name = names[0], file = path.join(root, name);
  const identity = () => {
    const st = fs.lstatSync(file, {bigint: true});
    return [st.dev, st.ino, st.birthtimeNs, st.ctimeNs, st.mtimeNs, st.size].map(String);
  };
  const id = identity(), hash = sha(bytes(file));
  need(isDeepStrictEqual(identity(), id), 'marker changed');
  return {name, source: file, id, hash, episode: sha(JSON.stringify([file, id, hash]))};
}
export function nativeDirectory(root, env) {
  const folder = directory(env.MEDULLA_RUN_DIR);
  need(path.dirname(folder) === path.join(root, 'runs') && /^[a-zA-Z0-9_-]+$/.test(env.MEDULLA_RUN_ID || '') &&
    path.basename(folder).endsWith('-' + env.MEDULLA_RUN_ID), 'wrong native run');
  return folder;
}
export function decision(root, env) {
  try {
    if (stopped(root)) return 'HOLD';
    const record = policy(root);
    nativeDirectory(root, env);
    if (exists(path.join(root, 'manual-continuation.json')) || marker(record.lock)) return stop(root);
    return 'CONTINUE';
  } catch { return stop(root); }
}
export function attempt(root, env, name, uuid) {
  const binding = policy(root);
  const folder = nativeDirectory(root, env);
  const id = env.MEDULLA_ATTEMPT_ID, match = /^([0-9]{3,})(?:\.i([1-9][0-9]*))?\.[pf][1-9][0-9]*$/.exec(id);
  need(match && Number(match[1]) > 0, 'missing attempt identity');
  const steps = directory(path.join(folder, 'steps'));
  const choices = fs.readdirSync(steps).filter(key => key.startsWith(match[1] + '-'));
  need(choices.length === 1, 'ambiguous step');
  const step = directory(path.join(steps, choices[0]));
  const node = choices[0].slice(match[1].length + 1);
  need(/^[A-Za-z0-9_-]+$/.test(node) && (!env.CREW_WORKFLOW_NODE || env.CREW_WORKFLOW_NODE === node),
    'workflow node differs');
  let seat = null;
  if (match[2]) {
    const index = Number(match[2]), count = Number(env.MEDULLA_INPUT_COUNT), key = env.MEDULLA_INPUT_KEY;
    need(env.MEDULLA_INPUT_INDEX === match[2] && Number.isSafeInteger(count) && count >= index &&
      typeof key === 'string' && key.startsWith(index + ':') && /^[0-9a-f]{16}$/.test(key.split(':').slice(1).join(':')),
    'pool input differs');
    directory(path.join(step, 'input-' + String(index).padStart(4, '0')));
    seat = {index, count, key};
  } else need(!env.MEDULLA_INPUT_INDEX && !env.MEDULLA_INPUT_KEY, 'unexpected pool input');
  return {...binding, run: env.MEDULLA_RUN_ID, folder, step: Number(match[1]), node, seat,
    attempt: id, name, uuid, started: Date.now()};
}
