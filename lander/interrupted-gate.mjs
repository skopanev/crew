// A full gate can stop after the merge omitted some inputs. Keep the original delivery set.
import fs from 'node:fs';
import {guardedFullGate, imageHolds} from './gate-cause.mjs';
import path from 'node:path';
import {failedTestsByFile} from './failure-attribution.mjs';
import {createHash, randomUUID} from 'node:crypto';
import {read, require} from '../planning-joppa/common.mjs';
import {readLanderInput} from '../planning-joppa/lander-input.mjs';

const validRun = id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(id);
const interrupted = 'GATE_INTERRUPTED';

function holdFile(repo, heads) {
  const {folder, version} = repo.interruptedGateGuard;
  require(typeof version === 'string' && version.trim() === version && version &&
    path.isAbsolute(folder) && fs.lstatSync(folder).isDirectory() && repo.id && repo.targetBranch,
    'interruptedGateGuard needs a version, an existing absolute folder and a target branch');
  fs.accessSync(folder, fs.constants.W_OK | fs.constants.X_OK);
  require(heads.length && heads.every(head => typeof head === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head)),
    'Missing delivery head for the interrupted gate guard');
  const key = [repo.id, repo.targetBranch, version, [...new Set(heads)].sort()];
  return path.join(folder, createHash('sha256').update(JSON.stringify(key)).digest('hex') + '.json');
}

export function heldImageHeads(repo, base, git) {
  return imageHolds(repo, base, git, holdFile);
}

export function fullGate(state, repo, heads, candidate, git, run) {
  return guardedFullGate(state, repo, heads, candidate, git, holdFile, run);
}

export function gateHold(repo, heads) {
  if (repo?.interruptedGateGuard === undefined) return;
  try {
    const file = holdFile(repo, heads);
    const stat = fs.lstatSync(file, {throwIfNoEntry: false});
    if (!stat) return;
    require(stat.isFile(), 'Invalid gate record');
    const record = read(file);
    require(record.reason_code === interrupted && validRun(record.run_id), 'Invalid gate record');
    return interrupted + ' ' + record.run_id;
  } catch {
    // Refuse only this repository batch when its record cannot be checked.
    return 'GATE_GUARD_UNAVAILABLE';
  }
}

function deliveryHeads(repo, items) {
  return items.map(({document: {data}}) => {
    require(data.repository === repo.id && data.delivery?.target === repo.targetBranch &&
      data.delivery.head === data.commit, 'Delivery differs from the claimed repository, target or commit');
    return data.delivery.head;
  });
}

function fullInterruption(state, result) {
  const checked = result.checked;
  return result.pending === interrupted && checked?.infrastructure === interrupted && checked.passed === false &&
    !checked.preflight && !checked.skipped && checked.attempt && state.fullCheckCount > 0 &&
    state.fullCheckHistory?.some(row => row.attempt === checked.attempt && !row.preflight &&
      row.infrastructure === interrupted && row.passed === false);
}

function rememberInterruption(repo, heads, id) {
  require(validRun(id), 'Invalid interrupted run ID');
  const file = holdFile(repo, heads);
  try {
    fs.writeFileSync(file, JSON.stringify({reason_code: interrupted, run_id: id}) + '\n',
      {flag: 'wx', mode: 0o600, flush: true});
  } catch (error) {
    if (error.code !== 'EEXIST' || !gateHold(repo, heads)?.startsWith(interrupted + ' ')) throw error;
  }
  return gateHold(repo, heads);
}

// A saved claim or a target rebuild can bypass the queue. Check again before any gate.
export function guardedCandidate(state, repo, items, runId, check) {
  const heads = deliveryHeads(repo, items);
  const reason = gateHold(repo, heads);
  if (reason) return {accepted: [], deferred: [], failed: {}, pending: reason.split(' ')[0],
    checked: {passed: false, skipped: reason}};
  const result = check();
  if (fullInterruption(state, result)) rememberInterruption(repo, heads, runId);
  return result;
}

