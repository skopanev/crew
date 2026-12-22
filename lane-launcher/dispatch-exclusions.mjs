// Keep native data fields separate from the identity of the selected node.
const need = (ok, message) => {
  if (!ok) throw Object.assign(new Error('DISPATCH_GATE_INVALID: ' + message), {code: 'DISPATCH_GATE_INVALID'});
};
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const address = /^[a-zA-Z][a-zA-Z0-9_-]*:[a-zA-Z0-9_.-]+$/;
const dataEntries = exclusions => Object.entries(validateExclusions(exclusions))
  .filter(([field]) => field !== '$address' && field !== '$parent');

export function validateExclusions(value) {
  need(object(value), 'selection_exclusions must be an object');
  for (const [field, values] of Object.entries(value)) {
    need(Array.isArray(values) && values.every(item => typeof item === 'string' && item.length > 0 &&
      item.trim() === item && !/[\x00-\x1f\x7f]/.test(item)) && new Set(values).size === values.length,
    'exclusion values must be unique nonempty strings');
    if (field === '$address' || field === '$parent') {
      need(values.every(item => address.test(item) && (field !== '$address' || item.startsWith('task:'))),
        'node exclusions need full Task or parent addresses');
      continue;
    }
    need(/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(field) &&
      !field.startsWith('data.') && !field.split('.').some(key => ['__proto__', 'prototype', 'constructor'].includes(key)),
    'exclusions need native data field names without the data prefix');
  }
  return value;
}
export function parseExclusions(lines, {candidate = false} = {}) {
  let exclusions;
  for (const line of lines) {
    let value;
    try { value = JSON.parse(line); }
    catch {
      need(!/"selection_exclusions"\s*:/.test(line), 'malformed selection_exclusions record');
      continue;
    }
    if (!object(value) || !Object.hasOwn(value, 'selection_exclusions')) continue;
    need(exclusions === undefined, 'duplicate selection_exclusions record');
    exclusions = validateExclusions(value.selection_exclusions);
  }
  if (candidate) need(exclusions && !dataEntries(exclusions).length,
    'candidate gate needs one selection_exclusions record with only node keys');
  return exclusions ?? {};
}
export function excludeQuery(query, exclusions = {}) {
  const fields = dataEntries(exclusions).filter(([, values]) => values.length);
  if (!fields.length) return query;
  const merge = original => ({...original, ...Object.fromEntries(fields.map(([field, values]) =>
      [field, [...new Set([...[original?.[field] ?? []].flat(), ...values])]]))});
  return {...query, data_none: merge(query.data_none),
    ...(query.tiers ? {tiers: query.tiers.map(tier => ({...tier, data_none: merge(tier.data_none)}))} : {})};
}
export function excludedData(data, exclusions) {
  return dataEntries(exclusions).some(([field, values]) => {
    const actual = field.split('.').reduce((value, key) => value?.[key], data);
    return [actual].flat().some(value => values.includes(value));
  });
}

export function gateCandidate(task, parent) {
  if (typeof task !== 'string' || !task.startsWith('task:') || !address.test(task) ||
      typeof parent !== 'string' || !address.test(parent))
    throw Object.assign(new Error('DISPATCH_GATE_EXCLUSIONS_UNAVAILABLE: current Task and parent addresses are required'),
      {code: 'DISPATCH_GATE_EXCLUSIONS_UNAVAILABLE'});
  return {$address: task, $parent: parent};
}

// Keep node exclusions for one search, including any cursor restart.
export function nodeExclusions(exclusions = {}) {
  const tasks = new Set(exclusions.$address), parents = new Set(exclusions.$parent);
  return {
    add(values) {
      for (const task of values.$address ?? []) tasks.add(task);
      for (const parent of values.$parent ?? []) parents.add(parent);
    },
    matches(task, parent) {
      if (tasks.has(task)) return true;
      if (!parents.size) return false;
      gateCandidate(task, parent);
      return parents.has(parent);
    },
  };
}
