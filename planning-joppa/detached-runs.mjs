// Independent planner workers use the same process launcher as headless lanes.
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {startDetached} from '../lane-launcher/detached-process.mjs';
import {save, read, alive} from '../lane-launcher/runtime.mjs';
import {selectionClaim, pinPlannerConfig} from './planner-runs.mjs';

export const dispatcherId = ({workspace, url, root}) =>
  createHash('sha256').update(JSON.stringify({workspace, url, root})).digest('hex');

export function detachedRun(folder, owner, launch) {
  const file = path.join(folder, 'launch.json');
  if (launch === undefined) {
    try { launch = read(file); }
    catch (error) { if (error instanceof SyntaxError || error.code === 'ENOENT') return null; throw error; }
  }
  if (!launch || launch.dispatcherId !== owner) return null;
  const pidFile = path.join(folder, '.worker.pid');
  const pid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : launch.worker?.pid;
  let active = false;
  if (alive(pid)) {
    try { active = execFileSync('ps', ['-p', String(pid), '-o', 'command='], {encoding: 'utf8'}).includes(file); }
    catch (error) { if (error.status !== 1) throw error; }
  }
  return {...launch, folder, file, pid, active};
}

export function detachedRuns(root, owner) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, {withFileTypes: true}).filter(entry => entry.isDirectory())
    .map(entry => detachedRun(path.join(root, entry.name), owner)).filter(Boolean);
}

export class DetachedPlannerRuns {
  constructor(root, owner, finished, scope) { Object.assign(this, {root, owner, finished, scope}); }
  get runs() { return detachedRuns(this.root, this.owner); }
  get size() { return this.runs.filter(run => run.active).length; }
  snapshot(launches) {
    const current = [];
    let size = 0;
    for (const [name, launch] of launches) {
      const run = detachedRun(path.join(this.root, name), this.owner, launch);
      if (!run) continue;
      if (run.active) size++;
      current.push({folder: run.folder, pid: run.pid, ended: !run.active, finishedAt: run.result?.finishedAt});
    }
    return {current, size};
  }
  pending = new Set();

  async start(...args) {
    if (this.stopping) throw new Error('Planner is stopping');
    const handoff = this.#startWorker(...args);
    this.pending.add(handoff);
    try { return await handoff; }
    finally { this.pending.delete(handoff); }
  }

  async #startWorker(address, args, env, attemptKey, configured, metadata = {}) {
    const input = Number(env.PLANNING_JOPPA_INPUT ?? 0);
    if (!Number.isSafeInteger(input) || input < 0) throw new Error('Invalid worker input index');
    const stamp = new Date().toLocaleString('sv-SE').replace(' ', '_').replaceAll(':', '-');
    const folder = path.join(this.root, `${stamp}-${randomUUID()}`), file = path.join(folder, 'launch.json');
    const configIndex = args.indexOf('--config') + 1;
    const raw = fs.readFileSync(args[configIndex]);
    if (createHash('sha256').update(raw).digest('hex') !== env.PLANNING_JOPPA_HANDOFF_DIGEST) {
      const run = {address, attemptKey, code: 75, current: null, completion: Promise.resolve(75)};
      this.finished(run);
      return run;
    }
    const pinned = pinPlannerConfig(raw, folder, args, env, metadata.mergeSelection);
    metadata.onPinned?.(attemptKey);
    const command = pinned.args;
    env = pinned.env;
    const worker = path.join(pinned.engine.root, 'planning-joppa/detached-worker.mjs');
    const run = {dispatcherId: this.owner, dispatcherPid: process.pid, address, input, attemptKey, workerScript: worker, slot: metadata.slot,
      args: command, engine: pinned.engine, workflow: pinned.workflow, createdAt: new Date().toISOString()};
    save(file, run);
    const log = fs.openSync(path.join(folder, 'output.log'), 'a', 0o600);
    let pid, acquired = false;
    try {
      if (this.stopping) throw new Error('Planner stopped before selection');
      env = await selectionClaim('acquire', this.root, command, {...env, PLANNING_JOPPA_DISPATCHER_PID: String(process.pid)},
        address, metadata.revision ?? 0);
      acquired = true;
      delete env.PLANNING_JOPPA_DISPATCHER_PID;
      if (this.stopping) {
        env.PLANNING_JOPPA_STOP_RELEASE = env.PLANNING_JOPPA_CLAIM;
        run.claimFile = env.PLANNING_JOPPA_CLAIM;
        throw new Error('Planner stopped before detached worker startup');
      }
      pid = await startDetached(process.execPath, [worker, file], {env, stdio: ['ignore', log, log]});
    } catch (error) {
      if (acquired) {
        try { await selectionClaim('release', this.root, command, env, '', 0, run.claimFile ? 180_000 : 0); }
        catch (release) { error.message += ': ' + release.message; }
      }
      save(file, {...run, result: {code: 2, error: error.message, finishedAt: new Date().toISOString()}});
      const failed = {address, attemptKey, current: {folder}, code: 2, error: error.message, completion: Promise.resolve(2)};
      this.finished(failed);
      return failed;
    } finally { fs.closeSync(log); }
    fs.writeFileSync(path.join(folder, '.worker.pid'), String(pid), {mode: 0o600});
    const completion = (async () => {
      while (detachedRun(folder, this.owner)?.active) {
        await new Promise(resolve => { const timer = setTimeout(resolve, 1000); timer.unref(); });
      }
      const saved = read(file);
      const result = {address, attemptKey, current: {folder}, code: saved.result?.code ?? 2,
        error: saved.result?.error};
      this.finished(result);
      return result.code;
    })().catch(error => {
      this.finished({address, attemptKey, current: {folder}, code: 2, error: error.message});
      return 2;
    });
    return {address, attemptKey, current: {folder}, completion};
  }

  // Drain only handoffs. A worker owns the claim as soon as its spawn succeeds.
  async stop() {
    this.stopping = true;
    await Promise.allSettled([...this.pending]);
  }
}

export function stopDetachedRun(root, owner, id) {
  const matches = detachedRuns(root, owner).filter(run => path.basename(run.folder) === id || run.folder.endsWith('-' + id));
  if (matches.length !== 1 || !matches[0].active) throw new Error('No unique live detached run matches this ID');
  const run = matches[0];
  const command = execFileSync('ps', ['-p', String(run.pid), '-o', 'command='], {encoding: 'utf8'});
  if (!command.includes(run.workerScript) || !command.includes(run.file)) throw new Error('Worker PID does not match this run');
  process.kill(run.pid, 'SIGTERM');
  return path.basename(run.folder);
}
