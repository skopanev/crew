import {batchField, batchItems, batchReady, batchUrgent} from './flow-batch.mjs';
import {pendingCases} from '../lander/interrupted-gate.mjs';
import {priorBuildRefusal, targetLookup} from '../lander/candidate-policy.mjs';

export const batchHeads = items => items.map(item => batchField(item, 'data.delivery.head'));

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
