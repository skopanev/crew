// Count native candidates for display. Admission checks remain part of selection only.
import {api} from './joppa.mjs';
import {urgentTag, selectionQuery} from '../planning-joppa/urgent.mjs';

const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ?
  Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const count = value => {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid aggregate count');
  return value;
};
const nativeKeys = new Set(['kind', 'parent', 'depth', 'status', 'owner', 'assignee', 'data',
  'data_any', 'data_all', 'data_none', 'in_relation', 'related_to', 'not_data', 'has_tests', 'comment_prefix']);

export async function availableCounts(config, tokenFile, signal, _claimsKnown = true, read = (args) =>
  api({joppa: {url: config.url, mcpCommand: config.mcp_command}}, {tokenFile}, 'joppa_objects', args, {signal})) {
  const started = performance.now(), calls = new Map();
  const profiles = config.inputs?.map(profile => ({...config, ...profile})) || [config];
  const repositories = profiles.map(profile => profile.selection?.data?.repository);
  const scope = profile => JSON.stringify(canonical({selection: {...profile.selection,
    data: {...profile.selection?.data, repository: undefined}}, exclude: profile.exclude_tags,
    urgent: profile.urgent_tag, stages: profile.urgent_stages, order: profile.order, dependencies: profile.wait_for_dependencies}));
  const groupedRepositories = profiles.length > 1 && repositories.every(repo => typeof repo === 'string') &&
    profiles.every(profile => scope(profile) === scope(profiles[0]));
  const repositorySlots = profiles.every(profile => typeof profile.slot === 'string' &&
    typeof profile.selection?.data?.repository === 'string' && scope(profile) === scope(profiles[0]));
  const values = await Promise.all(profiles.map(async (profile, index) => {
    let value = '?';
    try {
      const excluded = profile.exclude_tags || [];
      if (!profile.selection?.kind || Object.keys(profile.selection).some(key => !nativeKeys.has(key)) ||
          !Array.isArray(excluded) || excluded.some(tag => typeof tag !== 'string')) throw new Error('Unsupported count profile');
      const args = urgentTag(profile) === undefined ? {...profile.selection, workspace: config.workspace, assignee: '',
        ...(profile.wait_for_dependencies ? {blocked: false} : {}),
        ...(excluded.length ? {group_by: ['tags']} : {count: true})} :
        {...selectionQuery(profile, profile.selection, {excludeTags: excluded, candidate: Boolean(profile.wait_for_dependencies)}), workspace: config.workspace, count: true};
      delete args.fields; delete args.limit; delete args.order;
      if (groupedRepositories) {
        args.data = {...args.data};
        delete args.data.repository;
        const allowed = args.data_any?.repository;
        args.data_any = {...args.data_any, repository: [...new Set(repositories)].filter(repo => !allowed || allowed.includes(repo))};
        args.group_by = ['repository', ...(args.group_by || [])];
        delete args.count;
      }
      const key = JSON.stringify(canonical(args));
      if (!calls.has(key)) calls.set(key, Promise.resolve().then(() => read(args)));
      const result = await calls.get(key);
      let total = count(result.total);
      let groups = result.groups;
      if (groupedRepositories) {
        if (!Array.isArray(groups) || groups.some(group => !repositories.includes(group.repository)) ||
            groups.reduce((sum, group) => sum + count(group.count), 0) !== total)
          throw new Error('Incomplete repository groups');
        groups = groups.filter(group => group.repository === profile.selection.data.repository);
        total = groups.reduce((sum, group) => sum + count(group.count), 0);
      }
      if (excluded.length && urgentTag(profile) === undefined) {
        if (!Array.isArray(groups)) throw new Error('Missing aggregate groups');
        let grouped = 0;
        const expected = total;
        total = groups.reduce((sum, group) => {
          const size = count(group.count);
          grouped += size;
          if (group.tags !== null && (!Array.isArray(group.tags) || group.tags.some(tag => typeof tag !== 'string')))
            throw new Error('Invalid aggregate tags');
          return sum + (excluded.some(tag => group.tags?.includes(tag)) ? 0 : size);
        }, 0);
        if (grouped !== expected) throw new Error('Incomplete aggregate groups');
      }
      // The server assignee filter owns this display count. Local recovery does not hide it.
      value = total;
    } catch { /* A display read never changes selection or stops the dispatcher. */ }
    const label = profile.slot || (typeof profile.selection?.data?.stage === 'string' && profile.selection.data.stage) || `input ${index + 1}`;
    return {label, value};
  }));
  const unique = repositorySlots ? [...new Map(values.map(({value}, index) => [repositories[index], value])).values()] : [];
  const total = repositorySlots && unique.every(Number.isSafeInteger) ? unique.reduce((sum, value) => sum + value, 0) : undefined;
  return {text: values.length === 1 ? String(values[0].value) : ': ' + values.map(({label, value}) =>
    `${label.replace(/[\x00-\x1f\x7f]/g, ' ')} ${value}`).join(' · '), values, total, repositorySlots, reads: calls.size, ms: performance.now() - started};
}

export const availabilityLabel = state => `available${state.available?.startsWith(':') ? '' : ' '}${state.available ?? '?'}` +
  (state.skipped === undefined ? '' : ` · skipped ${state.skipped}`);
