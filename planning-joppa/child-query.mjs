// Compile configured child conditions into the native parent query.
import {nativeChildFilter} from './child-filter.mjs';
import {isDeepStrictEqual} from 'node:util';

const list = value => value == null ? [] : [value].flat();
const unique = values => values.filter((value,index) => !values.slice(0,index).some(other => isDeepStrictEqual(value,other)));

function combine(left, right) {
  const result = {...left,...right};
  for (const key of ['has_child','no_child']) {
    const values = unique([...list(left[key]),...list(right[key])]);
    if (values.length > 10) throw new Error('Configured child filters exceed the native ten-filter limit');
    if (values.length) result[key] = values.length === 1 ? values[0] : values;
  }
  return list(result.has_child).some(filter => list(result.no_child).some(other => isDeepStrictEqual(filter,other))) ? null : result;
}

export function childBlockers(value) {
  const {nativeFilter, exceptTag, unless} = nativeChildFilter(value);
  return {unless, blockers: exceptTag ? [
    {...nativeFilter, filled: ['assignee']},
    {...nativeFilter, not_data: {delivery: {state: 'pending'}, tags: [exceptTag]}},
  ] : [nativeFilter]};
}

// An unless condition applies to all exclusions that name the same child filter.
export function childQuery(config, query, {priority} = {}) {
  const groups = [];
  for (const value of list(config.exclude_children)) {
    const {blockers,unless} = childBlockers(value);
    let group = groups.find(group => isDeepStrictEqual(group.unless,unless));
    if (!group) groups.push(group = {unless,blockers:[]});
    group.blockers.push(...blockers);
  }
  let phases = [{}];
  if (config.priority_children) {
    const rule = nativeChildFilter(config.priority_children);
    if (rule.exceptTag || rule.unless) throw new Error('priority_children needs plain native child filters');
    phases = priority === undefined ? [{has_child:rule.nativeFilter},{no_child:rule.nativeFilter}] :
      [{[priority ? 'has_child' : 'no_child']:rule.nativeFilter}];
  }
  const compile = phase => {
    let clauses = [phase];
    for (const {unless,blockers} of groups) {
      clauses = clauses.flatMap(clause => {
        if (unless && list(clause.has_child).some(filter => isDeepStrictEqual(filter,unless))) return [clause];
        return (unless ? [{has_child:unless},{no_child:blockers}] : [{no_child:blockers}])
          .map(branch => combine(clause,branch)).filter(Boolean);
      });
    }
    return unique(clauses);
  };
  if (!groups.length && !config.priority_children) return query;
  const {tiers,...base} = query;
  const ordered = phases.flatMap(phase => (tiers || [{}]).flatMap(tier =>
    compile(phase).map(clause => combine(tier,clause)).filter(Boolean)));
  if (ordered.length > 10) throw new Error('Configured selection exceeds the native ten-tier limit');
  if (!tiers && ordered.length === 1) return {...base,...ordered[0]};
  return {...base,tiers:ordered};
}

// Later tag profiles cannot admit a node rejected by an earlier matching profile.
export function missingProfileTags(profiles, index) {
  let missing = [[]];
  for (const {profile} of profiles.slice(0,index).filter(entry =>
    isDeepStrictEqual(entry.profile.selection.data?.stage, profiles[index].profile.selection.data?.stage))) {
    const tags = profile.selection.data?.tags;
    missing = tags?.length ? missing.flatMap(values => tags.map(tag => unique([...values,tag]))) : [];
  }
  return unique(missing);
}
