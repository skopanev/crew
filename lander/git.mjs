// Private integration candidates and existing gate receipts. Canonical repositories remain unchanged.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {failedTestsByFile, failureEvidence, referenceFiles} from './failure-attribution.mjs';

export const tooling = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const require = (ok, message) => { if (!ok) throw new Error(message); };
export const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
export const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
export const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args],
  {encoding: 'utf8', timeout: 120000, maxBuffer:32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']}).trim();
export function ancestor(checkout, head, target) {
  const value = spawnSync('git', ['-C', checkout, 'merge-base', '--is-ancestor', head, target], {timeout: 120000});
  require([0, 1].includes(value.status), 'Git ancestry check failed');
  return value.status === 0;
}
export function branch(checkout, name) {
  require(typeof name === 'string' && name, 'A configured branch is missing');
  git(checkout, 'check-ref-format', 'refs/heads/' + name);
  return name;
}
export function remoteHead(checkout, name) {
  branch(checkout, name);
  const rows = git(checkout, 'ls-remote', 'origin', 'refs/heads/' + name).split('\n').filter(Boolean);
  require(rows.length <= 1, 'Remote returned more than one branch head');
  return rows[0]?.split(/\s/)[0] || null;
}
export function targetHead(state) {
  const ref = 'refs/heads/' + branch(state.checkout, state.target);
  const tracking = 'refs/remotes/origin/' + state.target;
  git(state.checkout, 'fetch', '--quiet', '--no-write-fetch-head', 'origin', '+' + ref + ':' + tracking);
  return git(state.checkout, 'rev-parse', tracking + '^{commit}');
}
export function create(repo, root, run) {
  require(path.isAbsolute(root), 'WORKTREE_ROOT must be absolute');
  fs.mkdirSync(root, {recursive: true});
  require(fs.realpathSync(root) === root, 'WORKTREE_ROOT must not be a symlink');
  const checkout = fs.mkdtempSync(path.join(root, 'lander-' + run + '-'));
  git(root, 'clone', '--quiet', '--no-hardlinks', '--no-checkout', repo.path, checkout);
  git(checkout, 'remote', 'set-url', 'origin', git(repo.path, 'remote', 'get-url', 'origin'));
  git(checkout, 'config', 'user.name', 'Crew Lander');
  git(checkout, 'config', 'user.email', 'crew-lander@local');
  const hooks = spawnSync('git', ['-C', repo.path, 'config', '--get', 'core.hooksPath'], {encoding: 'utf8'});
  require([0, 1].includes(hooks.status), 'Cannot read repository hook configuration');
  if (hooks.status === 0) git(checkout, 'config', 'core.hooksPath', hooks.stdout.trim());
  const stat = fs.lstatSync(checkout);
  return {checkout, dev: stat.dev, ino: stat.ino, target: branch(checkout, repo.targetBranch)};
}
export function pin(state, item, index) {
  const data = item.document.data, delivery = data.delivery;
  require(delivery?.state === 'pending' && delivery.target === state.target &&
    /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(delivery.head) && delivery.head === data.commit,
  'Task has no matching checked branch head: ' + item.address);
  branch(state.checkout, delivery.branch);
  // A previous push may have succeeded before its native publication failed.
  const known = spawnSync('git', ['-C', state.checkout, 'cat-file', '-e', delivery.head + '^{commit}']);
  if (known.status !== 0 || !ancestor(state.checkout, delivery.head, state.base)) {
    const current = remoteHead(state.checkout, delivery.branch);
    require(current === delivery.head, (current ? 'BRANCH_MOVED: ' : 'BRANCH_UNAVAILABLE: ') + item.address);
    const ref = 'refs/heads/' + delivery.branch;
    git(state.checkout, 'fetch', '--quiet', '--no-write-fetch-head', 'origin', '+' + ref + ':refs/remotes/origin/lander-' + index);
    require(git(state.checkout, 'rev-parse', 'refs/remotes/origin/lander-' + index + '^{commit}') === delivery.head,
      'BRANCH_MOVED: ' + item.address);
  }
  return {address: item.address, branch: delivery.branch, head: delivery.head};
}
export function environment(state, repo, attempt) {
  return {...process.env, MEDULLA_RUN_DIR: attempt, ticket_id: 'lander-' + process.env.MEDULLA_RUN_ID,
    project_dir: repo.path, module_name: '.', gate_commands: JSON.stringify(repo.gateCommands),
    gate_timeout_seconds: String(repo.gateTimeoutSeconds || 900), VERIFY_ONLY: 'false',
    LANE_TEST_BINDINGS_REQUIRED: 'false',
    // An inherited host flag must not enable the comparison for another repository.
    NO_NEW_RED: '', test_report: repo.testReport ? JSON.stringify(repo.testReport) : '',
    NOT_REPRODUCED: repo.notReproduced ? JSON.stringify(repo.notReproduced) : '',
    ...(repo.noNewRed ? {NO_NEW_RED: 'last'} : {})};
}
function runGate(state, repo, attempt, log, commands, extraEnv = {}) {
  fs.mkdirSync(path.join(attempt, 'artifacts'), {recursive: true});
  const env = {...environment(state, repo, attempt),
    ...(commands === repo.gateCommands ? {} : {test_report: '', NO_NEW_RED: '', NOT_REPRODUCED: ''}),
    ...extraEnv, gate_commands: JSON.stringify(commands)};
  const process = spawnSync('python3', [path.join(tooling, 'lane/bin/gates.py'), 'run'],
    {cwd: state.checkout, env, timeout: (repo.gateTimeoutSeconds || 900) * commands.length * 1000 + 30000,
      stdio: ['ignore', log, log]});
  const folder = path.join(attempt, 'artifacts/gates');
  const files = fs.existsSync(folder) ? fs.readdirSync(folder).map(name => path.join(folder, name, 'receipt.json'))
    .filter(file => fs.existsSync(file)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs) : [];
  let receipt;
  try { receipt = files.length ? read(files[0]) : null; } catch { receipt = null; }
  const infrastructure = process.status === 124 || receipt?.checks?.some(check => check.timed_out || check.exit_code === 124) ? 'GATE_TIMEOUT' :
    process.error || process.signal || [125, 126, 127, 130, 137, 143].includes(process.status) || !receipt || receipt.checks?.some(check =>
      [125, 126, 127, 130, 137, 143].includes(check.exit_code)) ? 'GATE_INTERRUPTED' : undefined;
  return {passed: !infrastructure && process.status === 0 && receipt.passed === true, receipt: files[0] || null,
    ...(infrastructure ? {infrastructure, retainCheckout: infrastructure === 'GATE_INTERRUPTED' ||
      Boolean(receipt?.checks?.some(check => check.timed_out && check.termination_confirmed !== true))} : {})};
}
function prepare(state, repo, attempt, log) {
  if (!repo.preflight) return {passed: true};
  return runGate(state, repo, fs.mkdtempSync(path.join(attempt, 'setup-')), log, [repo.preflight]);
}
export function check(state, repo, heads, root, premerged = false) {
  const merged = premerged ? {} : merge(state, heads, repo);
  if (merged.conflict) return {passed: false, ...merged};
  if (merged.infrastructure) return {passed:false, ...merged};
  const commit = git(state.checkout, 'rev-parse', 'HEAD');
  const checks = path.join(root, 'checks');
  fs.mkdirSync(checks, {recursive:true});
  const attempt = fs.mkdtempSync(path.join(checks, 'check-'));
  fs.mkdirSync(path.join(attempt, 'artifacts'), {recursive: true});
  const log = fs.openSync(path.join(attempt, 'output.log'), 'a');
  let result;
  try {
    const setup = prepare(state, repo, attempt, log);
    result = setup.passed ? runGate(state, repo, attempt, log, repo.gateCommands) : setup;
  } finally { fs.closeSync(log); }
  return {...result, commit, attempt};
}
function branchUnits(heads) {
  const units = new Map();
  for (const item of heads) {
    const key = item.branch || item.address;
    if (!units.has(key)) units.set(key, []);
    units.get(key).push(item);
  }
  return [...units.values()];
}
function branchTips(state, heads) {
  return branchUnits(heads).flatMap(unit => unit.filter((item, index) => !unit.some((other, otherIndex) =>
    otherIndex !== index && (other.head === item.head ? otherIndex < index : ancestor(state.checkout, item.head, other.head)))));
}
function merge(state, heads, repo, reset = true) {
  if (reset) {
    git(state.checkout, 'reset', '--hard', state.base);
    git(state.checkout, 'clean', '-fdx');
  }
  // Merge each branch tip before its older Task heads. Keep every Task in the selected unit.
  for (const item of branchTips(state, heads)) {
    const target = git(state.checkout,'rev-parse','HEAD');
    const base = git(state.checkout,'merge-base',target,item.head);
    const renumber = repo.migrationRenumber && !ancestor(state.checkout,item.head,target) &&
      git(state.checkout,'diff','--diff-filter=A','--no-renames','--name-only','-z',base,item.head).split('\0')
        .some(file => /^packages\/db\/migrations\/\d{4}_[A-Za-z0-9_-]+\.sql$/.test(file));
    let conflicted = false;
    try { git(state.checkout, 'merge', '--no-ff', ...(renumber ? ['--no-commit'] : ['--no-edit']),
      '-m', 'Integrate checked Task branch', item.head); }
    catch (error) {
      if (!git(state.checkout, 'diff', '--name-only', '--diff-filter=U')) throw error;
      conflicted = true;
    }
    if (renumber) {
      const result = spawnSync('bash',['-c',repo.migrationRenumber],{cwd:state.checkout,encoding:'utf8',timeout:120000,
        env:{...process.env,LANDER_MERGE_BASE:base,LANDER_MERGE_TARGET:target,LANDER_MERGE_HEAD:item.head},maxBuffer:8 * 1024 * 1024});
      fs.appendFileSync(path.join(git(state.checkout,'rev-parse','--absolute-git-dir'),'migration-renumber.log'),
        JSON.stringify({head:item.head,status:result.status,stdout:result.stdout,stderr:result.stderr}) + '\n');
      if (result.status !== 0 || git(state.checkout,'diff','--name-only','--diff-filter=U')) {
        git(state.checkout,'merge','--abort');
        git(state.checkout,'reset','--hard',target);
        git(state.checkout,'clean','-fdx');
        return result.error || result.signal || [124,125,126,127,130,137,143].includes(result.status) ?
          {infrastructure:'GATE_INTERRUPTED',retainCheckout:true} : {conflict:item.address};
      }
      git(state.checkout,'commit','-m','Renumber migrations');
    } else if (conflicted) {
      git(state.checkout, 'merge', '--abort');
      return {conflict: item.address};
    }
  }
  return {};
}
// Opt-in: on a red target, a candidate passes when its designated test command adds no failure.
function tolerates(state, baseline, result) {
  if (!baseline.receipt || !result.receipt || result.infrastructure || result.conflict) return false;
  const value = spawnSync('python3', [path.join(tooling, 'lane/bin/no_new_red.py'), 'compare', baseline.receipt, result.receipt],
    {cwd: state.checkout, encoding: 'utf8', timeout: 120000});
  if (value.status !== 0) { result.noNewRed = (value.stderr || 'comparison failed').trim().slice(0, 500); return false; }
  Object.assign(result, {tolerated: JSON.parse(value.stdout).tolerated, baseline: baseline.receipt});
  return true;
}
export function candidate(state, repo, heads, root) {
  require(repo.migrationRenumber === undefined || repo.id === 'finik-backend' &&
    typeof repo.migrationRenumber === 'string' && repo.migrationRenumber.trim(),
  'migrationRenumber requires a command on finik-backend');
  require(repo.branchGateCommands == null || Array.isArray(repo.branchGateCommands) && repo.branchGateCommands.length > 0 &&
    repo.branchGateCommands.every(command => typeof command === 'string' && command.trim()),
  'branchGateCommands must contain nonempty shell commands');
  return {...checkedCandidate(state, repo, heads, root), deferred:[]};
}

function runFailedFiles(state, repo, attempt, log, failures) {
  let result;
  for (const [file, names] of failures) {
    const command = [...repo.notReproduced.command, file].map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(' ');
    result = runGate(state, repo, fs.mkdtempSync(path.join(attempt, 'file-')), log, [command],
      {test_report: JSON.stringify(repo.testReport)});
    if (!result.receipt || result.retainCheckout) return result;
    const receipt = read(result.receipt), rows = receipt.test_report?.results;
    if (receipt.unchanged !== true || !Array.isArray(rows) || !rows.length || rows.some(row => row.file !== file)) {
      return result.infrastructure ? result : {...result, infrastructure:'GATE_INTERRUPTED'};
    }
    const outcomes = new Map(rows.filter(row => names.has(row.test)).map(row => [row.test, row.outcome]));
    const failedTests = [...names].filter(name => outcomes.get(name) === 'fail');
    if (failedTests.length) return {passed:false, receipt:result.receipt, failedTests};
    if (result.infrastructure) return result;
    if ([...names].some(name => outcomes.get(name) !== 'pass')) return {...result, infrastructure:'GATE_INTERRUPTED'};
    // The sample confirms these cases. Landing still requires a full gate.
    result = {...result, passed:true};
  }
  return result;
}

function checkBranch(state, repo, root, before, tasks, failures = null) {
  const commit = git(state.checkout, 'rev-parse', 'HEAD');
  const selected = failures && [...failures].filter(([file]) => /^100(?:644|755) blob /.test(
    git(state.checkout, '--literal-pathspecs', 'ls-tree', commit, '--', file)));
  if (selected && !selected.length) return {passed:true};
  const attempts = state.branchChecks ??= [];
  const attempt = path.join(root, 'checks', 'branch-' + (attempts.length + 1));
  fs.mkdirSync(path.join(attempt, 'artifacts'), {recursive:true});
  const log = fs.openSync(path.join(attempt, 'output.log'), 'a');
  let result;
  try {
    const setup = prepare(state, repo, attempt, log);
    if (!setup.passed) result = selected && !setup.infrastructure ? {...setup, infrastructure:'GATE_INTERRUPTED'} : setup;
    else if (selected) result = runFailedFiles(state, repo, attempt, log, selected);
    else result = runGate(state, repo, attempt, log, repo.branchGateCommands, {
      LANDER_BRANCH_BASE:before, LANDER_BRANCH_HEAD:commit, LANDER_BRANCH_TASKS:JSON.stringify(tasks)});
  } finally { fs.closeSync(log); }
  const evidence = {...result, base:before, commit, attempt, tasks};
  attempts.push(evidence);
  write(path.join(attempt, 'artifacts/branch-check.json'), evidence);
  return evidence;
}

// Owner: the full gate runs first on all heads. Branch gates run one head at a time only after a red full gate.
function checkedCandidate(state, repo, heads, root, branchGates = false, failures = null) {
  let accepted = [], failed = {};
  let excluded = false;
  merge(state, [], repo);
  const interrupted = result => ({accepted: [], failed, pending: result.infrastructure, checked: result});
  if (failures) {
    const baseline = checkBranch(state, repo, root, state.base, [], failures);
    if (baseline.infrastructure) return interrupted(baseline);
    if (!baseline.passed) return {accepted:[], failed, pending:'BASELINE_RED', checked:baseline};
  }
  for (const unit of branchUnits(heads)) {
    const before = git(state.checkout,'rev-parse','HEAD');
    const merged = merge(state, unit, repo, false);
    if (merged.infrastructure) return {accepted:[],failed,pending:merged.infrastructure,checked:merged};
    if (merged.conflict) {
      git(state.checkout,'reset','--hard',before);
      git(state.checkout,'clean','-fdx');
      for (const item of unit) failed[item.address] = 'MERGE_CONFLICT';
    }
    else {
      if (branchGates && !excluded) {
        const result = checkBranch(state, repo, root, before, unit.map(item => item.address), failures);
        // A branch receipt does not authorize the target push.
        if (result.infrastructure) return interrupted(result);
        if (!result.passed) {
          git(state.checkout, 'reset', '--hard', before);
          git(state.checkout, 'clean', '-fdx');
          for (const item of unit) failed[item.address] = 'BRANCH_GATE_FAIL';
          if (failures) excluded = true;
          continue;
        }
      }
      accepted.push(...unit);
    }
  }
  if (!accepted.length) return {accepted:[], failed, pending:'TASK_REJECTED'};
  let checked = check(state, repo, accepted, root, true);
  if (checked.infrastructure) return interrupted(checked);
  if (checked.passed) return {accepted, failed, checked};
  if (failures) return {accepted:[], failed, pending:excluded ? 'TASK_REJECTED' : 'CANDIDATE_NOT_GREEN', checked};
  if (!branchGates && repo.branchGateCommands) {
    let failedTests;
    if (checked.receipt && repo.testReport && repo.notReproduced && !repo.noNewRed) {
      const receipt = read(checked.receipt);
      const log = path.join(path.dirname(checked.receipt), 'test-report', 'native.log');
      if (receipt.unchanged) {
        failedTests = failedTestsByFile(receipt.test_report?.results);
        if (!failedTests.size && fs.existsSync(log)) failedTests = failedTestsByFile([], fs.readFileSync(log, 'utf8'));
      }
    }
    return checkedCandidate(state, repo, heads, root, true, failedTests?.size ? failedTests : null);
  }
  if (repo.branchGateCommands && checked.receipt && !checked.retryOf) {
    const receipt = read(checked.receipt);
    const cloudFile = path.join(path.dirname(checked.receipt), 'test-report', 'cloud-failure.json');
    const cloud = fs.existsSync(cloudFile) ? read(cloudFile) : null;
    const cancelledPeer = cloud?.candidate === checked.commit && cloud.tree === receipt.tree &&
      cloud.reason === 'Cloud peer cancellation failed; retain the build IDs for repair' &&
      Array.isArray(cloud.failedBuilds) && cloud.failedBuilds.length > 0 &&
      cloud.failedBuilds.every(id => typeof id === 'string' && /^[a-zA-Z0-9-]+$/.test(id));
    if (receipt.unchanged && (cancelledPeer || receipt.test_report?.results?.some(row => row.outcome === 'fail'))) {
      // Retry the same accepted commit once. Keep its red receipt and require a fresh full receipt.
      git(state.checkout, 'reset', '--hard', checked.commit);
      git(state.checkout, 'clean', '-fdx');
      checked = {...check(state, repo, accepted, root, true), retryOf:checked.receipt};
      if (checked.infrastructure) return interrupted(checked);
      if (checked.passed) return {accepted, failed, checked};
    }
  }
  if (checked.receipt && !repo.noNewRed && accepted.length > 1) {
    const folder = path.join(path.dirname(checked.receipt), 'test-report');
    const changes = accepted.map(item => ({...item, files:git(state.checkout, 'diff', '--name-only', '-z',
      git(state.checkout, 'merge-base', state.base, item.head), item.head).split('\0').filter(Boolean)}));
    const known = new Set([...git(state.checkout, 'ls-files', '-z').split('\0').filter(Boolean), ...changes.flatMap(item => item.files)]);
    const evidence = name => fs.existsSync(path.join(folder,name)) ? fs.readFileSync(path.join(folder,name),'utf8') : '';
    const {files, references} = failureEvidence(evidence('native.log'), evidence(repo.testReport?.path || 'results.xml'), known);
    const matches = changes.flatMap(item => {
      const sources = referenceFiles(references, item.files, file => {
        const entry = git(state.checkout, '--literal-pathspecs', 'ls-tree', item.head, '--', file);
        if (!/^100(?:644|755) blob /.test(entry)) return null;
        return git(state.checkout, 'show', item.head + ':' + file);
      });
      const matchedFiles = [...new Set([...item.files.filter(file => files.includes(file)), ...sources.map(item => item.file)])].sort();
      const matchedReferences = [...new Map(sources.flatMap(item => item.references).map(item => [JSON.stringify(item), item])).values()];
      return matchedFiles.length ? [{...item, matchedFiles, references:matchedReferences}] : [];
    });
    const attribution = {files, references, matches:matches.map(item => ({address:item.address, head:item.head,
      files:item.matchedFiles, references:item.references}))};
    write(path.join(checked.attempt,'artifacts/failure-attribution.json'),attribution);
    const units = branchUnits(matches);
    if (units.length === 1) {
      const key = units[0][0].branch || units[0][0].address;
      const unit = branchUnits(accepted).find(unit => (unit[0].branch || unit[0].address) === key);
      return {accepted:[], failed:{...failed, ...Object.fromEntries(unit.map(item => [item.address, 'BRANCH_GATE_FAIL']))},
        pending:'TASK_REJECTED', checked, attribution};
    }
  }
  const baseline = check(state, repo, [], root);
  if (baseline.infrastructure) return interrupted(baseline);
  const red = !baseline.passed && Boolean(repo.noNewRed) && tolerates(state, baseline, baseline);
  if (!baseline.passed && !red) return {accepted: [], failed: {}, pending: 'BASELINE_RED', checked: baseline};
  const green = result => result.passed || red && tolerates(state, baseline, result);
  if (green(checked)) return {accepted, failed, checked};
  const units = branchUnits(accepted);
  // Keep a checked green prefix below a checked red prefix. Split their interval until one branch remains.
  let lower = 0, upper = units.length;
  while (upper - lower > 1) {
    const middle = Math.floor((lower + upper) / 2);
    const result = check(state, repo, units.slice(0, middle).flat(), root);
    if (result.infrastructure) return interrupted(result);
    if (green(result)) lower = middle;
    else upper = middle;
  }
  const unit = units[upper - 1], result = check(state, repo, unit, root);
  if (result.infrastructure) return interrupted(result);
  if (!green(result)) return {accepted:[], failed:{...failed,
    ...Object.fromEntries(unit.map(item => [item.address, 'BRANCH_GATE_FAIL']))}, pending:'TASK_REJECTED', checked:result};
  // The branch passes alone. Restore its red prefix and keep that receipt as the interaction proof.
  checked = check(state, repo, units.slice(0, upper).flat(), root);
  if (checked.infrastructure) return interrupted(checked);
  if (green(checked)) return {accepted: [], failed, pending: 'CANDIDATE_NOT_GREEN', checked};
  return {accepted:[], failed:{...failed, ...Object.fromEntries(unit.map(item =>
    [item.address, checked.conflict ? 'INTERACTION_CONFLICT' : 'INTERACTION_FAIL']))}, pending:'TASK_REJECTED', checked};
}
export function cleanup(state, root, cleanupCommand) {
  if (!state?.checkout || !fs.existsSync(state.checkout)) return;
  if (state.checked?.retainCheckout) {
    console.error('Lander checkout retained after incomplete checks: ' + state.checkout);
    return;
  }
  const stat = fs.lstatSync(state.checkout);
  require(path.dirname(state.checkout) === root && stat.isDirectory() && !stat.isSymbolicLink() &&
    stat.dev === state.dev && stat.ino === state.ino, 'Lander checkout identity changed');
  try { fs.rmSync(state.checkout, {recursive: true}); }
  catch (error) {
    if (!cleanupCommand || !['EACCES', 'EPERM', 'ENOTEMPTY'].includes(error.code)) throw error;
    const current = fs.lstatSync(state.checkout);
    require(current.dev === state.dev && current.ino === state.ino && current.isDirectory() && !current.isSymbolicLink(),
      'Lander checkout identity changed before configured cleanup');
    const result = spawnSync('bash', ['-c', cleanupCommand], {env: {...process.env, LANDER_CHECKOUT: state.checkout},
      timeout: 120000, stdio: 'inherit'});
    require(result.status === 0, 'Configured Lander cleanup failed; checkout retained');
    if (fs.existsSync(state.checkout)) fs.rmdirSync(state.checkout);
  }
}
