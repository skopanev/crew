import {confirmRemaining, finishRemaining} from './batch-continuation.mjs';
import {checkClock, checkEnd} from './check-clock.mjs';
import {guardedCandidate} from './interrupted-gate.mjs';
import {branchReturn} from './branch-return.mjs';
import {confirmConflicts} from './merge-units.mjs';
import {reviewNote} from './failure-review.mjs';
import fs from 'node:fs';
import {retainEvidence, releaseEvidence} from './evidence.mjs';
import {checkoutRemovable} from './checkout-retention.mjs';
export {retainEvidence, releaseEvidence} from './evidence.mjs';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {digest, hash} from '../lane/bin/gate-files.mjs';
import {doneTaskStage} from '../lane-launcher/joppa-nodes.mjs';
import {recordHistory} from '../planning-joppa/run-history.mjs';
import {taskTests} from './task-tests.mjs';
import {settings as landerSettings} from './settings.mjs';
import {read, write, require, git, ancestor, remoteHeads, targetHead, create, merge, pin, candidate,
  environment, cleanup, tooling} from './git.mjs';
const root = path.join(process.env.MEDULLA_RUN_DIR, 'artifacts');
const stateFile = path.join(root, 'lander.json');
const signal = (code, message) => console.log('<signal:' + code + '>' + message + '</signal:' + code + '>');
const config = () => read(process.env.PLANNING_JOPPA_CONFIG), settings = () => landerSettings(root);
const repository = state => config().repositories.find(repo => repo.id === state.repository);
const saveHistory = (finished = false) => recordHistory(config(), process.env.MEDULLA_RUN_DIR, {finished});
function output(state, landed = []) {
  const {value, assignment, items, failedData, budget, repo} = settings(), operations = [];
  if (confirmConflicts(state, remoteHeads, {repo, items, create, merge, cleanup})) write(stateFile, state);
  try {
    retainEvidence(value, state, items, root);
    for (const item of landed) {
      releaseEvidence(value.retained_runs_folder, item.address);
      releaseEvidence(path.join(config().history_folder || config().runs_folder + '-history', 'evidence'), item.address);
    }
  } catch (error) { console.error('lander: evidence not kept: ' + error.message); }
  const done = new Set(landed.map(item => item.address));
  const compiler = state.checked?.compilerFailure;
  const compilerNote = compiler ? ' Compiler: ' + compiler.diagnostics[0].message +
    '. Diagnostic file owners: ' + ((compiler.owners || []).map(owner => owner.branch).join(', ') || 'unresolved') : '';
  const deferred = new Set((state.deferred || []).filter(item => ['MIGRATION_BATCH_LIMIT', 'BATCH_INTERACTION'].includes(item.reason)).map(item => item.address));
  for (const item of items) {
    const address = item.address, reason = state.failed[address] || state.pending || 'NOT_LANDED';
    if (deferred.has(address) || reason === 'PREPUSH_FAILED' || state.review && state.checked?.repeatedTree && !state.failed[address]) continue;
    const branchCheck = (state.branchChecks || []).findLast(check => !check.passed && check.tasks.includes(address));
    const incomplete = state.incompleteChecks?.findLast(proof => proof.tasks.includes(address));
    const exhausted = budget && item.document.data[budget.field]?.count >= budget.max_attempts;
    if (done.has(address)) {
      operations.push({command: {op: 'save_object', kind: item.kind, id: address.slice(address.indexOf(':') + 1),
        revision: assignment.claim_revisions[address], data: {stage: doneTaskStage(value, assignment.schema, item)},
        reason: 'Checked target ancestry confirms completed work.'}});
      operations.push({command: {op: 'archive_object', target: address,
        revision: assignment.claim_revisions[address], reason: 'Checked head ' + item.document.data.commit +
          ' is in target ancestry. Tested candidate: ' + state.checked.commit}});
      continue;
    }
    if (state.failed[address] && !['BRANCH_MOVED', 'BRANCH_UNAVAILABLE'].includes(state.failed[address]) &&
        (!budget || failedData.tags || state.pins.some(pin => pin.address === address)))
      operations.push(branchReturn(item, assignment.claim_revisions[address], reason, value, failedData));
    operations.push({command: {op: 'note', target: address,
      id: 'lander-' + process.env.MEDULLA_RUN_ID + '-' + hash(address).slice(0, 12),
      text: reason + '. Original branch retained.' + compilerNote.slice(0, 1000) + (state.failed[address] && exhausted ?
        ` Repair budget exhausted. Owner review required. Field: ${budget.field}; count: ${item.document.data[budget.field].count}.` : '') + ' Run: ' + process.env.MEDULLA_RUN_ID +
        '. Evidence: ' + path.join(root, 'checks') + reviewNote(state, address) +
        (reason === 'BRANCH_GATE_FAIL' && branchCheck?.failedTests?.length ? '. Failed test: ' + branchCheck.failedTests[0] : '') +
        (reason === 'BRANCH_INCOMPLETE' && incomplete ? '. Missing case evidence: ' + incomplete.files.join(', ').slice(0, 1000) : '') +
        (branchCheck ? '. Branch log: ' + path.join(branchCheck.attempt, 'output.log') : '')}});
  }
  finishRemaining(value, state, done);
  const complete = done.size === items.length, partial = done.size > 0 && !complete && !state.pending &&
    items.every(item => done.has(item.address) || state.failed[item.address] || deferred.has(item.address));
  const reason = complete ? 'All claimed heads are in the checked target ancestry.' :
    String(done.size) + ' of ' + items.length + ' heads landed. ' + (state.pending || (Object.keys(state.failed).length ? 'Excluded branches require review.' : 'Deferred branches remain pending.'));
  write(path.join(root, value.publication.file), {operations, outcome: {status: complete ? 'published' : 'blocked',
    reason_code: complete ? 'LANDED' : partial ? 'PARTIAL_LANDING' : state.pending || 'NOT_LANDED',
    reason: (reason + compilerNote).slice(0, 2000)}});
}
function select(state, repo) {
  const check = () => candidate(state, repo, state.continuation?.items ?? state.pins.filter(item => !state.proven?.includes(item.address)), root);
  const selected = repo.interruptedGateGuard === undefined ? check() :
    guardedCandidate(state, repo, settings().items, path.basename(process.env.MEDULLA_RUN_DIR), check);
  const deferred = new Map([...(state.deferred || []), ...selected.deferred].map(item => [item.address, item]));
  confirmRemaining(state, selected);
  const pinned = new Set(state.pins.map(item => item.address));
  const refused = Object.entries(state.failed || {}).filter(([address]) => !pinned.has(address) || state.continuation?.excluded.includes(address) || state.proven?.includes(address));
  Object.assign(state, selected, {failed: {...Object.fromEntries(refused), ...selected.failed}, deferred:[...deferred.values()]});
  state.pins = state.pins.filter(item => !deferred.has(item.address));
}
function build() {
  const started = Date.now(), {repo, items, assignment, value} = settings(), clock = checkClock(repo, started, Number(process.env.MEDULLA_TIMEOUT_S));
  const state = {...create(repo, process.env.WORKTREE_ROOT, process.env.MEDULLA_RUN_ID),
    repository: repo.id, pins: [], failed: {}, rebuilds: 0, selection: value.mergeSelection?.repository === repo.id ? value.mergeSelection : undefined,
    ...clock, continuation:assignment.continuation, requiredCases:assignment.continuation?.required};
  write(stateFile, state); saveHistory();
  state.base = targetHead(state);
  for (const [index, item] of items.entries()) {
    try {
      let valid = false;
      try { valid = Boolean(taskTests(item)); } catch {}
      if (!valid) { state.failed[item.address] = 'MISSING_TASK_IMPLEMENTS'; continue; }
      state.pins.push(pin(state, item, index));
    }
    catch (error) {
      // A bad Task leaves the batch with a note. The other Tasks still land.
      const code = /^(BRANCH_MOVED|BRANCH_UNAVAILABLE):/.test(error.message) ? error.message.split(':')[0] :
        error.message.startsWith('Task has no matching checked branch head') ? 'NO_CHECKED_HEAD' : null;
      if (!code) throw error;
      state.failed[item.address] = code;
    }
  }
  if (assignment.continuation && state.pins.length !== items.length) state.pending = 'CONTINUATION_CHANGED';
  if (!state.pins.length || state.pending) {
    state.pending ??= Object.values(state.failed)[0];
    write(stateFile,state); output(state); signal('REPORT','No claimed branch can land.'); return;
  }
  select(state, repo);
  write(stateFile, state);
  if (state.pending || !state.accepted.length) { output(state); signal('REPORT', state.pending || 'No branch can land.'); }
  else signal('BUILT', 'Combined candidate passed the full configured gates.');
}
function push() {
  const state = read(stateFile), repo = repository(state);
  delete state.hookProof;
  for (let pass = 0; pass < 2; pass++) {
    const now = targetHead(state), pending = state.pins.filter(item => !ancestor(state.checkout, item.head, now));
    const heads = remoteHeads(state.checkout, pending.map(item => item.branch));
    const moved = pending.filter(item => heads.get('refs/heads/' + item.branch) !== item.head);
    const rebuild = now !== state.base || moved.length || pass;
    if (moved.length) {
      for (const item of moved) state.failed[item.address] = 'BRANCH_MOVED';
      state.pending = 'BRANCH_MOVED';
      write(stateFile,state); output(state); signal('REPORT','A claimed branch changed. No branch landed.'); return;
    }
    if (rebuild) {
      if (state.rebuilds >= 1) {
        state.pending = 'TARGET_MOVED_AGAIN'; write(stateFile, state); output(state); signal('REPORT', state.pending); return;
      }
      state.rebuilds++;
      state.base = now;
      select(state, repo);
    }
    write(stateFile, state);
    if (state.pending || !state.accepted.length) { output(state); signal('REPORT', state.pending || 'No branch can land.'); return; }
    // A rebuilt candidate needs a new input fence, not an old approval.
    require(spawnSync('bun', ['run', '--cwd', tooling, 'flow', 'verify'], {stdio: 'inherit'}).status === 0,
      'Claimed inputs changed before target publication');
    require(state.checked?.passed === true || Boolean(repo.noNewRed && state.checked?.tolerated),
      'The push needs a candidate that passed the full configured gates or added no failure on a red target');
    git(state.checkout, 'reset', '--hard', state.checked.commit);
    if (!state.checked.passed) {
      const {attempt, receipt, baseline} = state.checked;
      write(path.join(attempt, 'artifacts/gates/no-new-red.json'), {candidate: receipt,
        candidate_sha256: digest(receipt), baseline, baseline_sha256: digest(baseline)});
    }
    // The workspace schema can change while the gates run. The completion policy must hold before a commit goes to the target.
    settings();
    const pushBudget = (repo.prepushTimeoutSeconds || repo.gateTimeoutSeconds || 900) * 1000;
    if (repo.prepushTimeoutSeconds && checkEnd(state) && checkEnd(state) - Date.now() < pushBudget + 30000) {
      state.pending = 'PUBLISH_BUDGET_LOW'; state.checked.retainCheckout = true;
      write(stateFile, state); output(state); signal('REPORT', state.pending); return;
    }
    // land.sh verifies this gate pointer before pushing. Keep its digest across cleanup.
    let pointer;
    if (state.checked.passed === true) {
      try { pointer = read(path.join(state.checked.attempt, 'artifacts/gates/current.json')); }
      catch (error) { console.error('afterLanded: ' + error.message); }
    }
    const log = fs.openSync(path.join(root, 'push-' + pass + '.log'), 'a');
    let result;
    try { result = spawnSync('bash', [path.join(tooling, 'lane/bin/land.sh'), state.target],
      {cwd: state.checkout, env: environment(state, repo, state.checked.attempt), timeout: pushBudget,
        stdio: ['ignore', log, log]}); }
    finally { fs.closeSync(log); }
    const after = targetHead(state);
    if (ancestor(state.checkout, state.checked.commit, after)) {
      const landed = state.accepted.filter(item => ancestor(state.checkout, item.head, after));
      state.landed = after; state.landed_at = new Date().toISOString();
      if (result.status === 0 && !result.error && landed.length && after !== state.base &&
          pointer?.receipt === state.checked.receipt && pointer?.sha256) {
        try {
          const tree = git(state.checkout, 'rev-parse', after + '^{tree}');
          if (tree === state.checked.tree) state.hookProof = {target: state.target, commit: after, tree,
            sha256: pointer.sha256, tasks: landed.map(item => item.address)};
        } catch (error) { console.error('afterLanded: ' + error.message); }
      }
      write(stateFile, state); output(state, landed); signal('REPORT', 'Target ancestry confirmed.'); return;
    }
    if (after === state.base || pass === 1) {
      state.pending = result.status === 0 ? 'TARGET_UNCONFIRMED' : 'PUSH_FAILED';
      write(stateFile, state); output(state); signal('REPORT', state.pending); return;
    }
  }
}
function afterLanded(repo, state, result) {
  const {checked, landed, hookProof: proof} = state;
  const full = result.status === 'published' && result.reason_code === 'LANDED';
  const partial = result.status === 'blocked' && result.reason_code === 'PARTIAL_LANDING';
  if (!(full || partial) || result.needs_recovery || checked?.passed !== true) return;
  const publication = read(path.join(root, 'publication.json'));
  if (publication.status !== 'confirmed' || !publication.arguments.operations.some(({command}) =>
    command.op === 'archive_object' && proof.tasks.includes(command.target))) return;
  const bytes = fs.readFileSync(checked.receipt), receipt = JSON.parse(bytes);
  require(proof.target === repo.targetBranch && proof.target === state.target && proof.commit === landed &&
    proof.tree === checked.tree && proof.tree === receipt.tree && proof.sha256 === hash(bytes) &&
    receipt.base === checked.commit && receipt.repository === repo.path && receipt.run === fs.realpathSync(checked.attempt) &&
    receipt.passed === true && receipt.unchanged === true && receipt.execution_finished === true,
  'The landing does not match the verified gate receipt');
  // Exclusive creation reserves one callback per run, even across concurrent cleanup attempts.
  let log;
  try { log = fs.openSync(path.join(root, 'after-landed.log'), 'wx', 0o600); }
  catch (error) { if (error.code === 'EEXIST') return; throw error; }
  try {
    const child = spawn(repo.afterLanded[0], [...repo.afterLanded.slice(1), repo.path, landed,
      checked.receipt, proof.sha256], {cwd: root, detached: true, stdio: ['ignore', log, log]});
    child.on('error', error => console.error('afterLanded: ' + error.message));
    child.unref();
  } finally { fs.closeSync(log); }
}
function main(command) {
  if (command === 'build') build();
  else if (command === 'push') push();
  else if (command === 'cleanup') {
    const state = fs.existsSync(stateFile) ? read(stateFile) : null;
    const repo = state ? repository(state) : null;
    saveHistory(true);
    const resultFile = path.join(root, 'result.json');
    const result = fs.existsSync(resultFile) ? read(resultFile) : null;
    const released = result?.claim_released === true;
    if (state?.checked?.retainCheckout && released) {
      try {
        if (checkoutRemovable(state, config())) state.checked = {...state.checked, retainCheckout: false};
      } catch (error) { console.error('Lander checkout retained: ' + error.message); }
    }
    cleanup(state, process.env.WORKTREE_ROOT, repo?.cleanupCommand);
    if (repo?.afterLanded && released && state.hookProof && !state.pending) {
      try { afterLanded(repo, state, result); }
      catch (error) { console.error('afterLanded: ' + error.message); }
    }
    signal('CLEANED', 'Cleanup finished. The recorded work result is unchanged.');
  }
  else throw new Error('Unknown Lander stage: ' + command);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv[2]); }
  catch (error) {
    fs.mkdirSync(root, {recursive: true});
    fs.writeFileSync(path.join(root, 'failure.txt'), 'Lander ' + process.argv[2] + ': ' + error.message.slice(0, 900));
    console.error('lander: ' + error.message); process.exitCode = 2;
  }
}
