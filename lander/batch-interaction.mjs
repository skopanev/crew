import {checkEnd} from './check-clock.mjs';
// A red combination is not proof that each of its independently green branches is defective.
import path from 'node:path';
import {gateReserve} from './gate-runner.mjs';
import {pendingCases, rememberDiagnosis} from './interrupted-gate.mjs';
import {checkBranch, sampleCommand, verifiedRows} from './branch-check.mjs';

// Removing the only branch that added a test file leaves no focused command to run.
// Verify the original failure, its reproduction and the isolated pass before spending the full gate.
function omittedFile(state, repo, failures, combined, remaining, helpers) {
  const {git, interaction: {owner, full, isolated}} = helpers;
  if (failures.size !== 1 || !isolated?.passed || isolated.workerProof) return;
  const [[file, names]] = failures;
  if (names.size !== 1) return;
  const [test] = names, marker = test.match(/ > (\[test_id:[A-Za-z0-9_-]+\])(?: |$)/)?.[1];
  if (!marker) return;
  try {
    const entry = ref => git(state.checkout, '--literal-pathspecs', 'ls-tree', ref, '--', file);
    const commit = git(state.checkout, 'rev-parse', 'HEAD'), blob = entry(full.commit);
    if (!/^100(?:644|755) blob /.test(blob) || entry(state.base) || entry(commit) ||
        entry(combined.commit) !== blob || entry(isolated.commit) !== blob ||
        !owner.some(item => entry(item.head) === blob) || remaining.some(item => entry(item.head)) ||
        git(state.checkout, 'cat-file', 'blob', full.commit + ':' + file).split(marker).length !== 2) return;
    for (const result of [full, combined, isolated]) {
      const passed = result === isolated;
      const rows = verifiedRows(state, result, repo, helpers, passed, result === full);
      const matches = rows?.filter(row => row.test.includes(marker));
      if (matches?.length !== 1 || matches[0].file !== file || matches[0].test !== test ||
          matches[0].outcome !== (passed ? 'pass' : 'fail') ||
          rows.some(row => row.outcome === 'fail' && row.test !== test)) return;
    }
    return {file, marker, commit};
  } catch { return; }
}

// A command exit or a cached row alone cannot prove that the original test failed again.
function verifyBatchReport(state, repo, result, failures, helpers, full, allowAbsent = false) {
  const incomplete = 'GATE_INCOMPLETE';
  try {
    if (!result.receipt || result.workerProof || result.incomplete) return incomplete;
    const original = helpers.interaction.full;
    const files = [...failures.keys()], receipts = result.receipts ?? [result.receipt];
    const split = !full && !repo.failureSampleCommand;
    if (receipts.at(-1) !== result.receipt || receipts.length > (split ? files.length : 1) ||
        split && result.passed && receipts.length !== files.length) return incomplete;
    const rows = [];
    for (const [index, file] of receipts.entries()) {
      const receipt = helpers.read(file);
      if (receipt.checks?.some(check => check.timed_out || check.exit_code === 124)) return 'GATE_TIMEOUT';
      if (receipt.interrupted || receipt.execution_finished === false ||
          receipt.checks?.some(check => [125, 126, 127, 130, 137, 143].includes(check.exit_code))) return 'GATE_INTERRUPTED';
      if (receipt.tree !== original.tree || !full && file === original.receipt) return incomplete;
      if (!full && (receipt.commands?.length !== 1 ||
          receipt.commands[0] !== sampleCommand(repo, split ? [files[index]] : files))) return incomplete;
      const passed = index < receipts.length - 1 || result.passed;
      const verified = verifiedRows(state, {...result, receipt: file}, repo, {git: helpers.git, read: () => receipt}, passed, full);
      if (!verified || split && verified.some(row => row.file !== files[index])) return incomplete;
      for (const row of verified) rows.push(row);
    }
    const has = (file, test, outcome) => rows.some(row => row.file === file && row.test === test && row.outcome === outcome);
    if (full || result.passed) {
      const ok = allowAbsent && !full
        ? !rows.some(row => row.outcome === 'fail') && [...failures].every(([file, tests]) => tests.size &&
            rows.some(row => row.file === file && row.outcome === 'pass') &&
            [...tests].every(test => rows.every(row => row.file !== file || row.test !== test || row.outcome === 'pass')))
        : [...failures].every(([file, tests]) => tests.size && [...tests].every(test => has(file, test, full ? 'fail' : 'pass')));
      if (!ok) return incomplete;
    } else if (!rows.some(row => row.outcome === 'fail' && failures.get(row.file)?.has(row.test) &&
        result.failedTests?.includes(row.test))) return incomplete;
  } catch { return incomplete; }
}

