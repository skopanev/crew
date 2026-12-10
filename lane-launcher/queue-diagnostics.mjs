// Count each diagnostic reason over the native union of input scopes.
import {selectionQuery} from '../planning-joppa/urgent.mjs';
import {childBlockers} from '../planning-joppa/child-query.mjs';
import {nativeUnion} from './native-summary.mjs';

const list = value => value == null ? [] : [value].flat();
const count = value => {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid diagnostic count');
  return value;
};
const baseQuery = profile => {
  const query = selectionQuery(profile, profile.selection, {candidate: false});
  for (const key of ['fields', 'limit', 'order', 'cursor', 'count', 'group_by', 'assignee']) delete query[key];
  return query;
};

export async function queueDiagnostics(profiles, read) {
  const reads = new Map(), reasons = {}, jobs = [];
  const query = args => {
    const key = JSON.stringify(args);
    if (!reads.has(key)) reads.set(key, Promise.resolve().then(() => read(args)));
    return reads.get(key);
  };
  const failed = () => { reasons.COUNT_ERROR = (reasons.COUNT_ERROR || 0) + 1; };
  const addCount = (code, queries) => {
    if (!queries.length) return;
    jobs.push((async () => {
      const result = await query(nativeUnion(queries, {count: true}));
      const value = count(result.total);
      if (value) reasons[code] = value;
    })().catch(failed));
  };
  const entries = profiles.map(profile => ({profile, base: baseQuery(profile)}));
  const groups = new Map();
  for (const entry of entries) {
    const key = JSON.stringify([entry.profile.exclude_tags || [], entry.profile.parentStages || null]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  if (groups.size === 1) {
    const {profile} = entries[0], stages = profile.parentStages;
    jobs.push((async () => {
      const result = await query(nativeUnion(entries.map(entry => entry.base),
        {group_by: ['assignee', 'tags', ...(stages ? ['parent.data.stage'] : [])]}));
      if (!Array.isArray(result.groups) || result.groups.reduce((sum, group) => sum + count(group.count), 0) !== count(result.total))
        throw new Error('Incomplete diagnostic groups');
      const add = (code, value) => { reasons[code] = (reasons[code] || 0) + value; };
      for (const group of result.groups) {
        if (group.assignee) { add('CLAIMED', group.count); continue; }
        if (stages && !stages.includes(group['parent.data.stage'])) add('PARENT_STAGE', group.count);
        if (group.tags !== null && !Array.isArray(group.tags)) throw new Error('Invalid diagnostic tags');
        for (const tag of profile.exclude_tags || []) if (group.tags?.includes(tag)) add('TAG:' + tag, group.count);
      }
    })().catch(failed));
  } else {
    addCount('CLAIMED', entries.map(({base}) => ({...base, filled: [...list(base.filled), 'assignee']})));
    const tags = [...new Set(profiles.flatMap(profile => profile.exclude_tags || []))];
    for (const tag of tags) addCount('TAG:' + tag, entries.filter(({profile}) => profile.exclude_tags?.includes(tag))
      .map(({base}) => ({...base, assignee: '', data_all: {...base.data_all,
        tags: [...new Set([...list(base.data_all?.tags), tag])]}})));
    addCount('PARENT_STAGE', entries.filter(({profile}) => profile.parentStages).map(({base, profile}) =>
      ({...base, assignee: '', no_parent: [...list(base.no_parent), {data_any: {stage: profile.parentStages}}]})));
  }
  addCount('DEPENDENCIES', entries.filter(({profile}) => profile.wait_for_dependencies)
    .map(({base}) => ({...base, assignee: '', blocked: true})));
  const children = entries.flatMap(({profile, base}) => list(profile.exclude_children).flatMap(value => {
    const {blockers, unless} = childBlockers(value);
    return blockers.map(blocker => ({...base, assignee: '', has_child: [...list(base.has_child), blocker],
      ...(unless ? {no_child: [...list(base.no_child), unless]} : {})}));
  }));
  addCount('CHILD_BLOCKED', children);
  await Promise.all(jobs);
  for (const code of Object.keys(reasons)) if (reasons[code] === 0) delete reasons[code];
  return {reasons, reads: reads.size, checkedAt: new Date().toISOString()};
}
