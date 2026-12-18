// A red combination is not proof that each of its independently green branches is defective.
import path from 'node:path';
import {gateBudget} from './gate-runner.mjs';
import {verifiedRows} from './branch-check.mjs';

export function resolveBatchFailure(state, repo, heads, failed, root, failures, helpers) {
  const {git, merge, sample, check, branchUnits, write} = helpers;
  const diagnosis = {base: state.base, tasks: heads.map(item => item.address), files: [...failures.keys()], groups: []};
  const missingCases = rows => [...failures].some(([file, names]) => names.size
    ? [...names].some(test => !rows.some(row => row.file === file && row.test === test && row.outcome === 'pass'))
    : !rows.some(row => row.file === file && row.outcome === 'pass'));
  const persist = () => {
    state.batchInteraction = diagnosis;
    write(path.join(root, 'interaction.json'), diagnosis);
    write(path.join(root, 'lander.json'), state);
  };
  const run = (group, deadline) => {
    if (state.checkDeadline && state.checkDeadline - Date.now() < 60000)
      return {passed: false, infrastructure: 'GATE_BUDGET_LOW'};
    const merged = merge(state, group, repo);
    if (merged.infrastructure) return {...merged, passed: false};
    let result = merged.conflict ? {passed: false, conflict: merged.conflict} : sample(group, deadline);
    // A verified, finished green command can still omit a requested case.
    if (result.infrastructure === 'GATE_INTERRUPTED' && result.receipt) {
      let rows;
      try { rows = verifiedRows(state, {...result, infrastructure: undefined}, repo, helpers, true, false); }
      catch { /* Unverified interruptions remain retryable. */ }
      // An omitted unit can own the case. Only the combined sample owes every original case.
      if (rows && missingCases(rows)) result = group === heads
        ? {...result, infrastructure: 'GATE_INCOMPLETE'}
        : {...result, passed: false, infrastructure: undefined, missingCases: true};
    }
    diagnosis.groups.push({tasks: group.map(item => item.address), ...result});
    persist();
    return result;
  };
  state.branchChecks ??= [];
  const stop = (pending, checked) => {
    diagnosis.pending = pending;
    persist();
    return {accepted: [], failed, pending, checked, batchInteraction: diagnosis};
  };
  const combined = run(heads);
  if (combined.infrastructure === 'GATE_INCOMPLETE') return stop(combined.infrastructure, combined);
  if (combined.infrastructure) return {accepted: [], failed, pending: combined.infrastructure, checked: combined};
  if (combined.passed) {
    diagnosis.status = 'NOT_REPRODUCED_ON_COMBINED';
    const tree = git(state.checkout, 'rev-parse', 'HEAD^{tree}');
    const confirmations = state.confirmationChecks ??= {};
    if (confirmations[tree]) {
      persist();
      return {accepted: [], failed, pending: 'CANDIDATE_NOT_GREEN', checked: combined};
    }
    confirmations[tree] = 1;
    // One green focused sample permits a new full gate, never publication on its own.
    if (state.redFullChecks) delete state.redFullChecks[tree];
    persist();
    const checked = check(state, repo, heads, root, true);
    diagnosis.confirmation = checked;
    persist();
    return {accepted: checked.passed ? heads : [], failed, checked,
      ...(checked.passed ? {} : {pending: checked.infrastructure || (checked.compilerFailure ? 'BUILD_FAILED' : 'CANDIDATE_NOT_GREEN')})};
  }
  diagnosis.status = 'BATCH_ONLY_FAILURE';
  diagnosis.reason = 'The combined sample failed without an isolated failure.';
  const units = branchUnits(heads);
  const deadline = state.checkDeadline && state.checkDeadline - gateBudget(repo) -
    (repo.prepushTimeoutSeconds || 0) * 1000 - 60000;
  // The tail can change when another branch enters the queue. Try at most two single omissions.
  if (units.length < 2 || !combined.failedTests?.length) return stop('BATCH_INTERACTION', combined);
  let unit, remaining, result;
  for (unit of units.slice(-2).reverse()) {
    if (deadline !== undefined && Date.now() >= deadline) return stop('GATE_BUDGET_LOW', combined);
    remaining = heads.filter(item => !unit.includes(item));
    diagnosis.omitted = unit.map(item => item.address);
    result = run(remaining, deadline);
    if (result.infrastructure) return stop(result.infrastructure, result);
    // An absent test file can produce a passing sample without a receipt.
    if (result.passed && result.receipt) break;
  }
  if (!result.passed || !result.receipt) return stop('BATCH_INTERACTION', combined);
  const checked = check(state, repo, remaining, root, true);
  diagnosis.confirmation = checked;
  if (!checked.passed) return stop(checked.interactionRefusal || checked.infrastructure || (checked.prepushFailure ? 'PREPUSH_FAILED' :
    checked.incomplete ? 'GATE_INCOMPLETE' : checked.compilerFailure ? 'BUILD_FAILED' : 'CANDIDATE_NOT_GREEN'), checked);
  let rows;
  try { rows = verifiedRows(state, checked, repo, helpers, true, true); }
  catch { /* Missing or inconsistent evidence cannot confirm a split. */ }
  if (!rows || checked.commit !== result.commit || missingCases(rows))
    return stop('GATE_INCOMPLETE', {...checked, passed: false});
  diagnosis.status = 'REDUCED_BATCH_PASSED';
  persist();
  return {accepted: remaining, failed, checked,
    deferred: unit.map(({address}) => ({address, reason: 'BATCH_INTERACTION'}))};
}
