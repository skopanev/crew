// A trusted gate adds native data_none constraints without replacing the Task selector.
const need = (ok, message) => {
  if (!ok) throw Object.assign(new Error('DISPATCH_GATE_INVALID: ' + message), {code: 'DISPATCH_GATE_INVALID'});
};
const object = value => value && typeof value === 'object' && !Array.isArray(value);
export function validateExclusions(value) {
  need(object(value), 'selection_exclusions must be an object');
  for (const [field, values] of Object.entries(value)) {
    need(/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(field) &&
      !field.startsWith('data.') && !field.split('.').some(key => ['__proto__', 'prototype', 'constructor'].includes(key)),
    'exclusions need native data field names without the data prefix');
    need(Array.isArray(values) && values.every(item => typeof item === 'string' && item.length > 0 &&
      item.trim() === item && !/[\x00-\x1f\x7f]/.test(item)) && new Set(values).size === values.length,
    'exclusion values must be unique nonempty strings');
  }
  return value;
}
export function parseExclusions(lines) {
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
  return exclusions ?? {};
}
export function excludeQuery(query, exclusions = {}) {
  validateExclusions(exclusions);
  if (!Object.values(exclusions).some(values => values.length)) return query;
  const merge = original => ({...original, ...Object.fromEntries(Object.entries(exclusions)
    .filter(([, values]) => values.length).map(([field, values]) =>
      [field, [...new Set([...[original?.[field] ?? []].flat(), ...values])]]))});
  return {...query, data_none: merge(query.data_none),
    ...(query.tiers ? {tiers: query.tiers.map(tier => ({...tier, data_none: merge(tier.data_none)}))} : {})};
}
export function excludedData(data, exclusions) {
  return Object.entries(validateExclusions(exclusions)).some(([field, values]) => {
    const actual = field.split('.').reduce((value, key) => value?.[key], data);
    return [actual].flat().some(value => values.includes(value));
  });
}
