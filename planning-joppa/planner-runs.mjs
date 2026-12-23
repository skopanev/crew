// Each planner process owns its output buffer, run folder and process group.
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {alive} from '../lane-launcher/runtime.mjs';
import {engineVersion, engineFile} from '../lane-launcher/engine-version.mjs';
import {snapshotWorkflow} from '../lane-launcher/workflow-config.mjs';

export function pinPlannerConfig(raw, folder, args, env, mergeSelection) {
  const config = JSON.parse(raw), engine = engineVersion(config.engine);
  config.mergeSelection = mergeSelection;
  const workflow = config.workflow ? snapshotWorkflow(engineFile(config.workflow, engine), folder, engine.root, config.workflow_timeout_seconds) : null;
  if (workflow) config.workflow = workflow.file;
  fs.mkdirSync(folder, {recursive: true, mode: 0o700});
  const file = path.join(folder, 'config.json'), bytes = JSON.stringify(config);
  fs.writeFileSync(file, bytes, {flag: 'wx', mode: 0o600});
  fs.writeFileSync(path.join(folder, 'runtime.json'), JSON.stringify({engine, workflow}), {flag: 'wx', mode: 0o600});
  const command = [...args];
  command[0] = path.join(engine.root, 'planning-joppa/run.sh');
  command[command.indexOf('--config') + 1] = file;
  return {file, args: command, engine, workflow, env: {...env, CREW_ENGINE_ROOT: engine.root,
    PYTHONDONTWRITEBYTECODE: '1',
    CREW_WORKFLOW_ROOT: workflow?.root || '', CREW_CONFIG_SNAPSHOT: file,
    CREW_ENGINE_VERSION: engine.version, CREW_WORKFLOW_HASH: workflow?.treeDigest || '',
    PLANNING_JOPPA_HANDOFF_DIGEST: createHash('sha256').update(bytes).digest('hex')}};
}

// The dispatcher waits for the native claim before it starts a worker.
export async function selectionClaim(mode, root, args, env, address = '', revision = 0,
  timeoutMs = mode === 'acquire' ? 180_000 : 0) {
  if (mode === 'release' && !env.PLANNING_JOPPA_CLAIM) return env;
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Invalid selection revision');
  const name = new Date().toLocaleString('sv-SE').replace(' ', '_').replaceAll(':', '-') + '-' + randomUUID().slice(0, 8);
  const folder = mode === 'release' ? path.dirname(path.dirname(env.PLANNING_JOPPA_CLAIM)) :
    path.join(root, '.config-snapshots', name);
  const file = path.join(folder, 'artifacts', 'claim.json');
  const config = args[args.indexOf('--config') + 1];
  const engineRoot = env.CREW_ENGINE_ROOT || fileURLToPath(new URL('../', import.meta.url));
  let errors = '', timer, timedOut = false;
  const code = await new Promise((resolve, reject) => {
    const child = spawn('bun', ['run', '--cwd', engineRoot, 'flow:claim', mode, config, folder, address, String(revision)],
      {env: {...env, PLANNING_JOPPA_CLAIM: ''}, detached: timeoutMs > 0, stdio: ['ignore', 'ignore', 'pipe']});
    // Stop the wrapper and the CLI together. Keep the original PID across Bun exit events.
    const group = {pid: child.pid};
    const stop = signal => {
      timedOut = true;
      try { signalGroup(group, signal); } catch (error) { reject(error); return; }
      timer = signal === 'SIGTERM' ? setTimeout(stop, 5000, 'SIGKILL') :
        setTimeout(() => reject(new Error(`Claim process did not close. Check ${file} before recovery`)), 5000);
    };
    if (timeoutMs) timer = setTimeout(stop, timeoutMs, 'SIGTERM');
    child.stderr.on('data', data => { errors = (errors + data).slice(-4096); });
    child.once('error', reject);
    child.once('close', resolve);
  }).finally(() => clearTimeout(timer));
  if (timedOut) {
    const message = `Selection claim ${mode} timed out after ${timeoutMs} ms. Check ${file}`;
    // The server can accept a claim before the CLI exits. No worker has started.
    if (mode === 'acquire' && fs.existsSync(file)) {
      const recovery = {...env, PLANNING_JOPPA_CLAIM: file, PLANNING_JOPPA_TIMEOUT_RELEASE: file};
      try { await selectionClaim('release', root, args, recovery, '', 0, timeoutMs); }
      catch (error) { throw new Error(`${message}. Recovery failed: ${error.message}`); }
    }
    throw new Error(message);
  }
  if (code !== 0) throw new Error(errors.trim() || `Selection claim ${mode} exited ${code}`);
  return mode === 'release' ? env : {...env, MEDULLA_RUN_DIR_NAME: name, PLANNING_JOPPA_CLAIM: file};
}

// A configured inline pass reads a private copy of the config bytes that the dispatcher selected with. The dispatcher
// can then reload the config for later selections while this pass runs (crew m_de7f065d). A changed file refuses the
// spawn (75), as the launch digest check does.
function inlineConfigSnapshot(root, args, env, mergeSelection) {
  const index = args.indexOf('--config') + 1, raw = fs.readFileSync(args[index]);
  if (createHash('sha256').update(raw).digest('hex') !== env.PLANNING_JOPPA_HANDOFF_DIGEST) return {refused: true};
  const folder = path.join(root, '.config-snapshots', randomUUID());
  return pinPlannerConfig(raw, folder, args, env, mergeSelection);
}

