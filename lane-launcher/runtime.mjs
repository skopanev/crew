import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';

export function save(file, value) {
  const temp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', {mode: 0o600});
  fs.renameSync(temp, file);
}
export const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
export function readRun(file) {
  const run = read(file);
  // Read existing history. New runs keep their state in one file.
  for (const field of ['worker', 'result']) {
    const previous = path.join(path.dirname(file), `${field}.json`);
    if (!run[field] && fs.existsSync(previous)) run[field] = read(previous);
  }
  return run;
}
export const alive = pid => {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
};
export const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
export function command(bin, args) {
  return execFileSync(bin, args, {encoding: 'utf8', timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']}).trim();
}
export function herdr(config, args) {
  const output = command(config.herdr, args);
  // Herdr's pane run/close acknowledge success through exit status and may
  // produce no stdout. Commands that return pane IDs/lists must return JSON.
  if (!output && args[0] === 'pane' && ['run', 'close'].includes(args[1])) return;
  if (!output) throw new Error(`Herdr returned no JSON for ${args.slice(0, 2).join(' ')}`);
  let reply;
  try { reply = JSON.parse(output); }
  catch { throw new Error(`Herdr returned invalid JSON for ${args.slice(0, 2).join(' ')}`); }
  if (reply.error || reply.ok === false) throw new Error(`Herdr refused ${args.slice(0, 2).join(' ')}`);
  return reply.result;
}
export function laneArgs(config, ticket) {
  return ['--ticket-id', ticket, '--project', config.workspace, '--source-root', config.sourceRoot,
    '--dispatcher-id', config.id,
    '--image', config.image,
    ...(config.prompt_rules ? ['--var', 'DOLBER_PROMPT_RULES=' + JSON.stringify(config.prompt_rules)] : []),
    ...Object.entries(config.vars || {}).flatMap(([key, value]) => ['--var', key + '=' + value]),
    ...Object.entries(config.env || {}).flatMap(([key, value]) => ['--var', key + '=' + value]),
    ...(config.dockerEngine ? ['--docker-engine'] : []),
    '--cbm-mcp-command', config.cbmMcpCommand, '--cbm-cache-dir', config.cbmCacheDir,
    '--test-command', JSON.stringify(config.testCommand || []),
    '--gate-timeout', String(config.gateTimeoutSeconds ?? 900),
    ...(config.coderTimeoutSeconds != null ? ['--coder-timeout', String(config.coderTimeoutSeconds)] : []),
    '--ssh-dir', config.sshDir,
    ...(config.sharedLockDir ? ['--shared-lock-dir', config.sharedLockDir] : []),
    ...config.readOnlyRepos.flatMap(repo => ['--mount-ro', repo]),
    ...(config.readWriteDirs || []).flatMap(dir => ['--mount-rw', dir]),
    ...(config.reviewCommands || []).flatMap(check => ['--review-command', check]),
    ...config.gateCommands.flatMap(check => ['--gate-command', check])];
}
export function validateWritableDirs(config, ticket) {
  if (config.sharedLockDir != null && (typeof config.sharedLockDir !== 'string' || !config.sharedLockDir)) {
    throw new Error('sharedLockDir must be an existing absolute directory');
  }
  if (!config.readWriteDirs?.length && !config.sharedLockDir) return;
  const protectedDirs = [config.sourceRoot, config.sshDir, config.cbmCacheDir,
    ...(config.readOnlyRepos || [])].filter(Boolean).map(dir => fs.realpathSync(dir));
  const names = new Set([config.sourceRoot, config.sshDir, ...(config.readOnlyRepos || [])]
    .filter(Boolean).map(dir => path.basename(fs.realpathSync(dir))));
  if (ticket) names.add(ticket);
  const inside = (a, b) => {
    const relative = path.relative(b, a);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
  };
  for (const folder of config.readWriteDirs || []) {
    const dir = fs.realpathSync(folder);
    if (protectedDirs.some(other => inside(dir, other) || inside(other, dir))) {
      throw new Error(`Writable directory overlaps a protected directory: ${folder}`);
    }
    const name = path.basename(dir);
    if (names.has(name)) throw new Error(`Writable mount name is already in use: ${name}`);
    names.add(name);
    protectedDirs.push(dir);
  }
  if (config.sharedLockDir) {
    const folder = config.sharedLockDir;
    if (typeof folder !== 'string' || !path.isAbsolute(folder) || !fs.statSync(folder).isDirectory()) {
      throw new Error('sharedLockDir must be an existing absolute directory');
    }
    const dir = fs.realpathSync(folder), root = fs.realpathSync(config.sourceRoot);
    // The mount name must match the lock path above the lane checkout.
    if (path.dirname(dir) !== root || protectedDirs.slice(1).some(other => inside(dir, other) || inside(other, dir)) ||
        fs.existsSync(path.join(dir, '.git')) || ['.git', '.worktrees'].includes(path.basename(dir))) {
      throw new Error(`Shared lock directory must be a direct child of sourceRoot outside protected directories: ${folder}`);
    }
    if (names.has(path.basename(dir))) throw new Error(`Writable mount name is already in use: ${path.basename(dir)}`);
  }
}
export function runDirectories(stateDir, {allowRemoved = false} = {}) {
  const root = path.join(stateDir, 'runs');
  let names;
  try { names = fs.readdirSync(root); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  // Hidden entries belong to services, not runs. They can disappear before stat.
  return names.filter(name => !name.startsWith('.')).map(name => path.join(root, name))
    .filter(dir => fs.statSync(dir, {throwIfNoEntry: !allowRemoved})?.isDirectory());
}

// Retention can remove completed runs between a directory listing and a reader's next call.
export const liveRunDirectories = stateDir => runDirectories(stateDir, {allowRemoved: true});

export function activeCount(config, containers) {
  return laneActivity(config, containers).active;
}

export function workerOwnsRun(worker, stateFile) {
  if (!alive(worker?.pid)) return false;
  try { return command('ps', ['-ww', '-p', String(worker.pid), '-o', 'command=']).includes(stateFile); }
  catch (error) { if (error.status !== 1) throw error; return false; }
}

export function laneActivity(config, containers) {
  let active = containers.length, pending;
  for (const dir of liveRunDirectories(config.stateDir)) {
    const stateFile = path.join(dir, 'launch.json');
    const observedAt = Date.now();
    let run;
    try { run = read(stateFile); }
    catch (error) { if (error instanceof SyntaxError || error.code === 'ENOENT') continue; throw error; }
    if (containers.some(container => container.runFolder === run.runFolder)) continue;
    // A worker must save its PID before this deadline to proceed.
    if (!run.worker && !run.result && observedAt < run.workerStartDeadline) {
      pending = run.task;
      active++;
      continue;
    }
    if (!workerOwnsRun(run.worker, stateFile)) continue;
    active++;
    // A slow worker can still take its Task after the dispatcher stops waiting.
    if (!run.result && !run.releaseConfirmed && (run.releaseRequest || run.claim?.claimed !== true))
      pending = run.task ?? run.ticket;
  }
  return {active, pending};
}
