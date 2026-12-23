import fs from 'node:fs';
import path from 'node:path';
import {equal} from '../lane/bin/gate-files.mjs';
import {load} from '../lane/bin/no-new-red.mjs';
import {parse} from '../lane/bin/test-report.mjs';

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

// A failed command stops the plan before prepush. Verify every executed log and the original XML.
export function verifiedRows(state, result, repo, {git, read}, passed, full) {
  if (!result?.receipt || result.infrastructure || result.incomplete || result.compilerFailure) return null;
  const receipt = read(result.receipt), report = receipt.test_report;
  const proof = result.workerProof;
  if (proof && proof.commit !== result.commit) return null;
  const tree = proof ? proof.tree : git(state.checkout, 'rev-parse', result.commit + '^{tree}');
  if (receipt.base !== result.commit || receipt.tree !== tree ||
      receipt.execution_finished !== true || receipt.interrupted || receipt.passed !== passed ||
      receipt.checks.some(row => row.timed_out !== false) || receipt.checks.at(-1).exit_code !== (passed ? 0 : 1) ||
      !Object.keys(repo.testReport).every(key => report[key] === repo.testReport[key]) ||
      full && !equal(receipt.commands, repo.gateCommands)) return null;
  load(result.receipt, passed ? receipt : {...receipt, commands: receipt.commands.slice(0, receipt.checks.length)});
  const xml = path.join(path.dirname(result.receipt), 'test-report', report.path);
  const rows = parse(fs.readFileSync(xml), report.identity);
  return equal(rows, report.results) ? rows : null;
}

// A red sample on a different case cannot identify the branch that failed the combined check.
export function confirmedSampleFailure(state, repo, unit, failures, combined, baseline, isolated, helpers) {
  try {
    if (!equal(isolated.tasks, unit.map(item => item.address)) || isolated.base !== state.base) return false;
    const red = verifiedRows(state, isolated, repo, helpers, false, false);
    const original = verifiedRows(state, combined, repo, helpers, false, false);
    if (!red || !original) return false;
    const command = helpers.read(isolated.receipt).commands;
    const files = [...failures.keys()].filter(file => red.some(row => row.file === file));
    if (red.some(row => !failures.has(row.file)) || !equal(command, [sampleCommand(repo, files)])) return false;
    return red.some(({file, test, outcome}) => {
      if (outcome !== 'fail' || !failures.get(file)?.has(test) || !isolated.failedTests?.includes(test) ||
          !original.some(row => row.file === file && row.test === test && row.outcome === 'fail')) return false;
      if (!helpers.git(state.checkout, '--literal-pathspecs', 'ls-tree', state.base, '--', file)) return true;
      if (baseline.commit !== state.base) return false;
      return (baseline.receipts ?? [baseline.receipt]).some(receipt => {
        const rows = verifiedRows(state, {...baseline, receipt}, repo, helpers, true, false);
        return rows?.some(row => row.file === file && row.test === test && row.outcome === 'pass') ||
          baseline.absentTests?.includes(test) && rows?.some(row => row.file === file && row.outcome === 'pass') &&
          !rows.some(row => row.test === test);
      });
    });
  } catch { return false; }
}

function exactCase(rows, {test, file, marker}, outcome) {
  const matches = rows.filter(row => row.test.includes(marker));
  return matches.length === 1 && matches[0].test === test && matches[0].file === file && matches[0].outcome === outcome;
}

// Return the obligations for the reduced full gate. Uncertain evidence keeps the ordinary search.
export function confirmationCases(state, source, baseline, isolated, unit, remaining, repo, helpers) {
  if (!remaining.length || baseline?.commit !== state.base || !isolated.failedTests?.length) return null;
  try {
    const original = verifiedRows(state, source, repo, helpers, false, !source.probe);
    // A probe can shorten isolation only if it reproduces every saved case in a single verified report.
    if (source.probe && (source.probe.length !== 1 || source.receipts?.length > 1 ||
        !source.probe[0][1].every(test => original?.some(row => row.file === source.probe[0][0] &&
          row.test === test && row.outcome === 'fail')))) return null;
    const target = verifiedRows(state, baseline, repo, helpers, true, false);
    const sample = verifiedRows(state, isolated, repo, helpers, false, false);
    if (!original || !target || !sample) return null;
    const cases = original.filter(row => row.outcome === 'fail').map(({test, file}) =>
      ({test, file, marker: test.match(/ > (\[test_id:[A-Za-z0-9_-]+\])(?: |$)/)?.[1]}));
    if (!cases.length || cases.length !== isolated.failedTests.length ||
        cases.length !== sample.filter(row => row.outcome === 'fail').length ||
        !cases.every(item => item.marker && item.file && exactCase(original, item, 'fail') &&
          exactCase(sample, item, 'fail') && isolated.failedTests.includes(item.test))) return null;
    if (!state.introducedTests?.length) {
      return baseline.passed && cases.every(item => exactCase(target, item, 'pass')) ? cases : null;
    }
    const {file, test, marker} = cases[0], introduced = state.introducedTests;
    if (cases.length !== 1 || introduced.length !== 1 || introduced[0].commit !== source.commit ||
        introduced[0].test !== test || introduced[0].file !== file || !equal(baseline.absentTests, [test]) ||
        target.some(row => row.test.includes(marker)) ||
        !target.some(row => row.file === file && row.outcome === 'pass')) return null;
    const entry = ref => helpers.git(state.checkout, '--literal-pathspecs', 'ls-tree', ref, '--', file);
    const base = entry(state.base), changed = entry(source.commit);
    const isolatedEntry = isolated.workerProof ? isolated.workerProof.entry : entry(isolated.commit);
    if (!base || !changed || base === changed || isolatedEntry !== changed ||
        helpers.git(state.checkout, 'cat-file', 'blob', source.commit + ':' + file).split(marker).length !== 2 ||
        !unit.some(item => entry(item.head) === changed) || !remaining.every(item => entry(item.head) === base)) return null;
    return [{file, test, marker, introduced: true}];
  } catch { return null; }
}

