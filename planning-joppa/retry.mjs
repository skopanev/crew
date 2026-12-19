// Retry selection reads existing run history. Claims and publication keep their own guards.
const policies = ['always', 'on_revision', 'never'];
export function retryPolicy(config) {
  if (config.repeat !== undefined && typeof config.repeat !== 'boolean') throw new Error('repeat must be boolean');
  const policy = config.retry === undefined ? (config.repeat ? 'always' : 'on_revision') : config.retry;
  if (!policies.includes(policy)) {
    throw new Error('retry must be always, on_revision or never');
  }
  const reasons = config.retry_by_reason;
  if (reasons !== undefined && (!reasons || typeof reasons !== 'object' || Array.isArray(reasons) ||
      Object.entries(reasons).some(([code, value]) => !code.trim() || code !== code.trim() || !policies.includes(value)))) {
    throw new Error('retry_by_reason must map reason codes to always, on_revision or never');
  }
  const delays = config.retry_delay_seconds_by_reason;
  if (delays !== undefined && (!delays || typeof delays !== 'object' || Array.isArray(delays) ||
      Object.entries(delays).some(([code, value]) => !code.trim() || code !== code.trim() || !Number.isSafeInteger(value) || value < 1))) {
    throw new Error('retry_delay_seconds_by_reason must map reason codes to positive integer seconds');
  }
  return policy;
}

// Rebuild the per-AC decision from confirmed releases. Keep the original result and notes intact.
// A claim and its release each add one revision. A different gap breaks the sequence.
export function markRepeatedInvalid(rows, results) {
  const prior = new Map();
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index], address = row.ac;
    if (row.active || !address?.startsWith('ac:')) continue;
    const result = results.get(row.runFolder);
    const previous = prior.get(address);
    prior.delete(address);
    if (row.reasonCode !== 'FLOW_FAILED' || result?.reason_code !== 'FLOW_FAILED' ||
        result.claim_released !== true || result.needs_recovery || result.release_pending ||
        typeof result.reason !== 'string' || !/^INVALID:\s*\S/.test(result.reason) ||
        Object.keys(result.item_revisions ?? {}).length !== 1) continue;
    const revision = result.item_revisions[address];
    if (!Number.isSafeInteger(revision) || revision < 3 || revision !== result.selected_revision) continue;
    if (previous?.revision + 2 === revision && previous.reason === result.reason) {
      row.reasonCode = row.displayStatus = row.stage = 'REPEATED_INVALID';
    }
    prior.set(address, {revision, reason: result.reason});
  }
}

export function retryFilter(config, rows, attempted, cooldowns) {
  const policy = retryPolicy(config), revisions = new Map(), outcomes = new Map();
  for (const key of [...attempted, ...rows.flatMap(row => row.attemptKeys || [row.attemptKey]).filter(Boolean)]) {
    const [address, revision] = JSON.parse(key);
    revisions.set(address, Math.max(revisions.get(address) ?? 0, revision));
  }
  if (config.retry_by_reason || config.retry_delay_seconds_by_reason) for (const row of rows) {
    if (row.active) continue;
    for (const key of row.attemptKeys || [row.attemptKey].filter(Boolean)) {
      const [address, revision] = JSON.parse(key), previous = outcomes.get(address);
      const time = Date.parse(row.end || row.start) || 0;
      if (!previous || revision > previous.revision || revision === previous.revision && time > previous.time) {
        outcomes.set(address, {revision, time, reasonCode: row.reasonCode});
      }
    }
  }
  return (row, detail = {}) => {
    const outcome = outcomes.get(row.address), reason = outcome?.reasonCode;
    const selected = Object.hasOwn(config.retry_by_reason || {}, reason) ? config.retry_by_reason[reason] : policy;
    if (reason === 'REPEATED_INVALID' && selected === 'on_revision') {
      detail.reason = reason;
      return outcome.revision >= row.revision;
    }
    const delay = Object.hasOwn(config.retry_delay_seconds_by_reason || {}, reason) ? config.retry_delay_seconds_by_reason[reason] : 0;
    const until = delay && outcome?.time ? outcome.time + delay * 1000 : 0;
    detail.reason = selected === 'always' ? 'COOLDOWN' : selected === 'never' ? 'RETRY_NEVER' : 'RETRY_ON_REVISION';
    return selected === 'always' ? Math.max(cooldowns.get(row.address) || 0, until) > Date.now() :
      selected === 'never' ? revisions.has(row.address) : (revisions.get(row.address) ?? 0) >= row.revision;
  };
}
