// Count native candidates for display. Admission checks remain part of selection only.
import {api} from './joppa.mjs';
import {urgentTag, selectionQuery} from '../planning-joppa/urgent.mjs';
import {childQuery} from '../planning-joppa/child-query.mjs';
import {nativeSummary} from './native-summary.mjs';

const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ?
  Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const count = value => {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid aggregate count');
  return value;
};
const nativeKeys = new Set(['kind', 'parent', 'depth', 'status', 'owner', 'assignee', 'data',
  'data_any', 'data_all', 'data_none', 'in_relation', 'related_to', 'not_data', 'has_tests', 'comment_prefix', 'has_child', 'no_child', 'has_parent', 'no_parent']);
const profileValue=(profile,index,value)=>{
  const label=profile.slot || (typeof profile.selection?.data?.stage==='string'&&profile.selection.data.stage) || `input ${index+1}`;
  const tag=urgentTag(profile), urgentOnly=tag&&(profile.selection?.data?.tags?.includes(tag)||
    profile.selection?.data_any?.tags?.length===1&&profile.selection.data_any.tags[0]===tag);
  const symbol=profile.symbol ?? (urgentOnly?'🔥':undefined);
  return {label,value,...(symbol===undefined?{}:{symbol})};
};
const displayValue=({label,value,symbol},single=false)=>
  `${symbol===undefined?single?'':String(label).replace(/[\x00-\x1f\x7f]/g,' ')+' ':symbol}${value}`;
const countText=values=>{
  const visible=values.filter(({value})=>value!==0);
  if(!visible.length)return '0';
  return visible.length===1?displayValue(visible[0],values.length===1):': '+visible.map(value=>displayValue(value)).join(' · ');
};

export function unknownAvailability(config) {
  const values=(config.inputs || [{}]).map((profile,index)=>profileValue({...config,...profile},index,'?'));
  return {values,text:countText(values)};
}

export async function availableCounts(config, tokenFile, signal, _claimsKnown = true, read = (args) =>
  api({joppa: {url: config.url, mcpCommand: config.mcp_command}}, {tokenFile}, 'joppa_objects', args, {signal})) {
  const started = performance.now(), calls = new Map(), queries = [];
  const profiles = config.inputs?.map(profile => ({...config, ...profile})) || [config];
  const repositories = profiles.map(profile => profile.selection?.data?.repository);
  const scope = profile => JSON.stringify(canonical({selection: {...profile.selection,
    data: {...profile.selection?.data, repository: undefined}}, exclude: profile.exclude_tags, children: profile.exclude_children,
    urgent: profile.urgent_tag, stages: profile.urgent_stages, order: profile.order, dependencies: profile.wait_for_dependencies}));
  const groupedRepositories = profiles.length > 1 && repositories.every(repo => typeof repo === 'string') &&
    profiles.every(profile => scope(profile) === scope(profiles[0]));
  const repositorySlots = profiles.every(profile => typeof profile.slot === 'string' &&
    typeof profile.selection?.data?.repository === 'string' && scope(profile) === scope(profiles[0]));
  const cached = args => {
    const key = JSON.stringify(canonical(args));
    if (!calls.has(key)) calls.set(key, Promise.resolve().then(() => read(args)));
    return calls.get(key);
  };
  const values = await Promise.all(profiles.map(async (profile, index) => {
    let value = 'ERROR';
    try {
      const excluded = profile.exclude_tags || [];
      if (!profile.selection?.kind || Object.keys(profile.selection).some(key => !nativeKeys.has(key)) ||
          !Array.isArray(excluded) || excluded.some(tag => typeof tag !== 'string')) throw new Error('Unsupported count profile');
      let args = childQuery(profile, {...selectionQuery(profile, profile.selection,
        {excludeTags: excluded, candidate: Boolean(profile.wait_for_dependencies)}), workspace: config.workspace});
      delete args.fields; delete args.limit; delete args.order;
      args.group_by = ['tags', 'priority'];
      queries[index] = args;
      if (groupedRepositories) {
        args = {...args, data: {...args.data}};
        delete args.data.repository;
        const allowed = args.data_any?.repository;
        args.data_any = {...args.data_any, repository: [...new Set(repositories)].filter(repo => !allowed || allowed.includes(repo))};
        args.group_by = ['repository', 'tags', 'priority'];
      }
      const result = await cached(args);
      if (!Array.isArray(result.groups) || result.groups.reduce((sum, group) => sum + count(group.count), 0) !== count(result.total))
        throw new Error('Incomplete queue groups');
      value = groupedRepositories ? result.groups.filter(group => group.repository === profile.selection.data.repository)
        .reduce((sum, group) => sum + count(group.count), 0) : result.total;
    } catch { /* Display failures do not change selection or stop the dispatcher. */ }
    return profileValue(profile,index,value);
  }));
  let summary = {};
  if (values.every(entry => Number.isSafeInteger(entry.value))) {
    try { summary = await nativeSummary(queries, cached, profiles.map(urgentTag).filter(Boolean)); }
    catch { summary = {summaryError: true}; }
  }
  return {text: countText(values), values, ...summary, repositorySlots, reads: calls.size, ms: performance.now() - started};
}

export const availabilityLabel = state => `available${state.available?.startsWith(':') ? '' : ' '}${state.available ?? 'checking'}` +
  (state.skipped === undefined ? '' : ` · skipped ${Object.entries(state.skippedReasons || {})
    .map(([code, count]) => `${code}:${count}`).join(' · ') || state.skipped}`);

// A bounded selection proves only a lower bound until it exhausts the queue.
export function admittedAvailability(availability, candidates, complete) {
  const counts=availability.values.map(()=>0);
  for(const candidate of candidates)counts[candidate.input ?? 0]++;
  const values=availability.values.map((entry,index)=>({...entry,
    value:complete||entry.value===0?counts[index]:counts[index]?`${counts[index]}+`:'?'}));
  return {...availability,values,text:countText(values)};
}
