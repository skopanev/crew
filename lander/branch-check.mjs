import fs from 'node:fs';
import path from 'node:path';

function runFailedFiles(state, repo, attempt, log, commit, failures, {runGate, read}) {
  let result;
  const groups = repo.failureSampleCommand ? [failures] : failures.map(entry => [entry]);
  for (const group of groups) {
    if (state.sampleDeadline) {
      const seconds = Math.floor((state.sampleDeadline - Date.now()) / 1000);
      if (seconds < 1) return {passed: false, infrastructure: 'GATE_BUDGET_LOW'};
      repo = {...repo, gateTimeoutSeconds: Math.min(repo.gateTimeoutSeconds || 900, seconds)};
    }
    const files = group.map(([file]) => file);
    const names = new Set(group.flatMap(([, names]) => [...names]));
    const command = [...(repo.failureSampleCommand ?? repo.notReproduced.command), ...files]
      .map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(' ');
    result = runGate(state, repo, fs.mkdtempSync(path.join(attempt, 'file-')), log, [command],
      {test_report: JSON.stringify(repo.testReport)});
    if (!result.receipt || result.infrastructure) return result;
    const receipt = read(result.receipt), rows = receipt.test_report?.results;
    if (receipt.base === commit && receipt.unchanged === true && result.incomplete)
      return names.size ? {...result, infrastructure: 'GATE_INCOMPLETE'} : result;
    if (receipt.base !== commit || receipt.unchanged !== true || !Array.isArray(rows) ||
        !rows.length || rows.some(row => !files.includes(row.file))) return {...result, infrastructure:'GATE_INTERRUPTED'};
    const outcomes = new Map(rows.filter(row => names.has(row.test)).map(row => [row.test, row.outcome]));
    const failedTests = rows.filter(row => row.outcome === 'fail').map(row => row.test);
    if (failedTests.length) return {passed:false, receipt:result.receipt, failedTests};
    if (!names.size && files.some(file => !rows.some(row => row.file === file && row.outcome === 'pass')))
      return {...result, passed: false, infrastructure: 'GATE_INCOMPLETE'};
    if ([...names].some(name => outcomes.get(name) !== 'pass')) return {...result, infrastructure:'GATE_INTERRUPTED'};
    if (!result.passed) return {...result, infrastructure:'GATE_INTERRUPTED'};
    // The sample confirms these cases. Landing still requires a full gate.
    result = {...result, passed:true};
  }
  return result;
}

export function checkBranch(state, repo, root, before, tasks, failures = null, helpers) {
  const {git, prepare, runGate, read, write} = helpers;
  const commit = git(state.checkout, 'rev-parse', 'HEAD');
  const selected = failures && [...failures].filter(([file]) => /^100(?:644|755) blob /.test(
    git(state.checkout, '--literal-pathspecs', 'ls-tree', commit, '--', file)));
  if (selected && !selected.length) return {passed:true};
  const attempts = state.branchChecks ??= [];
  const checks = path.join(root, 'checks');
  fs.mkdirSync(checks, {recursive: true});
  const name = 'branch-' + (attempts.length + 1);
  const attempt = state.isolatedBranchCheck ? fs.mkdtempSync(path.join(checks, name + '-')) : path.join(checks, name);
  fs.mkdirSync(path.join(attempt, 'artifacts'), {recursive:true});
  const log = fs.openSync(path.join(attempt, 'output.log'), 'a');
  let result;
  try {
    const seconds = state.sampleDeadline ? Math.floor((state.sampleDeadline - Date.now()) / 1000) : Infinity;
    const setup = seconds < 1 ? {passed: false, infrastructure: 'GATE_BUDGET_LOW'} :
      prepare(state, Number.isFinite(seconds) ? {...repo, gateTimeoutSeconds: Math.min(repo.gateTimeoutSeconds || 900, seconds)} : repo, attempt, log);
    if (!setup.passed) result = {...setup, infrastructure:setup.infrastructure ?? 'GATE_INTERRUPTED'};
    else if (selected) result = runFailedFiles(state, repo, attempt, log, commit, selected, helpers);
    else {
      result = runGate(state, repo, attempt, log, repo.branchGateCommands, {
        LANDER_BRANCH_BASE:before, LANDER_BRANCH_HEAD:commit, LANDER_BRANCH_TASKS:JSON.stringify(tasks)});
      if (!result.infrastructure) {
        const receipt = read(result.receipt);
        if (receipt.base !== commit || receipt.unchanged !== true) result.infrastructure = 'GATE_INTERRUPTED';
      }
    }
  } finally { fs.closeSync(log); }
  const evidence = {...result, base:before, commit, attempt, tasks};
  attempts.push(evidence);
  write(path.join(attempt, 'artifacts/branch-check.json'), evidence);
  return evidence;
}
