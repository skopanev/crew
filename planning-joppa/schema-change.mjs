// A Joppa deploy can change the workspace schema while a flow runs. The flow continues when the new schema keeps
// each definition that the old schema gave to the types that the flow uses: nothing is removed, nothing is tightened.
// Text for authors may change. A limit may grow. A list may grow.
const AUTHOR_TEXT = new Set(['title', 'question']);
const LIMITS = new Set(['max_length', 'max_tests', 'max_results', 'title_max_length', 'title_preview_length', 'field_max_length']);
// A key that the old definition did not have makes the new definition narrower when it appears.
const TIGHTENING = new Set(['from', 'values', 'parents', 'role', 'done', ...LIMITS]);
// The schema omits these flags when they are false.
const FLAGS = new Set(['required', 'key_write']);
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function definitionLosses(was, now, path, lost = new Set()) {
  if (plain(was)) {
    if (!plain(now)) { lost.add(path); return lost; }
    for (const [key, value] of Object.entries(was)) {
      if (AUTHOR_TEXT.has(key)) continue;
      if (key === 'required_fields') {
        if (!(key in now)) lost.add(`${path}.required_fields`);
        continue;
      }
      if (!(key in now)) { lost.add(`${path}.${key}`); continue; }
      definitionLosses(value, now[key], `${path}.${key}`, lost);
    }
    if ('required_fields' in now) {
      const required = now.required_fields, known = plain(was.required_fields) ? was.required_fields : {};
      if (!plain(required)) lost.add(`${path}.required_fields`);
      else for (const name of Object.keys(required)) if (!(name in known)) lost.add(`${path}: new required field ${name}`);
    }
    for (const flag of FLAGS) if (now[flag] === true && was[flag] !== true) lost.add(`${path}.${flag}`);
    for (const key of TIGHTENING) if (!(key in was) && key in now) lost.add(`${path}.${key}`);
    for (const [name, reference] of Object.entries(plain(now.references) ? now.references : {}))
      if (plain(reference) && reference.required === true && !(plain(was.references?.[name]) && was.references[name].required === true)) lost.add(`${path}.references.${name}.required`);
    return lost;
  }
  if (Array.isArray(was)) {
    if (!Array.isArray(now)) { lost.add(path); return lost; }
    for (const item of was) {
      if (plain(item) && 'name' in item) {
        const match = now.find(other => plain(other) && other.name === item.name);
        if (!match) lost.add(`${path}: ${item.name} is gone`); else definitionLosses(item, match, `${path}.${item.name}`, lost);
      } else if (!now.includes(item)) lost.add(`${path}: ${String(item)} is gone`);
    }
    return lost;
  }
  if (typeof was === 'boolean' || typeof now === 'boolean') { if (was !== now) lost.add(path); return lost; }
  if (typeof was === 'number' && typeof now === 'number') {
    if (LIMITS.has(path.slice(path.lastIndexOf('.') + 1)) ? now < was : now !== was) lost.add(path);
    return lost;
  }
  if (was !== now) lost.add(path);
  return lost;
}

// items: the objects of the flow. extraKinds: the kinds that the flow reads or writes without an object at hand.
export function schemaLosses(before, after, items = [], extraKinds = []) {
  const was = before?.types ?? {}, types = after?.types ?? {}, lost = new Set();
  const kinds = [...new Set([...items.map(item => item?.kind), ...extraKinds].filter(Boolean))].sort();
  for (const kind of kinds) {
    if (!(kind in was)) continue;
    if (!(kind in types)) { lost.add(`type ${kind}`); continue; }
    definitionLosses(was[kind], types[kind], kind, lost);
  }
  for (const name of Object.keys(before?.relations ?? {})) if (!(name in (after?.relations ?? {}))) lost.add(`relation ${name}`);
  definitionLosses(before?.test_results ?? {}, after?.test_results ?? {}, 'test_results', lost);
  if (after?.status_required && !before?.status_required) lost.add('status_required');
  return [...lost].sort();
}