// Import only a closed run with a confirmed release and the complete original assignment.
export function importInterruption(config, repo, id) {
  require(validRun(id), 'Invalid run ID');
  const history = config.history_folder || config.runs_folder + '-history';
  const summary = read(path.join(history, id + '.json'));
  require(summary.run_id === id && summary.source === 'lander' && summary.workspace === config.workspace &&
    summary.server === config.url && summary.repository === repo.id && summary.target === repo.targetBranch &&
    summary.ended_at && summary.publication_confirmed === true && summary.reason_code === interrupted &&
    summary.landed_count === 0 && !summary.delivery?.head, 'Expected a closed interrupted batch');
  const run = path.join(config.runs_folder, id);
  let root = path.join(run, 'artifacts');
  if (!fs.existsSync(root) && config.retained_runs_folder) {
    const short = id.replace(/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-/, '');
    const kept = path.join(config.retained_runs_folder, short);
    require(read(path.join(kept, 'owner.json')).run === run, 'Retained evidence belongs to another run');
    root = path.join(kept, 'artifacts');
  } else {
    const result = read(path.join(root, 'result.json'));
    require(result.reason_code === interrupted && result.claim_released === true && !result.needs_recovery,
      'Expected a confirmed release');
  }
  const state = read(path.join(root, 'lander.json'));
  require(state.repository === repo.id && state.target === repo.targetBranch && fullInterruption(state, state),
    'Expected a full gate interruption');
  const {assignment} = readLanderInput(root) ?? {};
  const items = assignment?.items ?? [assignment?.selected];
  require(assignment?.workspace === config.workspace && items.length === summary.batch_size &&
    JSON.stringify(items.map(item => item.address)) === JSON.stringify(summary.tasks), 'Incomplete assignment');
  return rememberInterruption(repo, deliveryHeads(repo, items), id);
}

// The failed cases require a local probe. They never identify a defective branch.
function probeFile(repo, head) {
  return holdFile(repo, [head]) + '.probe';
}

export function pendingCases(repo, heads, base, log = false) {
  const cases = [], runs = new Set(), saved = new Set();
  if (repo.interruptedGateGuard !== undefined) for (const head of new Set(heads)) {
    const file = probeFile(repo, head);
    const stat = fs.lstatSync(file, {throwIfNoEntry: false});
    if (!stat) continue;
    require(stat.isFile(), 'Invalid probe file');
    const {base: target, rows, run_id: runId, heads: recorded} = read(file);
    require(typeof target === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(target), 'Invalid probe base');
    require(Array.isArray(rows) && rows.length && rows.every(row => row?.outcome === 'fail' &&
      failedTestsByFile([row]).has(row.file)), 'Invalid probe cases');
    if (!base || target === base) {
      cases.push(...rows);
      if (validRun(runId)) runs.add(runId);
      for (const item of Array.isArray(recorded) && recorded.length ? recorded : [head]) saved.add(item);
    }
  }
  const result = failedTestsByFile(cases);
  if (log && result.size) {
    const current = [...new Set(heads)], currentSet = new Set(current);
    const matched = current.filter(item => saved.has(item));
    const added = current.filter(item => !saved.has(item));
    const removed = [...saved].filter(item => !currentSet.has(item));
    const list = items => items.map(item => item.slice(0, 8)).join(',') || 'none';
    console.error(`PROBE_HIT: runs=${[...runs].join(',') || 'unknown'} matched=${matched.length}(${list(matched)}) ` +
      `added=${added.length}(${list(added)}) removed=${removed.length}(${list(removed)})`);
  }
  return result;
}

export function rememberDiagnosis(state, repo, heads, failures, git) {
  const entry = (ref, file) => git(state.checkout, '--literal-pathspecs', 'ls-tree', ref, '--', file);
  const existing = new Set([...failures.keys()].filter(file => entry(state.base, file)));
  const batchHeads = [...new Set(heads)].sort();
  const runId = validRun(process.env.MEDULLA_RUN_ID) ? process.env.MEDULLA_RUN_ID : null;
  for (const head of batchHeads) {
    // A branch without a new test file cannot reproduce those cases on the original target.
    const cases = pendingCases(repo, [head], state.base);
    for (const [file, names] of failures) {
      if (!existing.has(file) && !entry(head, file)) continue;
      const target = cases.get(file) ?? cases.set(file, new Set()).get(file);
      for (const test of names) target.add(test);
    }
    if (!cases.size) continue;
    const rows = [...cases].flatMap(([file, names]) => [...names].map(test => ({file, test, outcome: 'fail'})));
    const payload = {base: state.base, ...(runId ? {run_id: runId} : {}), heads: batchHeads, rows};
    const file = probeFile(repo, head), temp = file + '.' + randomUUID();
    try {
      fs.writeFileSync(temp, JSON.stringify(payload) + '\n', {flag: 'wx', mode: 0o600, flush: true});
      fs.renameSync(temp, file);
    } finally { fs.rmSync(temp, {force: true}); }
  }
}