const signalGroup = (run, signal) => {
  if (!Number.isInteger(run.pid) || run.pid <= 0) return false;
  try { process.kill(-run.pid, signal); return true; }
  catch (error) {
    if (signal === 0 && error.code === 'EPERM') return true;
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
};

export class PlannerRuns {
  constructor(root, finished) {
    this.root = root;
    this.finished = finished;
    this.active = new Map();
    this.completed = [];
  }
  get size() { return [...this.active.values()].filter(run => alive(run.pid)).length; }
  get current() { return [...this.completed, ...this.active.values()]
    .filter(run => run.current).map(run => ({...run.current, pid: run.pid})); }
  async start(address, args, env, attemptKey = null, configured = false, metadata = {}) {
    if (this.stopping) throw new Error('Planner is stopping');
    const input = Number(env.PLANNING_JOPPA_INPUT ?? 0);
    if (!Number.isSafeInteger(input) || input < 0) throw new Error('Invalid worker input index');
    // Snapshot errors must reach the dispatcher before a claim or an attempt exists.
    const copy = args.includes('--config') ? inlineConfigSnapshot(this.root, args, env, metadata.mergeSelection) : null;
    const run = {id: randomUUID(), address, input, attemptKey, configured, current: null, child: null, error: null, slot: metadata.slot, config: metadata.config};
    this.active.set(run.id, run);
    let pending = '', buffered = '', ended = false, resolve;
    run.completion = new Promise(done => { resolve = done; });
    const finish = code => {
      if (ended) return;
      ended = true;
      run.code = code ?? 2;
      if (run.current) Object.assign(run.current, {ended: true, finishedAt: new Date().toISOString()});
      if (run.configSnapshot) fs.rmSync(run.configSnapshot, {force: true});
      this.active.delete(run.id);
      this.completed.push(run);
      this.completed = this.completed.slice(-30);
      this.finished(run);
      resolve(run.code);
    };
    const output = data => {
      const text = data.toString();
      if (run.current) fs.appendFileSync(path.join(run.current.folder, 'output.log'), text);
      else {
        buffered = (buffered + text).slice(-65536);
        pending += text;
        const lines = pending.split('\n');
        pending = lines.pop();
        for (const line of lines) {
          const folder = line.trim();
          const canonicalRoot = fs.existsSync(this.root) ? fs.realpathSync(this.root) : this.root;
          if ((folder.startsWith(this.root + path.sep) || folder.startsWith(canonicalRoot + path.sep)) && fs.existsSync(folder)) {
            run.current = {folder, ended: false, engine: run.engine};
            fs.appendFileSync(path.join(folder, 'output.log'), buffered);
            buffered = '';
            break;
          }
          if (line.startsWith('planning-joppa:')) run.error = line.trim();
        }
      }
    };
    try {
      if (copy) {
        if (copy.refused) { finish(75); return run; }
        run.configSnapshot = copy.file; args = copy.args; env = copy.env; run.engine = copy.engine;
        metadata.onPinned?.(attemptKey);
        if (configured) env = await selectionClaim('acquire', this.root, args, env, address, metadata.revision ?? 0);
        if (this.stopping) throw new Error('Planner stopped before worker startup');
      }
      run.child = spawn('sh', args, {stdio: ['ignore', 'pipe', 'pipe'], detached: true, env});
      // Bun can replace child.pid after exit. Keep the original process identity for cleanup.
      run.pid = run.child.pid;
      run.child.stdout.on('data', output);
      run.child.stderr.on('data', output);
      run.child.once('error', error => {
        run.error = error.message;
        run.release = selectionClaim('release', this.root, args, env).catch(release => { run.error += ': ' + release.message; });
      });
      run.child.once('close', async code => {
        await run.release;
        if (!run.current && env.PLANNING_JOPPA_CLAIM && !run.release) {
          try { await selectionClaim('release', this.root, args, env); }
          catch (error) { run.error = error.message; code = 2; }
        }
        finish(code);
      });
    } catch (error) {
      run.error = error.message;
      try { await selectionClaim('release', this.root, args, env); }
      catch (release) { run.error += ': ' + release.message; }
      finish(2);
    }
    return run;
  }

  stop(signal) {
    return this.stopping ??= Promise.all([...this.active.values()].map(async run => {
      let sent = false;
      if (run.configured && Number.isInteger(run.pid) && run.pid > 0) {
        // The flow launcher stops Medulla before it releases its claim.
        try { process.kill(run.pid, signal); sent = true; }
        catch (error) { if (error.code !== 'ESRCH') throw error; }
      } else sent = signalGroup(run, signal);
      if (sent) {
        // Allow 10 s for Medulla shutdown and 30 s for the guarded release.
        const deadline = Date.now() + (run.configured ? 45000 : 5000);
        while (signalGroup(run, 0) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
        signalGroup(run, 'SIGKILL');
      }
      await run.completion;
    }));
  }
}
