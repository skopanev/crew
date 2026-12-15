const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// Only system relations control dependencies. Flow relations remain available for display.
const SYSTEM_RELATIONS = new Set(['depends_on', 'related']);
const relationLinks = relations => Object.entries(relations || {}).filter(([relation]) => SYSTEM_RELATIONS.has(relation))
  .flatMap(([relation, group]) => (group?.edges || []).map(edge => ({blocking: relation === 'depends_on', relation,
    revision: edge.revision ?? null, target: edge.to})));

export function normalizeDetail(args, value) {
  const result = {...value};
  if (typeof result.status === 'string') result.status = {tone: result.status, label: result['status.label'] ?? null};
  delete result['status.label'];
  for (const key of ['computed', 'process', 'result', 'remote_links', 'remote_review_required', 'current_revision',
    'present', 'files', 'references', 'remote_links_revision']) {
    if (result[key] === null) delete result[key];
  }
  if (!object(result.document)) {
    if (!object(result.data) || !Number.isSafeInteger(result.revision) || result.revision < 1) {
      throw new Error('Joppa object detail is incomplete');
    }
    result.document = {revision: result.revision, parent: result.parent ?? null, present: result.present ?? true,
      data: result.data, links: relationLinks(result.relations)};
    result.current_revision ??= result.revision;
  }
  result.address ??= args.address;
  result.kind ??= result.address.split(':', 1)[0];
  result.historical ??= result.document.revision !== undefined && result.document.revision !== result.current_revision;
  result.process = {...result.process};
  result.annotations = {...result.annotations};
  result.files ??= [];
  result.references ??= [];
  result.remote_links_revision ??= 0;
  return result;
}
