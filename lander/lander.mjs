// Deterministic batch integration. Shared flow stages own every native claim and mutation.
import {readLanderInput} from '../planning-joppa/lander-input.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash, randomUUID} from 'node:crypto';
import {doneTaskStage} from '../lane-launcher/joppa-nodes.mjs';
import {completionPolicy} from './ac-completion.mjs';
import {read, write, require, git, ancestor, remoteHead, targetHead, create, pin, candidate,
  environment, cleanup, tooling} from './git.mjs';

const root = path.join(process.env.MEDULLA_RUN_DIR, 'artifacts');
const stateFile = path.join(root, 'lander.json');
const signal = (code, message) => console.log('<signal:' + code + '>' + message + '</signal:' + code + '>');
const config = () => read(process.env.PLANNING_JOPPA_CONFIG);
const repository = state => config().repositories.find(repo => repo.id === state.repository);
function repairBudget(value) {
  if (value.repair_budget == null) return null;
  require(typeof value.repair_budget === 'string' && path.isAbsolute(value.repair_budget), 'repair_budget needs an absolute Dolber config path');
  const policy = read(value.repair_budget).repairDelivery;
  require(policy && typeof policy.attemptField === 'string' && policy.attemptField.trim() &&
    Number.isSafeInteger(policy.maxAttempts) && policy.maxAttempts > 0 &&
    typeof policy.exhaustedTag === 'string' && value.exclude_tags?.includes(policy.exhaustedTag), 'Invalid shared repair budget');
  return {field: policy.attemptField, max_attempts: policy.maxAttempts, exhausted_tag: policy.exhaustedTag};
}
function settings() {
  const value = config(), input = readLanderInput(root, value.publication.file === 'exchange.json');
  require(input, 'The Lander assignment is missing');
  const {assignment} = input;
  completionPolicy(value, assignment.schema);
  const items = assignment.items || [assignment.selected], ids = new Set(items.map(item => item.document.data.repository));
  require(ids.size === 1, 'The claimed batch must use one configured repository');
  const repo = value.repositories?.find(item => item.id === [...ids][0]);
  require(repo && path.isAbsolute(repo.path) && Array.isArray(repo.gateCommands) && repo.gateCommands.length &&
    repo.gateCommands.every(command => typeof command === 'string' && command.trim()), 'Repository needs path and full gateCommands');
  require(repo.preflight == null || typeof repo.preflight === 'string', 'Repository preflight must be a shell command');
  require(repo.branchGateCommands == null || Array.isArray(repo.branchGateCommands) && repo.branchGateCommands.length > 0 &&
    repo.branchGateCommands.every(command => typeof command === 'string' && command.trim()),
  'Repository branchGateCommands must contain nonempty shell commands');
  require(repo.cleanupCommand == null || typeof repo.cleanupCommand === 'string' && repo.cleanupCommand.trim(),
    'Repository cleanupCommand must be a nonempty shell command');
  require(repo.afterLanded == null || Array.isArray(repo.afterLanded) && repo.afterLanded.length > 0
    && repo.afterLanded.every(arg => typeof arg === 'string' && arg && !arg.includes('\0')),
    'Repository afterLanded must be command argv');
  require(repo.gateTimeoutSeconds == null || Number.isSafeInteger(repo.gateTimeoutSeconds) && repo.gateTimeoutSeconds > 0,
    'Repository gateTimeoutSeconds must be positive');
  require(repo.noNewRed == null || repo.noNewRed?.testCommand === repo.gateCommands.at(-1) &&
    Object.keys(repo.noNewRed).length === 1 && repo.testReport && typeof repo.testReport === 'object',
  'Repository noNewRed must name the last gate command as testCommand and needs testReport');
  if (repo.notReproduced != null) require(repo.testReport && typeof repo.notReproduced === 'object' &&
    !Array.isArray(repo.notReproduced) && Object.keys(repo.notReproduced).every(key => ['command', 'attempts'].includes(key)) &&
    [1, 2].includes(repo.notReproduced.attempts) && Array.isArray(repo.notReproduced.command) &&
    repo.notReproduced.command.length && repo.notReproduced.command.every(arg => typeof arg === 'string' && arg && !arg.includes('\0')),
  'Repository notReproduced needs testReport, command argv and attempts 1 or 2');
  const failedData = JSON.parse(process.env.FAILED_DATA || '{}');
  require(failedData && typeof failedData === 'object' && !Array.isArray(failedData) && Object.keys(failedData).length &&
    !Object.keys(failedData).some(key => ['assignee', 'commit', 'repository', 'delivery', 'acceptance'].includes(key)),
  'FAILED_DATA must be a nonempty native patch without host-owned fields');
  require(value.retain_failed_delivery == null || typeof value.retain_failed_delivery === 'boolean',
    'retain_failed_delivery must be boolean');
  if (value.retain_failed_delivery) require(!Object.hasOwn(failedData, 'stage') &&
    Array.isArray(failedData.tags) && failedData.tags.length > 0 && failedData.tags.every(tag =>
      typeof tag === 'string' && tag && value.exclude_tags?.includes(tag)),
    'Retained failed delivery needs excluded failure tags and must preserve the Task stage');
  require(value.retained_runs_folder == null || typeof value.retained_runs_folder === 'string' && path.isAbsolute(value.retained_runs_folder),
    'retained_runs_folder must be an absolute path');
  if (value.retained_runs_folder != null) require(value.retain_failed_delivery, 'retained_runs_folder needs retained failed delivery');
  const budget = repairBudget(value);
  if (value.retained_runs_folder != null && value.repair_budget != null) {
    const folders = read(value.repair_budget).repairDelivery?.evidenceFolders;
    require(Array.isArray(folders) && folders.includes(value.retained_runs_folder),
      'retained_runs_folder must be in evidenceFolders of the repair budget');
  }
  if (budget != null) {
    require(value.retain_failed_delivery, 'Repair budget needs retained delivery');
    for (const item of items) if (item.document.data[budget.field] != null) require(
      Number.isSafeInteger(item.document.data[budget.field].count) && item.document.data[budget.field].count >= 0,
      'Invalid repair attempt count');
  }
  for (const item of items) require(doneTaskStage(value, assignment.schema, item) !== failedData.stage,
    'DONE_TASK_STAGE must differ from FAILED_DATA.stage');
  return {value, input, assignment, items, repo, failedData, budget};
}
// Medulla keeps a few run folders. The repair of a red pending Task needs this evidence until the Task is no longer red.
// The gate logs under checks/ are evidence too. The setup-* folders hold checkouts and stay out.
function copyEvidence(from, to) {
  fs.mkdirSync(to, {recursive: true, mode: 0o700});
  for (const entry of fs.readdirSync(from, {withFileTypes: true})) {
    if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
    const source = path.join(from, entry.name), target = path.join(to, entry.name);
    if (entry.isDirectory()) { if (!entry.name.startsWith('setup-')) copyEvidence(source, target); }
    else if (entry.isFile()) fs.copyFileSync(source, target);
  }
}
export function retainEvidence(value, state, items, artifactsRoot, run = process.env.MEDULLA_RUN_ID) {
  const red = item => state.failed[item.address] && !['BRANCH_MOVED', 'BRANCH_UNAVAILABLE'].includes(state.failed[item.address]);
  if (!value.retained_runs_folder || !value.retain_failed_delivery || !items.some(red)) return null;
  const kept = path.join(value.retained_runs_folder, run);
  if (fs.existsSync(kept)) return kept;
  const staging = path.join(value.retained_runs_folder, '.' + run + '.' + randomUUID());
  try {
    fs.mkdirSync(path.join(staging, 'artifacts'), {recursive: true, mode: 0o700});
    const input = readLanderInput(artifactsRoot);
    require(input, 'The retained Lander assignment is missing');
    for (const source of [input.file, path.join(artifactsRoot, 'lander.json')])
      fs.copyFileSync(source, path.join(staging, 'artifacts', path.basename(source)));
    if (fs.existsSync(path.join(artifactsRoot, 'checks')))
      copyEvidence(path.join(artifactsRoot, 'checks'), path.join(staging, 'artifacts', 'checks'));
    fs.renameSync(staging, kept);
  } finally { fs.rmSync(staging, {recursive: true, force: true}); }
  return kept;
}
// A landed Task is no longer red: its entry goes. The evidence of the other red Tasks of the same run stays.
export function releaseEvidence(folder, address) {
  if (!folder || !fs.existsSync(folder)) return;
  for (const entry of fs.readdirSync(folder, {withFileTypes: true})) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
    const run = path.join(folder, entry.name), stateFile = path.join(run, 'artifacts', 'lander.json');
    let state;
    try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (!state.failed?.[address]) continue;
    delete state.failed[address];
    try {
      if (Object.keys(state.failed).length) {
        const temporary = stateFile + '.' + randomUUID() + '.tmp';
        try { fs.writeFileSync(temporary, JSON.stringify(state)); fs.renameSync(temporary, stateFile); }
        finally { fs.rmSync(temporary, {force: true}); }
      }
      else fs.rmSync(run, {recursive: true, force: true});
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
function output(state, landed = []) {
  const {value, input, assignment, items, failedData, budget} = settings(), operations = [];
  try {
    retainEvidence(value, state, items, root);
    for (const item of landed) releaseEvidence(value.retained_runs_folder, item.address);
  } catch (error) { console.error('lander: evidence not kept: ' + error.message); }
  const done = new Set(landed.map(item => item.address));
  const deferred = new Set((state.deferred || []).filter(item => item.reason === 'MIGRATION_BATCH_LIMIT').map(item => item.address));
  for (const item of items) {
    if (deferred.has(item.address)) continue;
    const address = item.address, reason = state.failed[address] || state.pending || 'NOT_LANDED';
    const branchCheck = (state.branchChecks || []).findLast(check => !check.passed && check.tasks.includes(address));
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
    if (state.failed[address] && !['BRANCH_MOVED', 'BRANCH_UNAVAILABLE'].includes(state.failed[address])) operations.push({command: {op: 'save_object', kind: item.kind,
      id: address.slice(address.indexOf(':') + 1), revision: assignment.claim_revisions[address],
      data: {...failedData, ...(Array.isArray(failedData.tags) ?
        {tags: [...new Set([...(item.document.data.tags || []), ...failedData.tags, ...(exhausted ? [budget.exhausted_tag] : [])])]} : {}),
        ...(value.retain_failed_delivery ? {} : {delivery: null})},
      reason: (reason.startsWith('INTERACTION_') ? 'Lander excluded an incompatible combination member: ' :
        'Lander excluded this branch: ') + reason}});
    operations.push({command: {op: 'note', target: address,
      id: 'lander-' + process.env.MEDULLA_RUN_ID + '-' + createHash('sha256').update(address).digest('hex').slice(0, 12),
      text: reason + '. Original branch retained.' + (state.failed[address] && exhausted ?
        ` Repair budget exhausted. Owner review required. Field: ${budget.field}; count: ${item.document.data[budget.field].count}.` : '') + ' Run: ' + process.env.MEDULLA_RUN_ID +
        '. Evidence: ' + path.join(root, 'checks') +
        (reason === 'BRANCH_GATE_FAIL' && branchCheck?.failedTests?.length ? '. Failed test: ' + branchCheck.failedTests[0] : '') +
        (branchCheck ? '. Branch log: ' + path.join(branchCheck.attempt, 'output.log') : '')}});
  }
  const complete = done.size === items.length;
  const partial = done.size > 0 && !complete && !state.pending &&
    items.every(item => done.has(item.address) || state.failed[item.address] || deferred.has(item.address));
  const reason = complete ? 'All claimed heads are in the checked target ancestry.' :
    String(done.size) + ' of ' + items.length + ' heads landed. ' + (state.pending || (Object.keys(state.failed).length ? 'Excluded branches require review.' : 'Other migration branches remain pending.'));
  const output = {operations, outcome: {status: complete ? 'published' : 'blocked',
    reason_code: complete ? 'LANDED' : partial ? 'PARTIAL_LANDING' : state.pending || 'NOT_LANDED', reason}};
  if (input.exchange) {
    const temporary = input.file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify({...input.exchange, output}) + '\n', {flag: 'wx', mode: 0o600});
      fs.renameSync(temporary, input.file);
    } finally { fs.rmSync(temporary, {force: true}); }
  } else write(path.join(root, value.publication.file), output);
}
// Deferred units stay outside this run's push fence and every target rebuild.
function select(state, repo) {
  const selected = candidate(state, repo, state.pins, root);
  const deferred = new Map([...(state.deferred || []), ...selected.deferred].map(item => [item.address, item]));
  Object.assign(state, selected, {deferred:[...deferred.values()]});
  state.pins = state.pins.filter(item => !deferred.has(item.address));
}
function build() {
  const {repo, items} = settings();
  const state = {...create(repo, process.env.WORKTREE_ROOT, process.env.MEDULLA_RUN_ID),
    repository: repo.id, pins: [], failed: {}, rebuilds: 0};
  write(stateFile, state);
  state.base = targetHead(state);
  for (const [index, item] of items.entries()) {
    try { state.pins.push(pin(state, item, index)); }
    catch (error) {
      // A bad Task leaves the batch with a note. The other Tasks still land.
      const code = /^(BRANCH_MOVED|BRANCH_UNAVAILABLE):/.test(error.message) ? error.message.split(':')[0] :
        error.message.startsWith('Task has no matching checked branch head') ? 'NO_CHECKED_HEAD' : null;
      if (!code) throw error;
      state.failed[item.address] = code;
    }
  }
  if (!state.pins.length) {
    state.pending = Object.values(state.failed)[0];
    write(stateFile,state); output(state); signal('REPORT','No claimed branch can land.'); return;
  }
  select(state, repo);
  write(stateFile, state);
  if (state.pending || !state.accepted.length) { output(state); signal('REPORT', state.pending || 'No branch can land.'); }
  else signal('BUILT', 'Combined candidate passed the full configured gates.');
}
// gates.py verify compares both receipts again before land.sh pushes.
function proof(checked) {
  const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  write(path.join(checked.attempt, 'artifacts/gates/no-new-red.json'), {candidate: checked.receipt,
    candidate_sha256: sha(checked.receipt), baseline: checked.baseline, baseline_sha256: sha(checked.baseline)});
}
function verifiedInputs() {
  const host = process.env.LANDER_FLOW_HOST;
  const args = host ? [host, 'lander-batch', 'verify'] : [process.env.CREW_FLOW_STAGES, 'verify'];
  const result = spawnSync(process.env.PLANNING_PYTHON || 'python3', args, {stdio: 'inherit'});
  require(result.status === 0, 'Claimed inputs changed before target publication');
}
function push() {
  const state = read(stateFile), repo = repository(state);
  for (let pass = 0; pass < 2; pass++) {
    const now = targetHead(state), moved = state.pins.filter(item =>
      !ancestor(state.checkout, item.head, now) && remoteHead(state.checkout, item.branch) !== item.head);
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
    if (rebuild) verifiedInputs();
    require(state.checked?.passed === true || Boolean(repo.noNewRed && state.checked?.tolerated),
      'The push needs a candidate that passed the full configured gates or added no failure on a red target');
    git(state.checkout, 'reset', '--hard', state.checked.commit);
    if (!state.checked.passed) proof(state.checked);
    // The workspace schema can change while the gates run. The completion policy must hold before a commit goes to the target.
    settings();
    const log = fs.openSync(path.join(root, 'push-' + pass + '.log'), 'a');
    let result;
    try { result = spawnSync('bash', [path.join(tooling, 'lane/bin/land.sh'), state.target],
      {cwd: state.checkout, env: environment(state, repo, state.checked.attempt), timeout: (repo.gateTimeoutSeconds || 900) * 1000,
        stdio: ['ignore', log, log]}); }
    finally { fs.closeSync(log); }
    const after = targetHead(state);
    if (ancestor(state.checkout, state.checked.commit, after)) {
      const landed = state.accepted.filter(item => ancestor(state.checkout, item.head, after));
      state.landed = after; state.landed_at = new Date().toISOString();
      write(stateFile, state); output(state, landed); signal('REPORT', 'Target ancestry confirmed.'); return;
    }
    if (after === state.base || pass === 1) {
      state.pending = result.status === 0 ? 'TARGET_UNCONFIRMED' : 'PUSH_FAILED';
      write(stateFile, state); output(state); signal('REPORT', state.pending); return;
    }
  }
}
function main(command) {
  if (command === 'build') build();
  else if (command === 'push') push();
  else if (command === 'cleanup') {
    const state = fs.existsSync(stateFile) ? read(stateFile) : null;
    const repo = state ? repository(state) : null;
    cleanup(state, process.env.WORKTREE_ROOT, repo?.cleanupCommand);
    // This host callback runs after publication and cleanup. Its failure cannot change the landing result.
    try {
      const result = read(path.join(root, 'result.json'));
      if (repo?.afterLanded && result.reason_code === 'LANDED' && result.status === 'published'
          && state.checked?.passed === true && state.landed) {
        const digest = createHash('sha256').update(fs.readFileSync(state.checked.receipt)).digest('hex');
        const log = fs.openSync(path.join(root, 'after-landed.log'), 'a', 0o600);
        try {
          const child = spawn(repo.afterLanded[0], [...repo.afterLanded.slice(1), repo.path, state.landed,
            state.checked.receipt, digest], {cwd: root, detached: true, stdio: ['ignore', log, log]});
          child.on('error', error => console.error('afterLanded: ' + error.message));
          child.unref();
        } finally { fs.closeSync(log); }
      }
    } catch (error) { console.error('afterLanded: ' + error.message); }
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
