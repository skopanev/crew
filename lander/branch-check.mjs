import fs from 'node:fs';
import path from 'node:path';

// Bind a new case to a literal marker in the same tracked file at both pinned revisions.
export function introducedTests(state, commit, failures, git) {
  const cases = [];
  for (const [file, names] of failures) {
    for (const test of names) {
      const marker = test.match(/ > (\[test_id:[A-Za-z0-9_-]+\])(?: |$)/)?.[1];
      if (!marker) continue;
      const regular = ref => /^100(?:644|755) blob /.test(
        git(state.checkout, '--literal-pathspecs', 'ls-tree', ref, '--', file));
      if (!regular(state.base) || !regular(commit)) continue;
      const contains = ref => git(state.checkout, 'cat-file', 'blob', ref + ':' + file).includes(marker);
      if (!contains(state.base) && contains(commit)) cases.push({file, test, marker, commit});
    }
  }
  return cases;
}

// A single new failure can identify one branch before the other serial samples.
// An uncertain file or result keeps the normal search.
export function canConfirmRemainder(state, baseline, isolated, unit, remaining, {git, read}) {
  const cases = state.introducedTests;
  if (cases?.length !== 1 || !remaining.length || baseline?.commit !== state.base) return false;
  const {file, test, marker, commit} = cases[0];
  const full = state.fullCheckHistory?.at(-1);
  if (full?.commit !== commit || !full.receipt || !isolated.receipt ||
      baseline.absentTests?.length !== 1 || baseline.absentTests[0] !== test ||
      isolated.failedTests?.length !== 1 || isolated.failedTests[0] !== test) return false;
  try {
    for (const result of [full, isolated]) {
      const receipt = read(result.receipt), rows = receipt.test_report?.results;
      if (receipt.base !== result.commit || receipt.unchanged !== true || receipt.execution_finished !== true ||
          receipt.interrupted || receipt.test_report?.error || !Array.isArray(rows) ||
          receipt.checks?.at(-1)?.exit_code !== 1) return false;
      const matches = rows.filter(row => row.outcome === 'fail' || row.test?.includes(marker));
      if (matches.length !== 1 || matches[0].outcome !== 'fail' || matches[0].test !== test ||
          matches[0].file !== file) return false;
    }
    const entry = ref => git(state.checkout, '--literal-pathspecs', 'ls-tree', ref, '--', file);
    const original = entry(state.base), changed = entry(commit);
    if (!original || !changed || original === changed || entry(isolated.commit) !== changed ||
        git(state.checkout, 'cat-file', 'blob', commit + ':' + file).split(marker).length !== 2) return false;
    return unit.some(item => entry(item.head) === changed) &&
      remaining.every(item => entry(item.head) === original);
  } catch { return false; }
}

function runFailedFiles(state, repo, attempt, log, commit, failures, {runGate, read, git}) {
  const absentTests = [];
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
        !rows.length || rows.some(row => !files.includes(row.file))) return {...result, passed:false, infrastructure:'GATE_INTERRUPTED'};
    const interrupted = {...result, passed:false, infrastructure:'GATE_INTERRUPTED'};
    const introduced = state.introducedTests?.filter(item => names.has(item.test)) ?? [];
    if (introduced.length) {
      if (!receipt.execution_finished || receipt.test_report.error || receipt.interrupted) return interrupted;
      for (const {file, test, marker} of introduced) {
        const present = git(state.checkout, 'cat-file', 'blob', commit + ':' + file).includes(marker);
        const matches = rows.filter(row => row.test === test);
        if (present) {
          if (matches.length !== 1 || matches[0].file !== file || !['pass','fail'].includes(matches[0].outcome))
            return interrupted;
        } else {
          if (matches.length || rows.some(row => row.test?.includes(marker)) ||
              !rows.some(row => row.file === file && row.outcome === 'pass')) return interrupted;
          absentTests.push(test);
          names.delete(test);
        }
      }
    }
    const outcomes = new Map(rows.filter(row => names.has(row.test)).map(row => [row.test, row.outcome]));
    const failedTests = rows.filter(row => row.outcome === 'fail').map(row => row.test);
    if (failedTests.length) {
      if (introduced.length && !failedTests.some(test => names.has(test))) return interrupted;
      return {passed:false, receipt:result.receipt, failedTests};
    }
    if (!names.size && files.some(file => !rows.some(row => row.file === file && row.outcome === 'pass')))
      return {...result, passed: false, infrastructure: 'GATE_INCOMPLETE'};
    if ([...names].some(name => outcomes.get(name) !== 'pass')) return {...result, passed:false, infrastructure:'GATE_INTERRUPTED'};
    if (!result.passed) return {...result, passed:false, infrastructure:'GATE_INTERRUPTED'};
    // The sample confirms these cases. Landing still requires a full gate.
    result = {...result, passed:true};
  }
  return absentTests.length ? {...result, passed:false, absentTests} : result;
}

export function checkBranch(state, repo, root, before, tasks, failures = null, helpers) {
  const {git, prepare, runGate, read, write} = helpers;
  const commit = git(state.checkout, 'rev-parse', 'HEAD');
  const selected = failures && [...failures].filter(([file]) => /^100(?:644|755) blob /.test(
    git(state.checkout, '--literal-pathspecs', 'ls-tree', commit, '--', file)));
  if (state.introducedTests?.some(item => !selected?.some(([file]) => file === item.file)))
    return {passed:false, infrastructure:'GATE_INTERRUPTED'};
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
  const evidence = {...result, base:before, commit, attempt, tasks, introducedTests:state.introducedTests};
  attempts.push(evidence);
  write(path.join(attempt, 'artifacts/branch-check.json'), evidence);
  return evidence;
}
