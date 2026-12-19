// Only a fresh, released check can authorize a return. Queue hints have no write authority.
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {isDeepStrictEqual as equal} from 'node:util';
import {hash} from '../lane/bin/gate-files.mjs';
import {FLOW_OPERATION_MS, read, require} from '../planning-joppa/common.mjs';
import {fileRefusals} from './file-refusals.mjs';

function savedRevision(record, config, task, revision, assignee) {
  const operations = record.arguments.operations, results = record.result.results;
  require(record.tool === 'joppa_batch' && record.status === 'confirmed' && record.server === config.url &&
    record.arguments.workspace === config.workspace && operations.length === results.length, 'Unconfirmed planning batch');
  const indices = operations.flatMap(({command}, i) =>
    command.op === 'save_object' && command.kind + ':' + command.id === task ? [i] : []);
  const [index] = indices;
  const command = operations[index]?.command, result = results[index];
  require(indices.length === 1 && command.revision === revision && equal(command.data, {assignee}) &&
    result.command.op === 'save_object' && result.object.address === task && result.object.revision === revision + 1,
  'Claim or release revision differs');
  return result.object;
}

// Both CLI calls share the original deadline. The connector needs five seconds to close.
function remaining(budget) {
  budget.signal.throwIfAborted();
  const ms = Math.floor(budget.deadline - performance.now());
  require(ms > 5000, 'Insufficient time for the dispatcher and connector cleanup');
  return ms;
}

async function repair(budget, engine, file, run, task, ...mode) {
  const {signal} = budget;
  const seconds = remaining(budget) / 1000;
  const child = spawn('bun', ['run', '--cwd', engine, 'repair:group', file, run, task, ...mode], {
    detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: {...process.env, GIT_TERMINAL_PROMPT: '0', MEDULLA_TIMEOUT_S: String(seconds)}
  });
  const pid = child.pid;
  if (pid && mode[0] === '--apply') budget.started = true;
  let timer, failure, forced = false, stderr = '', length = 0;
  const chunks = [];
  const kill = name => {
    if (!pid) return;
    try { process.kill(-pid, name); }
    catch (error) { if (error.code !== 'ESRCH') console.error('Size return cleanup failed', error.code); }
  };
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, name) => resolve({code, name}));
    const stop = error => {
      if (failure) return;
      failure = error;
      kill('SIGTERM');
      timer = setTimeout(() => {
        forced = true;
        kill('SIGKILL');
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        reject(error);
      }, 1000);
    };
    budget.stop = () => stop(signal.reason);
    signal.addEventListener('abort', budget.stop, {once: true});
    child.stdout?.on('data', chunk => {
      length += chunk.length;
      if (length > 1024 * 1024) stop(new Error('Dispatcher output exceeds one MiB'));
      else chunks.push(chunk);
    });
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-500); });
    if (signal.aborted) budget.stop();
  });
  try {
    const {code, name} = await exit;
    if (failure) throw failure;
    require(code === 0 && !name, 'repair:group ' + mode[0] + ' failed: ' + (name || stderr.trim() || code));
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', budget.stop);
    if (failure && !forced) kill('SIGKILL');
  }
}

// Wait for all interrupted returns to save their warnings before restoring default signal handling.
const active = new Set();
let interrupted;
const handlers = ['SIGTERM', 'SIGHUP', 'SIGINT'].map(name => [name, () => {
  if (process.listenerCount(name) === 1) interrupted ??= name;
  for (const controller of active) controller.abort(new Error('Size return interrupted'));
}]);

