import {batchField, batchReady, batchUrgent} from './flow-batch.mjs';
import {priorBuildRefusal} from '../lander/candidate-policy.mjs';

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
export async function beforeClaim(config, items, anchor, parents) {
  const {batch, repositories} = config;
  if (batch.by !== 'data.repository' || batch.unit_field !== 'data.delivery.branch' || !Array.isArray(repositories)) return items;
  const repo = repositories.find(item => item.id === batchField(anchor, batch.by));
  if (!repo?.redCandidateCache && !repo?.prepushFailure && !repo?.stopAfterReproduction) return items;
  const blocked = priorBuildRefusal(repo);
  const reason = blocked && await blocked(batchHeads(items));
  if (reason === 'GATE_INCOMPLETE') return {pending: reason};
  if (repo.stopAfterReproduction && reason === 'BATCH_INTERACTION') return {pending: reason};
  if (!repo.prepushFailure || reason !== 'PREPUSH_FAILED') return items;
  return smallerBatch(config, items, anchor, parents, blocked);
}
