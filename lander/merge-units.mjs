import {spawnSync} from 'node:child_process';
import {parallelBranchChecks} from './parallel-branches.mjs';

export function mergeUnits(state, repo, heads, root, {branchGates, accepted, failed, deferred, checkBranch, helpers}) {
  const {git, merge, branchUnits} = helpers;
  merge(state, [], repo);
  const interrupted = result => ({accepted: [], failed, pending: result.infrastructure, checked: result});
  const orderedUnits = branchUnits(heads); let samples;
  if (branchGates && repo.branchCheckCapacityCommand && orderedUnits.length) {
    try { samples = parallelBranchChecks(state, repo, orderedUnits, root, null); }
    catch (error) { return interrupted({infrastructure: error.infrastructure || 'GATE_INTERRUPTED', error: error.message}); }
  }
  for (const [index, unit] of orderedUnits.entries()) {
    const before = git(state.checkout,'rev-parse','HEAD');
    // Commit the whole unit to the candidate order only after it survives isolation.
    const combinedState = {...state, mergeOrder: [...(state.mergeOrder ?? [])]};
    const merged = merge(combinedState, unit, repo, false);
    if (merged.infrastructure) return {accepted:[],failed,pending:merged.infrastructure,checked:merged};
    if (merged.conflict) {
      // A prefix conflict proves nothing about the remote target. Use the same merge policy in isolation.
      const isolated = before === state.base ? merged : merge({...state}, unit, repo);
      git(state.checkout, 'reset', '--hard', before);
      git(state.checkout, 'clean', '-fdx');
      if (isolated.infrastructure) return interrupted(isolated);
      // A single descendant tip represents the whole unit. Divergent tips need another check.
      const proven = isolated.conflict && isolated.conflictBase === state.base && isolated.conflictHead;
      for (const item of unit) {
        if (proven) {
          failed[item.address] = 'MERGE_CONFLICT';
          (state.targetConflicts ??= {})[item.address] = {base: state.base, branch: item.branch, tip: isolated.conflictHead};
        } else deferred.set(item.address, {...item, reason: 'BATCH_INTERACTION', base: state.base, before});
      }
    }
    else {
      if (branchGates) {
        const combined = git(state.checkout, 'rev-parse', 'HEAD');
        // Run the branch on the target alone before assigning a failure to it.
        const isolated = samples ? samples[index] : merge({...state}, unit, repo);
        if (isolated.infrastructure) return interrupted(isolated);
        const result = isolated.conflict ? null : samples ? isolated : checkBranch(state, repo, root, state.base,
          unit.map(item => item.address));
        if (result?.infrastructure) return interrupted(result);
        const branchFailed = result && !result.passed && !result.absentTests;
        git(state.checkout, 'reset', '--hard', branchFailed ? before : combined);
        git(state.checkout, 'clean', '-fdx');
        if (branchFailed) {
          for (const item of unit) failed[item.address] = 'BRANCH_GATE_FAIL';
          continue;
        }
      }
      state.mergeOrder = combinedState.mergeOrder;
      accepted.push(...unit);
    }
  }
  if (!accepted.length) return {accepted: [], failed, pending: Object.keys(failed).length ? 'TASK_REJECTED' : 'BATCH_INTERACTION'};
}

// A successful partial landing can resolve an earlier conflict. Require actual unmerged paths on the new target.
function stillConflicts(checkout, target, head) {
  const result = spawnSync('git', ['--no-replace-objects', 'merge-tree', '--write-tree', '--name-only',
    '--no-messages', '-z', target, head], {cwd: checkout, timeout: 30000, encoding: 'utf8',
    env: {...process.env, GIT_NO_LAZY_FETCH: '1'}});
  if (result.error || result.signal || result.status !== 1) return false;
  const [tree, first] = result.stdout.split('\0');
  return /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(tree) && Boolean(first);
}

// A push, a concurrent update or a lost remote can invalidate a previously isolated failure.
export function confirmConflicts(state, remoteHeads) {
  const conflicts = Object.keys(state.failed).filter(address => state.failed[address] === 'MERGE_CONFLICT');
  if (!conflicts.length) return false;
  const pins = new Map(state.pins.map(item => [item.address, item]));
  let refs;
  try {
    refs = remoteHeads(state.checkout, [state.target, ...conflicts.map(address => pins.get(address)?.branch)]);
  } catch { /* Without current refs the original conflict cannot authorize repair. */ }
  const current = refs?.get('refs/heads/' + state.target), checked = new Map();
  for (const address of conflicts) {
    const pin = pins.get(address), proof = state.targetConflicts?.[address];
    if (current && pin && proof?.base === state.base && proof.branch === pin.branch &&
        refs.get('refs/heads/' + pin.branch) === proof.tip) {
      if (current === state.base && !state.landed) continue;
      if (current === state.landed) {
        if (!checked.has(proof.tip)) checked.set(proof.tip, stillConflicts(state.checkout, current, proof.tip));
        if (checked.get(proof.tip)) {
          proof.confirmedTarget = current;
          continue;
        }
      }
    }
    delete state.failed[address];
    (state.deferred ??= []).push({...pin, address, reason: 'BATCH_INTERACTION', base: state.base});
  }
  if (state.pending === 'TASK_REJECTED' && !Object.keys(state.failed).length) state.pending = 'BATCH_INTERACTION';
  return true;
}