export async function returnReleasedSize(file, config, folder, report) {
  const controller = new AbortController();
  const inherited = Number(process.env.MEDULLA_TIMEOUT_S || FLOW_OPERATION_MS / 1000);
  require(Number.isFinite(inherited) && inherited > 0, 'Invalid inherited timeout');
  const ms = Math.min(FLOW_OPERATION_MS, inherited * 1000);
  const budget = {deadline: performance.now() + ms, signal: controller.signal};
  const timer = setTimeout(() => controller.abort(new Error('Size return deadline expired')), ms);
  if (!active.size) for (const [name, handler] of handlers) process.on(name, handler);
  active.add(controller);
  try {
    return await checkedReturn(file, config, folder, budget);
  } catch (error) {
    if (budget.recorded) {
      const {task, run, request} = budget.pending;
      error.sizeReturnIssue = budget.started ? {task, revision: run, code: 'SIZE_RETURN_UNCONFIRMED',
        message: 'Apply may have succeeded. Automatic retry is blocked. Check ' + task + ' and ' + request + ' in run ' + run + '.'} :
        {task, revision: run, code: 'SIZE_RETURN_NOT_STARTED',
          message: 'Apply did not start. The request prevents automatic retry. Check ' + request + ' in run ' + run + '.'};
      if (report) await report(error.sizeReturnIssue);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    active.delete(controller);
    if (!active.size) {
      for (const [name, handler] of handlers) process.off(name, handler);
      const signal = interrupted;
      interrupted = undefined;
      if (signal && !process.listenerCount(signal)) process.kill(process.pid, signal);
    }
  }
}

async function checkedReturn(file, config, folder, budgetTime) {
  const run = path.basename(folder), root = path.join(folder, 'artifacts');
  const request = path.join(root, 'size-return-request.json');
  const confirmation = path.join(root, 'size-return.json');
  if (fs.existsSync(request) || fs.existsSync(confirmation)) return;
  const inputs = new Map();
  const capture = filename => {
    const bytes = fs.readFileSync(filename);
    inputs.set(filename, hash(bytes));
    return JSON.parse(bytes);
  };
  const load = name => capture(path.join(root, name + '.json'));
  const state = load('lander'), proof = state.checked?.prepushFailure, result = load('result');
  const repo = config.repositories?.find(item => item.id === state.repository);
  const policy = repo?.prepushFailure;
  if (!config.retain_failed_delivery || !config.repair_budget || policy?.version !== 'max-lines-1' ||
      policy.exitCode !== 2 || policy.early?.phase !== 'early-max-lines' ||
      policy.early.marker !== 'LANDER_EARLY_MAX_LINES_FAILED' || proof?.early !== true ||
      state.pending !== 'PREPUSH_FAILED' || result.reason_code !== state.pending) return;
  require(path.join(config.runs_folder, run) === folder && fs.realpathSync(folder) === folder &&
    result.status === 'blocked' && result.claim_released === true && result.needs_recovery === false &&
    result.release_pending === false && result.claim_resolution?.method === 'observed_no_owned_claims' &&
    result.claim_resolution.run === run && !state.landed && !state.accepted?.length && !state.checked.passed &&
    proof.base === state.base && proof.version === policy.version && proof.exitCode === policy.exitCode &&
    repo.targetBranch === state.target && /^[a-f0-9]{64}$/.test(proof.receiptHash), 'Expected the original released size refusal');

  const snapshot = capture(file);
  require(['workspace', 'url', 'runs_folder', 'repositories', 'repair_budget', 'retain_failed_delivery', 'vars']
    .every(key => equal(snapshot[key], config[key])), 'The workflow configuration changed');
  const settings = capture(config.repair_budget), {engine, repairDelivery: budget} = settings;
  require(path.isAbsolute(engine) && fs.realpathSync(engine) === engine && budget.runsFolder === config.runs_folder,
    'The dispatcher must pin a repair engine for these runs');
  require(read(path.join(engine, 'package.json')).scripts?.['repair:group'], 'No pinned group return command');
  const evidence = path.join(budget.historyFolder || budget.runsFolder + '-history', 'group-returns', proof.receiptHash);
  if (fs.existsSync(evidence)) return;
  require(state.failed && typeof state.failed === 'object' && !Array.isArray(state.failed), 'Missing failure map');
  const pins = state.pins.filter(pin => !state.failed[pin.address] && !state.deferred?.some(d => d.address === pin.address));
  const heads = pins.map(pin => pin.head);
  require(equal(heads.toSorted(), proof.heads) && new Set(heads).size === heads.length, 'Ambiguous checked heads');
  const rows = await fileRefusals(repo, [proof], budgetTime.signal, {requireAll: true})(state.base, heads);
  const head = rows[0]?.contributors[0];
  require(head && rows.every(row => equal(row.contributors, [head])), 'No single verified contributor');
  const pin = pins.find(item => item.head === head), task = pin.address;
  const input = load('input'), item = input.items.find(node => node.address === task);
  const revision = item.current_revision, owner = item.document.data.assignee;
  require(state.pins.filter(p => p.address === task || p.branch === pin.branch || p.head === head).length === 1 &&
    input.items.filter(n => n.address === task || n.document.data.delivery?.branch === pin.branch ||
      n.document.data.delivery?.head === head).length === 1 &&
    input.workspace === config.workspace && item.kind === 'task' && input.claim_revisions[task] === revision &&
    Number.isSafeInteger(revision) && revision > 1 && owner?.startsWith('crew-planning:') && owner.endsWith(':' + run),
  'Expected the original exclusive Task claim');
  const claim = savedRevision(load('claim'), config, task, revision - 1, owner);
  const release = savedRevision(load('publication'), config, task, revision, null);
  require(release.revision === result.item_revisions[task] && Number.isSafeInteger(release.parent_revision) &&
    release.parent_revision === claim.parent_revision, 'Task or parent changed during release');

  // Use the dispatcher's own proof, cache, contract, budget, Tester and remote checks on both passes.
  const preview = await repair(budgetTime, engine, file, run, task, '--dry-run');
  const {plan, digest} = preview;
  require(preview.dryRun === true && preview.pinned === true && digest === hash(JSON.stringify(plan)) &&
    plan.task === task && plan.run === run && plan.workspace === config.workspace && plan.server === config.url &&
    plan.revision === release.revision && equal(plan.guards, [[task, release.revision], [item.document.parent, release.parent_revision]]) &&
    equal(plan.pins, [pin]) && equal(plan.checkedPins, pins) && equal(plan.sizeRefusal, rows) &&
    plan.base === state.base && plan.target === state.target && equal(plan.proof, proof) &&
    equal(plan.delivery, item.document.data.delivery) && plan.delivery.head === head &&
    plan.configHash === inputs.get(config.repair_budget) && plan.landerHash === inputs.get(file) &&
    [...inputs].every(([filename, checksum]) => hash(fs.readFileSync(filename)) === checksum),
  'The pinned preview differs from the original release');

  // A crash or lost response leaves the request for inspection. Never submit it a second time.
  const id = 'group-return-' + digest;
  const pending = {run, task, head, base: state.base, revision: release.revision, digest, request: id, evidence};
  if (fs.existsSync(evidence)) return;
  remaining(budgetTime);
  budgetTime.pending = pending;
  try { fs.writeFileSync(request, JSON.stringify(pending), {mode: 0o600, flag: 'wx', flush: true}); }
  catch (error) { if (error.code === 'EEXIST') return; throw error; }
  budgetTime.recorded = true;
  const saved = await repair(budgetTime, engine, file, run, task, '--apply', digest);
  require(saved.task === task && saved.revision === release.revision + 1 && saved.digest === digest &&
    saved.request === id && saved.evidence === evidence, 'Inspect the size return receipt before any retry');
  fs.writeFileSync(confirmation, JSON.stringify(saved), {mode: 0o600, flag: 'wx'});
  console.log('Confirmed size return', task, saved.revision, digest);
  return saved;
}
