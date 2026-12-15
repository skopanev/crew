// Inspect an existing shared index. This module never requests indexing or watching.
async function value(call, name, args) {
  const reply = await call('tools/call', {name, arguments: args}, 30);
  if (reply.isError) throw new Error('Shared CBM refused ' + name);
  const result = reply.structuredContent ?? JSON.parse(reply.content.find(row => row.type === 'text').text);
  if (!result || typeof result !== 'object' || Array.isArray(result) || result.error)
    throw new Error('Shared CBM returned no valid ' + name + ' result');
  return result;
}

export async function readSharedIndex(call, repo, config) {
  const project = config.cbmProject;
  const available = new Set((await call('tools/list', {})).tools?.map(tool => tool.name));
  for (const name of ['index_status', 'check_index_coverage', 'search_code', 'search_graph']) {
    if (!available.has(name)) throw new Error('Shared CBM lacks read tool ' + name);
  }
  const status = await value(call, 'index_status', {project, format: 'json', diagnostics: 'summary'});
  if (status.status !== 'ready' || status.project !== project || status.root_path !== repo)
    throw new Error('Shared CBM index is not ready for the configured project and root');
  const coverage = await value(call, 'check_index_coverage', {project, format: 'json',
    scopes: ['.'], scope_limit: 5, path_limit: 5});
  if (coverage.project !== status.project || coverage.signal !== 'best_effort' || !Array.isArray(coverage.scopes))
    throw new Error('Shared CBM returned no coverage for the configured project');
  for (const [name, args] of [['search_code', {pattern: 'import', mode: 'files', match_limit: 1}],
    ['search_graph', {query: 'main', limit: 1}]]) {
    const reply = await call('tools/call', {name, arguments: {project, ...args, format: 'json'}}, 30);
    if (reply.isError) throw new Error('Shared CBM refused ' + name);
  }
  console.log(`[sync] ${project}: read-only CBM ready; generation ${status.indexed_at ?? 'unknown'}; ` +
    `coverage ${coverage.signal}, ${coverage.scope_total ?? 'unknown'} recorded scope issues`);
  console.log('[sync] Index time does not prove freshness. Check exact-path coverage and the current checkout; ' +
    'use rg and file reads for gaps, changed paths or unknown freshness.');
  return {status, coverage};
}
