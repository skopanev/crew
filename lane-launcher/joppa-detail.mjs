// Digest checks need all authored fields. Only Source digests also include files.
export const CONTRACT_FIELDS = Object.freeze(['revision', 'present', 'parent', 'data', 'relations',
  'remote_links', 'remote_links_revision']);
export const SOURCE_FIELDS = Object.freeze([...CONTRACT_FIELDS, 'files']);
export const HOLDER_FIELDS = Object.freeze(['revision', 'present', 'data.assignee']);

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
    // A selected path is a flat key. An absent value must arrive as an explicit null.
    for (const name of ['data', 'result']) {
      const prefix = name + '.';
      const paths = args.fields?.filter(field => field.startsWith(prefix)) ?? [];
      if (object(result[name]) || !paths.length) continue;
      if (!paths.every(field => Object.hasOwn(result, field))) throw new Error('Joppa selected path is missing');
      const pairs = paths.map(field => [field.slice(prefix.length), result[field]]);
      if (name === 'data' || pairs.some(([, value]) => value != null)) result[name] = Object.fromEntries(pairs);
    }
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
