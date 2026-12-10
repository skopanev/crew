// A red combination is not proof that each of its independently green branches is defective.
import path from 'node:path';

export function resolveBatchFailure(state, repo, heads, failed, root, failures, helpers) {
  const {git, merge, sample, check, branchUnits, write} = helpers;
  const diagnosis = {base: state.base, tasks: heads.map(item => item.address), files: [...failures.keys()], groups: []};
  const persist = () => {
    state.batchInteraction = diagnosis;
    write(path.join(root, 'interaction.json'), diagnosis);
    write(path.join(root, 'lander.json'), state);
  };
  const run = group => {
    if (state.checkDeadline && state.checkDeadline - Date.now() < 60000)
      return {passed: false, infrastructure: 'GATE_BUDGET_LOW'};
    const merged = merge(state, group, repo);
    if (merged.infrastructure) return {...merged, passed: false};
    const result = merged.conflict ? {passed: false, conflict: merged.conflict} : sample(group);
    diagnosis.groups.push({tasks: group.map(item => item.address), ...result});
    persist();
    return result;
  };
  const combined = run(heads);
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
  diagnosis.reason = 'Batch-only failure (interaction); isolated branches passed.';
  let interruption;
  const bisect = units => {
    if (units.length < 2 || interruption) return;
    const middle = Math.ceil(units.length / 2);
    for (const half of [units.slice(0, middle), units.slice(middle)]) {
      const result = run(half.flat());
      if (result.infrastructure) { interruption = result; return; }
      if (!result.passed && half.length > 1) bisect(half);
      // A singleton that contradicted its earlier green sample stays diagnostic evidence.
    }
  };
  bisect(branchUnits(heads));
  persist();
  return {accepted: [], failed, pending: interruption?.infrastructure || 'BATCH_INTERACTION',
    checked: interruption || combined, batchInteraction: diagnosis};
}
