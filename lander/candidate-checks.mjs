import fs from 'node:fs';
import path from 'node:path';
import {checkBranch as sampleBranch} from './branch-check.mjs';
import {parallelBranchChecks} from './parallel-branches.mjs';
import {failedTestsByFile} from './failure-attribution.mjs';
import {compilerOwners} from './compiler-failure.mjs';
import {resolveBatchFailure} from './batch-interaction.mjs';

export function evaluateCandidate(state, repo, heads, root, helpers) {
  const {git, merge, read, check, branchUnits, tolerates} = helpers;
  const checkBranch = (...args) => sampleBranch(...args, helpers);
// The full gate runs first. Branch results keep their original order, including when samples run in parallel.
// Owner, 4 Dec 2026 (speed): check first the branches that change files next to the failed tests.
// The order changes only the time to the first culprit. Every branch keeps the same check.
function suspectsFirst(state, units, failures) {
  if (!failures?.size) return units;
  const dirs = [...failures.keys()].map(file => path.dirname(file));
  const score = unit => {
    let best = 0;
    for (const item of unit) {
      let files = [];
      try { files = git(state.checkout, 'diff', '--name-only', `${state.base}...${item.head}`).split('\n').filter(Boolean); }
      catch { continue; }
      for (const file of files) for (const dir of dirs) {
        const a = path.dirname(file).split('/'), b = dir.split('/');
        let shared = 0;
        while (shared < a.length && shared < b.length && a[shared] === b[shared]) shared++;
        best = Math.max(best, failures.has(file) ? 100 : shared);
      }
    }
    return best;
  };
  return units.map((unit, index) => ({unit, index, score: score(unit)}))
    .sort((x, y) => y.score - x.score || x.index - y.index).map(entry => entry.unit);
}
function checkedCandidate(state, repo, heads, root, branchGates = false, failures = null) {
  let accepted = [], failed = {};
  let excluded = false;
  const customSample = Boolean(repo.failureSampleCommand);
  merge(state, [], repo);
  const interrupted = result => ({accepted: [], failed, pending: result.infrastructure, checked: result});
  if (failures) {
    const baseline = checkBranch(state, repo, root, state.base, [], failures);
    if (baseline.infrastructure) return interrupted(baseline);
    if (!baseline.passed) return {accepted:[], failed, pending:'BASELINE_RED', checked:baseline};
  }
  const orderedUnits = suspectsFirst(state, branchUnits(heads), failures);
  let samples;
  if (branchGates && repo.branchCheckCapacityCommand && orderedUnits.length) {
    try { samples = parallelBranchChecks(state, repo, orderedUnits, root, failures); }
    catch (error) { return interrupted({infrastructure: error.infrastructure || 'GATE_INTERRUPTED', error: error.message}); }
  }
  for (const [index, unit] of orderedUnits.entries()) {
    const before = git(state.checkout,'rev-parse','HEAD');
    const merged = merge(state, unit, repo, false);
    if (merged.infrastructure) return {accepted:[],failed,pending:merged.infrastructure,checked:merged};
    if (merged.conflict) {
      git(state.checkout,'reset','--hard',before);
      git(state.checkout,'clean','-fdx');
      for (const item of unit) failed[item.address] = 'MERGE_CONFLICT';
    }
    else {
      if (branchGates && (!excluded || failures)) {
        const combined = git(state.checkout, 'rev-parse', 'HEAD');
        // Run the branch on the target alone before assigning a failure to it.
        const isolated = samples ? samples[index] : merge(state, unit, repo);
        if (isolated.infrastructure) return interrupted(isolated);
        const result = isolated.conflict ? null : samples ? isolated : checkBranch(state, repo, root, state.base,
          unit.map(item => item.address), failures);
        if (result?.infrastructure) return interrupted(result);
        const branchFailed = result && !result.passed;
        git(state.checkout, 'reset', '--hard', branchFailed ? before : combined);
        git(state.checkout, 'clean', '-fdx');
        if (branchFailed) {
          for (const item of unit) failed[item.address] = 'BRANCH_GATE_FAIL';
          if (failures) excluded = true;
          continue;
        }
      }
      accepted.push(...unit);
    }
  }
  if (!accepted.length) return {accepted:[], failed, pending:'TASK_REJECTED'};
  if (failures && !excluded) return resolveBatchFailure(state, repo, accepted, failed, root, failures,
    {...helpers, sample: group => checkBranch(state, repo, root, state.base, group.map(item => item.address), failures)});
  const checked = check(state, repo, accepted, root, true);
  if (checked.compilerFailure) {
    checked.compilerFailure = compilerOwners(state, accepted, checked.compilerFailure, git);
    return {accepted: [], failed, pending: 'BUILD_FAILED', checked};
  }
  if (checked.infrastructure) return interrupted(checked);
  if (checked.passed) return {accepted, failed, checked};
  if (failures) return {accepted:[], failed, pending:excluded ? 'TASK_REJECTED' : 'CANDIDATE_NOT_GREEN', checked};
  if (customSample || repo.notReproduced?.command && !repo.noNewRed) {
    const receipt = checked.receipt && read(checked.receipt);
    const log = checked.receipt && path.join(path.dirname(checked.receipt), 'test-report', 'native.log');
    const tests = receipt?.base === checked.commit && receipt.unchanged === true &&
      failedTestsByFile(receipt.test_report?.results, log && fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
    if (tests?.size) return checkedCandidate(state, repo, heads, root, true, tests);
    if (customSample) return {accepted:[], failed, pending:'CANDIDATE_NOT_GREEN', checked};
  }
  if (!branchGates && repo.branchGateCommands) {
    return checkedCandidate(state, repo, heads, root, true);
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
  const isolated = result.receipt && read(result.receipt);
  if (!result.conflict && isolated?.base === result.commit && isolated?.unchanged === true && !green(result)) return {accepted:[], failed:{...failed,
    ...Object.fromEntries(unit.map(item => [item.address, 'BRANCH_GATE_FAIL']))}, pending:'TASK_REJECTED', checked:result};
  return {accepted:[], failed, pending:'CANDIDATE_NOT_GREEN', checked};
}
  return checkedCandidate(state, repo, heads, root);
}