export function resolveBatchFailure(state, repo, heads, failed, root, failures, helpers) {
  const {git, merge, sample, check, branchUnits, write} = helpers;
  const tree = helpers.interaction.full.tree;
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
    if (checkEnd(state) && checkEnd(state) - Date.now() < 60000)
      return {passed: false, infrastructure: 'GATE_BUDGET_LOW'};
    const original = group === heads;
    // Keep ignored setup files only on the exact clean checkout from the verified full gate.
    const reuse = original && git(state.checkout, 'rev-parse', 'HEAD') === full.commit &&
      git(state.checkout, 'rev-parse', 'HEAD^{tree}') === tree &&
      !git(state.checkout, 'status', '--porcelain', '--untracked-files=all');
    const merged = reuse ? {} : merge(state, group, repo);
    if (merged.infrastructure) return {...merged, passed: false};
    if (original && (merged.conflict || git(state.checkout, 'rev-parse', 'HEAD^{tree}') !== tree))
      return {passed: false, infrastructure: 'GATE_INTERRUPTED'};
    let result = merged.conflict ? {passed: false, conflict: merged.conflict} : sample(group, deadline);
    if (original && !result.infrastructure && git(state.checkout, 'rev-parse', 'HEAD^{tree}') !== tree)
      result = {...result, passed: false, infrastructure: 'GATE_INTERRUPTED'};
    if (original && result.passed && !result.receipt)
      result = {...result, passed: false, infrastructure: 'GATE_INCOMPLETE'};
    // A verified, finished green command can still omit a requested case.
    if (result.infrastructure === 'GATE_INTERRUPTED' && result.receipt) {
      let rows;
      try { rows = verifiedRows(state, {...result, infrastructure: undefined}, repo, helpers, true, false); }
      catch { /* Unverified interruptions remain retryable. */ }
      // An omitted unit can own the case. Only the combined sample owes every original case.
      if (rows && missingCases(rows)) result = original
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
  const reject = (reason, result) => {
    const checked = {...result, passed: false, infrastructure: reason};
    return reason === 'GATE_INCOMPLETE' ? stop(reason, checked) : {accepted: [], failed, pending: reason, checked};
  };
  const full = helpers.interaction.full;
  const fullError = verifyBatchReport(state, repo, full, failures, helpers, true);
  if (fullError) return reject(fullError, full);
  helpers.interaction.verified = true;
  if (repo.interruptedGateGuard) {
    try {
      rememberDiagnosis(state, repo, (state.mergeOrder?.length ? state.mergeOrder : heads).map(item => item.head), failures, git);
      state.probedBase = state.base;
    } catch (error) {
      full.guardError = diagnosis.guardError = 'GATE_GUARD_UNAVAILABLE';
      console.error('GATE_GUARD_UNAVAILABLE: ' + (error?.message || 'failed to write probe record'));
      persist();
    }
  }
  const combined = run(heads);
  if (combined.infrastructure === 'GATE_INCOMPLETE') return stop(combined.infrastructure, combined);
  if (combined.infrastructure) return {accepted: [], failed, pending: combined.infrastructure,
    checked: full.guardError ? {...combined, guardError: full.guardError} : combined};
  // The full report can change while the sample runs. Recheck it before choosing either path.
  const changed = verifyBatchReport(state, repo, full, failures, helpers, true);
  if (changed) return reject(changed, full);
  const sampleError = verifyBatchReport(state, repo, combined, failures, helpers, false);
  if (sampleError) return reject(sampleError, combined);
  if (combined.passed) {
    diagnosis.status = 'NOT_REPRODUCED_ON_COMBINED';
    const confirmations = state.confirmationChecks ??= {};
    if (helpers.interaction.noFull || confirmations[tree]) {
      persist();
      return {accepted: [], failed, pending: 'CANDIDATE_NOT_GREEN', checked: combined, batchInteraction: diagnosis};
    }
    confirmations[tree] = 1;
    // One green focused sample permits a new full gate, never publication on its own.
    if (state.redFullChecks) delete state.redFullChecks[tree];
    persist();
    if (helpers.confirmFull) {
      const confirmed = helpers.confirmFull();
      if (confirmed.accepted?.length) { diagnosis.confirmation = confirmed.checked; persist(); }
      return {...confirmed, failed: {...failed, ...confirmed.failed}};
    }
    const checked = check(state, repo, heads, root, true);
    diagnosis.confirmation = checked;
    persist();
    return {accepted: checked.passed ? heads : [], failed, checked,
      ...(checked.passed ? {} : {pending: checked.infrastructure || (checked.compilerFailure ? 'BUILD_FAILED' : 'CANDIDATE_NOT_GREEN')})};
  }
  if (!combined.failedTests?.length) return stop('GATE_INCOMPLETE', combined);
  if (repo.stopAfterReproduction) {
    // Reproduction proves a batch failure. It does not identify a branch.
    diagnosis.status = 'REPRODUCED_ON_COMBINED';
    diagnosis.full = helpers.interaction.full;
    diagnosis.heads = heads.map(item => item.head).sort();
    diagnosis.reason = 'Branch isolation is disabled. Change a head or the base before checking this batch again.';
    return stop('BATCH_INTERACTION', combined);
  }
  const isolated = helpers.isolate(combined);
  if (isolated) return isolated;
  diagnosis.status = 'BATCH_ONLY_FAILURE';
  diagnosis.reason = 'The combined sample failed without an isolated failure.';
  const units = branchUnits(heads);
  const deadline = () => checkEnd(state) && checkEnd(state) - gateReserve(repo);
  // Try the unique exact match first. Keep the two-probe limit and the original merge order.
  if (helpers.interaction.noFull || units.length < 2) return stop('BATCH_INTERACTION', combined);
  const owner = units.find(group => group.includes(helpers.interaction?.owner?.[0]));
  const tail = units.slice(-2).reverse();
  const probes = owner ? [owner, tail.find(group => group !== owner)] : tail;
  let unit, remaining, result, absent;
  for (unit of probes) {
    if (deadline() !== undefined && Date.now() >= deadline()) return stop('GATE_BUDGET_LOW', combined);
    remaining = heads.filter(item => !unit.includes(item));
    diagnosis.omitted = unit.map(item => item.address);
    result = run(remaining, deadline());
    if (result.infrastructure) return stop(result.infrastructure, result);
    if (result.passed && result.receipt) break;
    if (unit === owner && result.passed && !result.receipt) {
      absent = omittedFile(state, repo, failures, combined, remaining, helpers);
      if (absent) {
        diagnosis.omittedFile = absent;
        persist();
        break;
      }
    }
  }
  if (!absent && (!result.passed || !result.receipt)) return stop('BATCH_INTERACTION', combined);
  const checked = check(state, repo, remaining, root, true);
  diagnosis.confirmation = checked;
  if (!checked.passed) return stop(checked.interactionRefusal || checked.infrastructure || (checked.prepushFailure ? 'PREPUSH_FAILED' :
    checked.incomplete ? 'GATE_INCOMPLETE' : checked.compilerFailure ? 'BUILD_FAILED' : 'CANDIDATE_NOT_GREEN'), checked);
  let rows;
  try { rows = verifiedRows(state, checked, repo, helpers, true, true); }
  catch { /* Missing or inconsistent evidence cannot confirm a split. */ }
  const confirmed = rows && (absent
    ? checked.commit === absent.commit && rows.some(row => row.outcome === 'pass') &&
      !rows.some(row => row.file === absent.file || row.test.includes(absent.marker))
    : checked.commit === result.commit && !missingCases(rows));
  if (!confirmed)
    return stop('GATE_INCOMPLETE', {...checked, passed: false});
  diagnosis.status = 'REDUCED_BATCH_PASSED';
  persist();
  return {accepted: remaining, failed, checked,
    deferred: unit.map(({address}) => ({address, reason: 'BATCH_INTERACTION'}))};
}

// Recheck the current merged tree before spending another full gate, including on resume.
export function probeInterrupted(state, repo, heads, root, commit, tree, helpers) {
  if (repo.interruptedGateGuard === undefined || !heads.length || state.probedBase === state.base) return;
  let failures;
  try { failures = pendingCases(repo, heads.map(item => item.head), state.base, true); }
  catch { return {infrastructure: 'GATE_GUARD_UNAVAILABLE'}; }
  if (!failures.size) return;
  if (repo.failureReviewFolder || !(repo.failureSampleCommand || repo.notReproduced?.command))
    return {infrastructure: 'GATE_GUARD_UNAVAILABLE'};
  state.branchChecks ??= [];
  const sample = checkBranch({...state, combinedSample: true, allowAbsentProbe: true}, repo, root, state.base,
    heads.map(item => item.address), failures, helpers);
  if (sample.infrastructure) return sample;
  const error = sample.commit !== commit || helpers.git(state.checkout, 'rev-parse', 'HEAD') !== commit
    ? 'GATE_INTERRUPTED'
    : verifyBatchReport(state, repo, sample, failures, {...helpers, interaction: {full: {tree}}}, false, true);
  if (error) return {...sample, passed: false, infrastructure: error};
  if (!sample.passed) return {...sample, interactionRefusal: 'BATCH_INTERACTION',
    probe: [...failures].map(([file, names]) => [file, [...names]])};
}
