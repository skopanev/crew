import path from 'node:path';
import {branchUnits} from './candidate-policy.mjs';
import {checkMergeConflict} from './merge-conflict.mjs';
import {parallelBranchChecks} from './parallel-branches.mjs';

function recordConflict(state, failed, item, tip) {
  failed[item.address] = 'MERGE_CONFLICT';
  (state.targetConflicts ??= {})[item.address] = {base: state.base, branch: item.branch, tip};
}

// Keep multi-task units and uncertain evidence on the normal merge path.
export function prefilterConflicts(state, repo, units, failed, remoteHeads) {
  const conflicts = new Set();
  for (const unit of units) {
    const [item] = unit;
    if (unit.length !== 1 || !item.branch || item.branch === state.target) continue;
    const memo = state.selection?.base === state.base ? state.selection.checks : null;
    let conflict = memo?.[item.head];
    if (conflict === undefined) {
      const result = checkMergeConflict(state.checkout, state.base, item.head, {migrationRenumber: Boolean(repo.migrationRenumber)});
      conflict = result.ok && result.conflict;
      if (memo && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(item.head)) memo[item.head] = result.ok ? conflict : null;
    }
    if (conflict === true) conflicts.add(item);
  }
  if (!conflicts.size) return units;
  let refs;
  try { refs = remoteHeads(state.checkout, [state.target, ...Array.from(conflicts, item => item.branch)]); }
  catch { return units; }
  if (refs.get('refs/heads/' + state.target) !== state.base) return units;
  return units.filter(([item]) => {
    if (!conflicts.has(item) || refs.get('refs/heads/' + item.branch) !== item.head) return true;
    recordConflict(state, failed, item, item.head);
    return false;
  });
}

export function mergeUnits(state, repo, heads, root, {branchGates, accepted, failed, deferred, checkBranch, helpers}) {
  const {git, merge, branchUnits} = helpers;
  merge(state, [], repo);
  const interrupted = result => ({accepted: [], failed, pending: result.infrastructure, checked: result});
  const parallel = branchGates && repo.branchCheckCapacityCommand;
  const units = branchUnits(heads);
  const orderedUnits = parallel ? prefilterConflicts(state, repo, units, failed, helpers.remoteHeads) : units;
  let samples;
  if (parallel && orderedUnits.length) {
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
        if (proven) recordConflict(state, failed, item, isolated.conflictHead);
        else deferred.set(item.address, {...item, reason: 'BATCH_INTERACTION', base: state.base, before});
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

// Recheck only whole units with the original delivery evidence. Diagnostic omissions have no pins.
function deferredUnits(state, items) {
  const claimed = new Map(items.map(item => [item.address, item.document.data]));
  const valid = value => typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
  if (!valid(state.landed)) return [];
  return branchUnits(state.deferred).filter(unit => {
    const {branch, head} = unit[0];
    if (!branch || !valid(head) || branch === state.target ||
        new Set(unit.map(item => item.address)).size !== unit.length ||
        items.filter(item => item.document.data.delivery?.branch === branch).length !== unit.length) return false;
    return unit.every(item => {
      const data = claimed.get(item.address), delivery = data?.delivery;
      return item.reason === 'BATCH_INTERACTION' && item.base === state.base && valid(item.before) &&
        item.head === head && delivery?.head === head && delivery.branch === branch &&
        delivery.target === state.target && data.commit === head && !state.failed[item.address] &&
        !state.pins.some(pin => pin.address === item.address);
    });
  });
}

// Never reset the checkout that supplied the successful gate and push evidence.
function recheckDeferred(state, remoteHeads, {repo, items, create, merge, cleanup}) {
  const units = deferredUnits(state, items);
  if (!units.length) return false;
  const unchanged = groups => {
    const refs = remoteHeads(state.checkout, [state.target, ...groups.map(([pin]) => pin.branch)]);
    if (refs.get('refs/heads/' + state.target) !== state.landed) return [];
    return groups.filter(([pin]) => refs.get('refs/heads/' + pin.branch) === pin.head);
  };
  const pending = unchanged(units);
  if (!pending.length) return false;
  const parent = path.dirname(state.checkout), proven = [];
  const copy = create({...repo, path:state.checkout, targetBranch:state.target}, parent, 'conflict');
  try {
    copy.base = state.landed;
    copy.verifyDeferred = true;
    for (const unit of pending) {
      const result = merge(copy, unit, repo);
      if (result.infrastructure || result.retainCheckout) {
        copy.checked = result;
        return false;
      }
      if (result.conflict && result.conflictBase === state.landed && result.conflictHead === unit[0].head)
        proven.push(unit);
    }
  } finally { cleanup(copy, parent, repo.cleanupCommand); }
  if (!proven.length) return false;
  const confirmed = unchanged(proven).flat();
  if (!confirmed.length) return false;
  for (const {address, branch, head} of confirmed) {
    state.failed[address] = 'MERGE_CONFLICT';
    state.pins.push({address, branch, head});
    (state.targetConflicts ??= {})[address] = {base:state.landed, branch, tip:head, confirmedTarget:state.landed};
  }
  state.deferred = state.deferred.filter(item => !confirmed.includes(item));
  return true;
}

// A push, a concurrent update or a lost remote can invalidate a previously isolated failure.
export function confirmConflicts(state, remoteHeads, helpers) {
  const conflicts = Object.keys(state.failed).filter(address => state.failed[address] === 'MERGE_CONFLICT');
  let promoted = false;
  if (state.landed && state.deferred?.length) {
    try { promoted = recheckDeferred(state, remoteHeads, helpers); }
    catch (error) { console.error('Lander deferred merge unavailable: ' + error.message); }
  }
  if (!conflicts.length) return promoted;
  const pins = new Map(state.pins.map(item => [item.address, item]));
  let refs;
  try {
    refs = remoteHeads(state.checkout, [state.target, ...conflicts.map(address => pins.get(address)?.branch)]);
  } catch { /* Without current refs the original conflict cannot authorize repair. */ }
  const current = refs?.get('refs/heads/' + state.target), checked = new Map();
  for (const address of conflicts) {
    const pin = pins.get(address), proof = state.targetConflicts?.[address];
    if (current && current === state.landed && proof?.base === current && proof.confirmedTarget === current &&
        pin && pin.head === proof.tip && pin.branch === proof.branch && refs.get('refs/heads/' + pin.branch) === pin.head) continue;
    if (current && pin && proof?.base === state.base && proof.branch === pin.branch &&
        refs.get('refs/heads/' + pin.branch) === proof.tip) {
      if (current === state.base && !state.landed) continue;
      if (current === state.landed) {
        if (!checked.has(proof.tip)) {
          const result = checkMergeConflict(state.checkout, current, proof.tip,
            {migrationRenumber: Boolean(helpers?.repo?.migrationRenumber)});
          checked.set(proof.tip, result.ok && result.conflict);
        }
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
