import {rememberRemaining} from './batch-continuation.mjs';
import {checkEnd} from './check-clock.mjs';
import {rememberDiagnosis} from './interrupted-gate.mjs';
import {mergeUnits} from './merge-units.mjs';
import {evidenceGate} from './failure-review.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {checkBranch as sampleBranch, introducedTests, confirmedSampleFailure, confirmationCases, confirmsCases} from './branch-check.mjs';
import {parallelBranchChecks} from './parallel-branches.mjs';
import {failedTestsByFile, suspectsFirst} from './failure-attribution.mjs';
import {isolateCompiler} from './compiler-isolation.mjs';
import {compilerOwners} from './compiler-failure.mjs';
import {resolveBatchFailure} from './batch-interaction.mjs';
import {gateBudget} from './gate-runner.mjs';
export function evaluateCandidate(state, repo, heads, root, helpers) {
  const {git, merge, read, check, branchUnits, tolerates} = helpers;
  const deferred = new Map();
  const checkBranch = (...args) => sampleBranch(...args, helpers);
function incompleteCandidate(state, repo, heads, root, checked) {
  const failed = {}, files = checked.incomplete.files;
  const pending = result => ({accepted: [], failed, pending: result.infrastructure || 'GATE_INCOMPLETE',
    checked: {...result, passed: false, incomplete: result.incomplete ?? checked.incomplete}});
  if (!files.length || repo.noNewRed || !(repo.failureSampleCommand || repo.notReproduced?.command)) return pending(checked);
  const reserve = gateBudget(repo) + (repo.prepushTimeoutSeconds || 0) * 1000 + 60000;
  const deadline = Math.min(Date.now() + Math.min(repo.branchCheckTimeoutSeconds ?? 1200, 1200) * 1000,
    checkEnd(state) ? checkEnd(state) - reserve : Infinity);
  state.branchChecks ??= [];
  const focused = {...state, branchChecks: state.branchChecks, sampleDeadline: deadline};
  const units = branchUnits(heads), selected = new Map(), changed = new Map();
  for (const unit of units) {
    const paths = new Set();
    for (const item of unit) {
      if (Date.now() >= deadline) return pending({infrastructure: 'GATE_BUDGET_LOW'});
      for (const file of git(state.checkout, 'diff', '--name-only', '-z', `${state.base}...${item.head}`).split('\0'))
        paths.add(file);
    }
    changed.set(unit, paths);
  }
  for (const file of files) {
    if (Date.now() >= deadline) return pending({infrastructure: 'GATE_BUDGET_LOW'});
    const owners = units.filter(unit => changed.get(unit).has(file));
    if (owners.length !== 1 || !/^100(?:644|755) blob /.test(
      git(state.checkout, '--literal-pathspecs', 'ls-tree', state.base, '--', file))) return pending(checked);
    const unit = owners[0];
    selected.set(unit, [...(selected.get(unit) ?? []), file]);
  }
  for (const [unit, missing] of selected) {
    const sample = new Map(missing.map(file => [file, new Set()]));
    const mergedBase = merge(state, [], repo);
    if (mergedBase.infrastructure) return pending(mergedBase);
    const baseline = checkBranch(focused, repo, root, state.base, [], sample);
    if (!baseline.passed || baseline.infrastructure) return pending(baseline);
    const merged = merge(state, unit, repo);
    if (merged.infrastructure) return pending(merged);
    if (merged.conflict) return pending(checked);
    const isolated = checkBranch(focused, repo, root, state.base, unit.map(item => item.address), sample);
    const proof = {tasks: unit.map(item => item.address), files: missing, baseline, isolated};
    (state.incompleteChecks ??= []).push(proof);
    if (isolated.infrastructure) return pending(isolated);
    const incomplete = isolated.incomplete?.files;
    const reproduced = incomplete?.length && incomplete.every(file => missing.includes(file));
    if (!reproduced && !isolated.failedTests?.length) return pending(isolated);
    for (const item of unit) failed[item.address] = reproduced ? 'BRANCH_INCOMPLETE' : 'BRANCH_GATE_FAIL';
    helpers.write(path.join(root, 'lander.json'), {...state, failed: {...state.failed, ...failed}});
  }
  const remaining = heads.filter(item => !failed[item.address]);
  if (!remaining.length) return {accepted: [], failed, pending: 'TASK_REJECTED', checked};
  // One reduced full gate can publish. Its refusal never starts another full search in this run.
  const result = checkedCandidate(state, repo, remaining, root, {confirmation: true});
  return {...result, failed: {...failed, ...result.failed}};
}
function diagnoseFiles(heads, failed, full, failures, introduced, noFull = false) {
  const sampling = introduced.length ? {...state, introducedTests: introduced, branchChecks: state.branchChecks ??= []} : state;
  const interaction = {full, noFull};
  const sample = (group, sampleDeadline) => checkBranch(group === heads
    ? {...sampling, combinedSample: true} : {...state, sampleDeadline},
    repo, root, state.base, group.map(item => item.address), failures);
  const tips = state.mergeOrder;
  const result = resolveBatchFailure(state, repo, heads, failed, root, failures, {...helpers, interaction, sample,
    confirmFull: noFull ? null : () => checkedCandidate(state, repo, heads, root, {confirmation: true}),
    isolate: combined => isolateFiles(heads, failed, failures, sampling, interaction, combined)});
  if (repo.interruptedGateGuard && interaction.verified && result.pending === 'GATE_INTERRUPTED' &&
      !state.fullCheckHistory.some(row => row.attempt === result.checked?.attempt)) {
    try { rememberDiagnosis(state, repo, tips.map(item => item.head), failures, git); }
    catch { result.checked.guardError = 'GATE_GUARD_UNAVAILABLE'; }
  }
  return result;
}
// Continue with reduced groups only if the target and isolated branches cannot explain the failure.
function isolateFiles(heads, failed, failures, sampling, interaction, combined) {
  const interrupted = result => ({accepted: [], failed, pending: result.infrastructure, checked: result}), target = merge(state, [], repo);
  if (target.infrastructure) return interrupted(target);
  const baseline = checkBranch(sampling, repo, root, state.base, [], failures);
  if (baseline.infrastructure) return interrupted(baseline);
  if (!baseline.passed && !baseline.absentTests)
    return {accepted: [], failed, pending: 'BASELINE_RED', checked: baseline};
  const units = suspectsFirst(state, branchUnits(heads), failures, git, interaction, combined);
  const parallel = Boolean(repo.branchCheckCapacityCommand), deadline = parallel ? Date.now() + repo.branchCheckTimeoutSeconds * 1000 : null;
  let cases, excluded = false, remaining = heads;
  for (let index = 0; index < units.length;) {
    let results;
    if (units.length === 1) results = [combined];
    else if (parallel) {
      try { results = parallelBranchChecks(sampling, repo, !index && interaction.first ? units.slice(0, 1) : units.slice(index), root, failures, deadline); }
      catch (error) { return interrupted({infrastructure: error.infrastructure || 'GATE_INTERRUPTED', error: error.message}); }
    } else {
      const unit = units[index], isolated = merge({...state}, unit, repo);
      results = [isolated.infrastructure || isolated.conflict ? isolated :
        checkBranch(sampling, repo, root, state.base, unit.map(item => item.address), failures)];
    }
    const red = []; let firstInfra = null;
    for (const result of results) {
      const unit = units[index++];
      if (unit === interaction.owner) interaction.isolated = result;
      if (result.infrastructure) { if (!firstInfra || firstInfra.infrastructure === 'GATE_INCOMPLETE') firstInfra = result; continue; }
      if (result.conflict || result.passed || result.absentTests) continue;
      if (!confirmedSampleFailure(sampling, repo, unit, failures, combined, baseline, result, helpers)) {
        firstInfra ??= {...result, infrastructure: 'GATE_INCOMPLETE'}; continue;
      }
      red.push({unit, result});
      for (const item of unit) failed[item.address] = 'BRANCH_GATE_FAIL';
    }
    if (!red.length) { if (firstInfra) return interrupted(firstInfra); continue; }
    remaining = heads.filter(item => !failed[item.address]);
    if (!remaining.length) return {accepted: [], failed, pending: 'TASK_REJECTED'};
    if (!excluded) {
      const proofs = red.map(({result, unit}) => confirmationCases(sampling, interaction.full ?? interaction.probe, baseline, result, unit, remaining, repo, helpers));
      if (proofs.every(Boolean)) cases = proofs[0];
    }
    const confirm = !excluded && cases && index < units.length;
    excluded = true;
    state.failed = {...state.failed, ...failed};
    state.proven = Object.keys(state.failed).filter(id => state.failed[id] === 'BRANCH_GATE_FAIL');
    helpers.write(path.join(root, 'lander.json'), state);
    if (interaction.noFull) {
      if (firstInfra && results.some(r => r.retainCheckout)) return interrupted(firstInfra);
      return {accepted: [], failed, pending: 'TASK_REJECTED', checked: interaction.full};
    }
    rememberRemaining(state, remaining, cases);
    if (firstInfra && results.some(r => r.retainCheckout)) return interrupted(firstInfra);
    if (!confirm && !firstInfra) continue;
    const reduced = checkedCandidate(state, repo, remaining, root, {confirmation: true, ...(cases ? {requiredCases: cases} : {})});
    return {...reduced, ...(!reduced.accepted?.length && !Object.keys(reduced.failed || {}).length && !reduced.deferred?.length ? {refusedHeads: remaining.map(i => i.head)} : {}), failed: {...failed, ...reduced.failed}};
  }
  if (!excluded) return null;
  const result = checkedCandidate(state, repo, remaining, root, {afterSamples: true, requiredCases: cases});
  return {...result, ...(!result.accepted?.length && !Object.keys(result.failed || {}).length && !result.deferred?.length ? {refusedHeads: remaining.map(i => i.head)} : {}), failed: {...failed, ...result.failed}};
}
function isolateProbe(heads, failed, checked) {
  const failures = new Map(checked.probe.map(([file, names]) => [file, new Set(names)]));
  let introduced;
  try { introduced = introducedTests(state, checked.commit, failures, git); }
  catch { return {accepted: [], failed, pending: 'GATE_INTERRUPTED', checked: {...checked, infrastructure: 'GATE_INTERRUPTED'}}; }
  return isolateFiles(heads, failed, failures, {...state, introducedTests: introduced}, {probe: checked}, checked)
    ?? {accepted: [], failed, checked, pending: checked.interactionRefusal};
}
function checkedCandidate(state, repo, heads, root, options = {}) {
  const {branchGates, confirmation, requiredCases, afterSamples} = options, secondFull = Boolean(confirmation || afterSamples), accepted = [], failed = {};
  const interrupted = result => ({accepted: [], failed, pending: result.infrastructure, checked: result});
  const stop = mergeUnits(state, repo, heads, root, {branchGates, accepted, failed, deferred, checkBranch, helpers});
  if (stop) return stop;
    if (repo.failureReviewFolder) return evidenceGate(state, repo, accepted, failed, root, helpers, confirmation ? null : remaining => checkedCandidate(state, repo, remaining, root, {confirmation: true}));
  const checked = check(state, repo, accepted, root, true);
  if (checked.probe && !repo.stopAfterReproduction && !secondFull) return isolateProbe(accepted, failed, checked);
  if (checked.interactionRefusal) return {accepted: [], failed, checked, pending: checked.interactionRefusal};
  if (checked.prepushFailure) return {accepted: [], failed, checked, pending: 'PREPUSH_FAILED'};
  if (checked.compilerFailure) {
    if (checked.compilerFailure.proof) {
      checked.compilerFailure.attribution = 'unresolved';
      checked.compilerFailure.heads = accepted.map(item => item.head).sort();
    } else checked.compilerFailure = compilerOwners(state, accepted, checked.compilerFailure, git);
    if (checked.infrastructure) return interrupted(checked);
    const diagnosis = isolateCompiler(state, repo, accepted, root, checked, {...helpers, noFull: secondFull});
    if (!diagnosis.unit) return {accepted:[], failed, pending:diagnosis.pending, checked};
    if (checked.compilerFailure.proof) Object.assign(checked.compilerFailure, {attribution: 'single_branch', owners: diagnosis.unit.map(({address, branch, head}) => ({address, branch, head}))});
    for (const item of diagnosis.unit) failed[item.address] = 'BRANCH_GATE_FAIL';
    const remaining = accepted.filter(item => !failed[item.address]);
    helpers.write(path.join(root, 'lander.json'), {...state, failed:{...state.failed, ...failed}});
    if (secondFull || !remaining.length) return {accepted:[], failed, pending:'TASK_REJECTED', checked};
    const reduced = checkedCandidate(state, repo, remaining, root, {confirmation: true});
    return {...reduced, failed:{...failed, ...reduced.failed}};
  }
  if (checked.infrastructure) return interrupted(checked);
  if (checked.passed && [state.requiredCases, requiredCases].some(list => list?.length && !confirmsCases(state, checked, list, repo, helpers)))
    return {accepted: [], failed, pending: 'GATE_INCOMPLETE',
      checked: {...checked, passed: false, error: 'The full report does not confirm the isolated cases.'}};
  if (checked.passed) return {accepted, failed, checked};
  if (checked.incomplete) {
    if (secondFull) return {accepted: [], failed, pending: 'GATE_INCOMPLETE', checked};
    const result = incompleteCandidate(state, repo, accepted, root, checked);
    return {...result, failed: {...failed, ...result.failed}};
  }
  if (repo.failureSampleCommand || repo.notReproduced?.command && !repo.noNewRed) {
    const receipt = checked.receipt && read(checked.receipt);
    const log = checked.receipt && path.join(path.dirname(checked.receipt), 'test-report', 'native.log');
    const tests = receipt?.base === checked.commit && receipt.unchanged === true &&
      failedTestsByFile(receipt.test_report?.results, log && fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
    if (tests?.size) {
      let introduced;
      try {
        introduced = introducedTests(state, checked.commit, tests, git);
        if (introduced.length && (!receipt.execution_finished || receipt.interrupted || receipt.test_report?.error))
          return interrupted({passed:false, infrastructure:'GATE_INTERRUPTED'});
      }
      catch { return interrupted({passed:false, infrastructure:'GATE_INTERRUPTED'}); }
      return diagnoseFiles(accepted, failed, checked, tests, introduced, secondFull);
    }
    if (repo.failureSampleCommand) return {accepted:[], failed, pending: afterSamples ? 'TASK_REJECTED' : 'CANDIDATE_NOT_GREEN', checked};
  }
  if (confirmation) return {accepted: [], failed, pending: 'CANDIDATE_NOT_GREEN', checked};
  if (afterSamples) return {accepted:[], failed, pending:'TASK_REJECTED', checked};
  if (!branchGates && repo.branchGateCommands)
    return checkedCandidate(state, repo, heads.filter(item => !deferred.has(item.address)), root, {branchGates: true});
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
  const isolated = result.receipt && read(result.receipt);
  if (!result.conflict && isolated?.base === result.commit && isolated?.unchanged === true && !green(result)) {
    const rejected = new Set(unit.map(item => item.address));
    const remaining = accepted.filter(item => !rejected.has(item.address));
    const excluded = {...failed, ...Object.fromEntries(unit.map(item => [item.address, 'BRANCH_GATE_FAIL']))};
    if (!remaining.length) return {accepted: [], failed: excluded, pending: 'TASK_REJECTED', checked: result};
    const confirmed = checkedCandidate(state, repo, remaining, root, {confirmation: true});
    if (red && confirmed.checked && !confirmed.checked.compilerFailure && green(confirmed.checked)) {
      confirmed.accepted = remaining.filter(item => !confirmed.failed[item.address]);
      delete confirmed.pending;
    }
    return {...confirmed, failed: {...excluded, ...confirmed.failed}};
  }
  return {accepted:[], failed, pending:'CANDIDATE_NOT_GREEN', checked};
}
  const result = helpers.restoredProbe ? isolateProbe(heads, {}, helpers.restoredProbe) : checkedCandidate(state, repo, heads, root);
  return {...result, deferred: [...deferred.values(), ...(result.deferred ?? [])]};
}