export function confirmsCases(state, checked, cases, repo, helpers) {
  try {
    const rows = verifiedRows(state, checked, repo, helpers, true, true);
    return rows && cases.every(item => item.introduced
      ? !rows.some(row => row.test.includes(item.marker)) && rows.some(row => row.file === item.file && row.outcome === 'pass')
      : exactCase(rows, item, 'pass'));
  } catch { return false; }
}

export function sampleCommand(repo, files) {
  return [...(repo.failureSampleCommand ?? repo.notReproduced.command), ...files]
    .map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(' ');
}

function runFailedFiles(state, repo, attempt, log, commit, failures, {runGate, read, git}) {
  const absentTests = [], receipts = [];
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
    const command = sampleCommand(repo, files);
    result = runGate(state, repo, fs.mkdtempSync(path.join(attempt, 'file-')), log, [command],
      {test_report: JSON.stringify(repo.testReport)});
    if (state.combinedSample && result.passed && !result.receipt)
      return {...result, passed: false, infrastructure: 'GATE_INCOMPLETE'};
    if (!result.receipt || result.infrastructure) return result;
    if (groups.length > 1) {
      receipts.push(result.receipt);
      result = {...result, receipts};
    }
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
    // A different failure in the same file cannot justify branch isolation.
    if (state.combinedSample && failedTests.length && !rows.some(row =>
      row.outcome === 'fail' && group.some(([file, tests]) => file === row.file && tests.has(row.test))))
      return {...result, passed: false, infrastructure: 'GATE_INCOMPLETE'};
    // For early probe only, a clean passing file without a saved foreign case continues to the full gate.
    const absentOk = state.allowAbsentProbe && result.passed && receipt.execution_finished === true &&
      !receipt.interrupted && !receipt.test_report.error && receipt.passed === true && !failedTests.length &&
      files.every(file => rows.some(row => row.file === file && row.outcome === 'pass')) &&
      group.every(([file, tests]) => [...tests].every(test =>
        rows.every(row => row.file !== file || row.test !== test || row.outcome === 'pass')));
    if (state.combinedSample && !failedTests.length && !absentOk && group.some(([file, tests]) =>
      [...tests].some(test => !rows.some(row => row.file === file && row.test === test && row.outcome === 'pass'))))
      return interrupted;
    if (failedTests.length) {
      if (introduced.length && !failedTests.some(test => names.has(test))) return interrupted;
      return {passed:false, receipt:result.receipt, failedTests, ...(result.receipts ? {receipts} : {})};
    }
    if (!names.size && files.some(file => !rows.some(row => row.file === file && row.outcome === 'pass')))
      return {...result, passed: false, infrastructure: 'GATE_INCOMPLETE'};
    if (!absentOk && [...names].some(name => outcomes.get(name) !== 'pass')) return interrupted;
    if (!result.passed) return interrupted;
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
  // Only a reduced group can legitimately omit a failed file.
  if (state.combinedSample && selected.length !== failures.size)
    return {passed: false, infrastructure: 'GATE_INCOMPLETE'};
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
  // The parent cannot resolve the isolated commit after the worker removes its private clone.
  if (state.isolatedBranchCheck && result.failedTests?.length) {
    const proof = {commit, tree: git(state.checkout, 'rev-parse', commit + '^{tree}')};
    if (state.introducedTests?.length === 1)
      proof.entry = git(state.checkout, '--literal-pathspecs', 'ls-tree', commit, '--', state.introducedTests[0].file);
    evidence.workerProof = proof;
  }
  attempts.push(evidence);
  write(path.join(attempt, 'artifacts/branch-check.json'), evidence);
  return evidence;
}
