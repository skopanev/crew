import {batchField, batchItems, batchReady, batchUrgent} from './flow-batch.mjs';
import {pendingCases} from '../lander/interrupted-gate.mjs';
import {priorBuildRefusal, targetLookup} from '../lander/candidate-policy.mjs';
import {readContinuation} from '../lander/batch-continuation.mjs';
import {prefilterConflicts} from '../lander/merge-units.mjs';
import {remoteHeads} from '../lander/git.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {digest} from './common.mjs';

export const batchHeads = items => items.map(item => batchField(item, 'data.delivery.head'));

// Keep one comparison per target and delivery in the dispatch snapshot. Never cache live refs.
export async function conflictSelection(config, members, stats, signal, final = false) {
  const {batch, repositories} = config;
  if (!members.length || batch?.by !== 'data.repository' || batch.unit_field !== 'data.delivery.branch' ||
      !Array.isArray(repositories)) return true;
  const [row] = members, repository = batchField(row, batch.by), repo = repositories.find(item => item.id === repository);
  const branch = batchField(row, batch.unit_field), [head] = batchHeads(members);
  if (!repo?.path || !repo.targetBranch) return true;
  if (final) {
    if (readContinuation(config, repository)) return 'CONTINUATION_CHANGED';
    const prior = stats.prior, scan = stats.mergeChecks?.get(repository);
    const base = (prior?.repository === repository && prior.base) || scan?.base;
    if (!base) return;
    const units = Object.groupBy(members, item => batchField(item, batch.unit_field));
    const branches = Object.keys(units).filter(name => units[name].length === 1);
    let refs;
    try { refs = remoteHeads(repo.path, [repo.targetBranch, ...branches]); }
    catch { return 'BRANCH_UNAVAILABLE'; }
    if (refs.get('refs/heads/' + repo.targetBranch) !== base || scan?.base && scan.base !== base ||
        branches.some(name => refs.get('refs/heads/' + name) !== batchHeads(units[name])[0])) return 'BRANCH_MOVED';
    return;
  }
  if (readContinuation(config, repository)) return true;
  if (config.runs_folder && members.some(item => fs.existsSync(path.join(config.runs_folder, '.merge-returns', 'pending',
      digest([config.workspace, item.address]))))) {
    (stats.waiting ??= {}).MERGE_RETURN_UNCONFIRMED = members.length;
    return false;
  }
  if (members.length !== 1 || !branch || !head) return true;
  const {address, revision} = row, target = repo.targetBranch;
  const snapshots = stats.mergeChecks ??= new Map();
  if (!snapshots.has(repository)) {
    const base = await targetLookup(repo, signal)();
    const prior = stats.prior;
    const reuse = prior?.repository === repository && prior.base === base;
    snapshots.set(repository, {repository, base, checks: reuse ? {...prior.checks} : {}});
  }
  const selection = snapshots.get(repository);
  if (!selection.base) return true;
  const state = {checkout: repo.path, base: selection.base, target, selection};
  const pin = {address, branch, head};
  if (prefilterConflicts(state, repo, [[pin]], {}, remoteHeads).length) {
    if (selection.checks[head]) delete selection.checks[head];
    return true;
  }
  (stats.mergeConflicts ??= []).push({...pin, revision, repository, target, base: selection.base, slot: config.slot});
  (stats.waiting ??= {}).MERGE_CONFLICT = stats.mergeConflicts.length;
  return false;
}

// Keep the anchor and each branch intact. Never ignore a minimum or split a branch.
export async function smallerBatch(config, items, anchor, parents, blocked) {
  const {batch, urgent_tag: tag} = config;
  const unit = item => batchField(item, batch.unit_field);
  const units = new Set(items.map(unit));
  const urgent = new Set(items.filter(item => batchUrgent(item, tag, parents)).map(unit));
  for (const omitted of [...units].reverse()) {
    if (omitted === unit(anchor) || urgent.has(omitted) && urgent.size < units.size) continue;
    const subset = items.filter(item => unit(item) !== omitted);
    if (batchReady(batch, subset, tag, parents) && !await blocked(batchHeads(subset))) return subset;
  }
}

// Recheck the live selection before making a claim. A confirmed claim is immutable.
export async function beforeClaim(config, items, anchor, parents, remaining = [], continuation = null) {
  const {batch, repositories} = config;
  if (batch.by !== 'data.repository' || batch.unit_field !== 'data.delivery.branch' || !Array.isArray(repositories)) return items;
  const repo = repositories.find(item => item.id === batchField(anchor, batch.by));
  if (continuation) {
    const refusal = await priorBuildRefusal(repo)?.(batchHeads(items));
    return refusal ? {pending: refusal} : items;
  }
  if (!repo?.prepushFailure && !repo?.stopAfterReproduction && repo?.interruptedGateGuard === undefined) return items;
  const lookup = targetLookup(repo), blocked = priorBuildRefusal(repo, undefined, lookup);
  const reason = blocked && await blocked(batchHeads(items));
  if (reason === 'GATE_GUARD_UNAVAILABLE' || typeof reason === 'string' && reason.startsWith('GATE_INTERRUPTED ')) return {pending: reason};
  if (!reason && repo.interruptedGateGuard) {
    const unit = item => batchField(item, batch.unit_field);
    let probes;
    try {
      if (!pendingCases(repo, batchHeads(items)).size) return items;
      const base = await lookup();
      if (!base) return items;
      probes = new Set(items.filter(item => pendingCases(repo, batchHeads([item]), base).size).map(unit));
    } catch { return {pending: 'GATE_GUARD_UNAVAILABLE'}; }
    const clean = items.filter(item => !probes.has(unit(item)));
    if (probes.size && clean.includes(anchor) && !items.some(item =>
        probes.has(unit(item)) && batchUrgent(item, config.urgent_tag, parents)) &&
        batchReady(batch, clean, config.urgent_tag, parents) && !await blocked(batchHeads(clean))) return clean;
  }
  if (reason === 'GATE_INCOMPLETE') {
    // Continue the same admission scan. Keep the selected branch and the full branch count.
    const unit = item => batchField(item, batch.unit_field);
    const units = [...new Set(items.map(unit))].reverse();
    const urgent = item => batchUrgent(item, config.urgent_tag, parents);
    const priority = new Set(items.filter(urgent).map(unit));
    for await (const members of remaining) {
      const promote = members.some(urgent);
      for (const omitted of units) {
        if (omitted === unit(anchor) || priority.has(omitted) && !promote) continue;
        const rows = [...items.filter(item => unit(item) !== omitted), ...members];
        const next = batchItems(batch, rows, config.urgent_tag, parents);
        if (next.length !== rows.length || !next.includes(anchor) || new Set(next.map(unit)).size !== batch.size) continue;
        if (!await blocked(batchHeads(next))) return next;
      }
    }
    return {pending: reason};
  }
  if (repo.stopAfterReproduction && reason === 'BATCH_INTERACTION') return {pending: reason};
  if (!repo.prepushFailure || reason !== 'PREPUSH_FAILED') return items;
  return smallerBatch(config, items, anchor, parents, blocked);
}
