import {readDetails} from '../lane-launcher/joppa-api.mjs';
import {dependencyFields} from '../lane-launcher/dependencies.mjs';
import {nodeAssignee, nodePages} from '../lane-launcher/joppa-nodes.mjs';

// Never admit a prefix from a discarded cursor. The reader clears its cache on a failed request.
async function collect(readPage, query, signal) {
  for (let attempt = 1; ; attempt++) {
    const revisions = new Map();
    let total;
    try {
      const read = async (tool, args) => {
        signal?.throwIfAborted();
        const page = await readPage(tool, args);
        // Validate the raw entries before nodePages removes repeated addresses.
        total ??= page.total;
        if (page.total !== total || !Number.isSafeInteger(total) || total < 0)
          throw new Error('Selection snapshot needs a consistent total');
        for (const {address, revision} of page.items) {
          if (typeof address !== 'string' || !address.includes(':') || !Number.isSafeInteger(revision) ||
              revision < 1 || revisions.has(address)) throw new Error('Invalid selection snapshot entry');
          revisions.set(address, revision);
        }
        return page;
      };
      for await (const page of nodePages(read, {...query, fields: ['revision']}, {initialLimit: 25, maxRestarts: 0})) {
        signal?.throwIfAborted();
        if (page.next_cursor && !page.items.length) throw new Error('Empty selection page with a cursor');
      }
      if (revisions.size !== total) throw new Error('Incomplete selection snapshot');
      return revisions;
    } catch (error) {
      signal?.throwIfAborted();
      if (attempt >= 5 || !String(error.message).includes('object list changed, start again without cursor')) throw error;
    }
  }
}

// Use the same projection for discovery and the strict dependency check in this attempt.
export function snapshotReader(profile, tokenFile, signal, snapshots) {
  const required = dependencyFields(profile);
  return async (addresses, fields) => {
    const found = await readDetails(profile.url, tokenFile, {workspace: profile.workspace}, addresses,
      {mcpCommand: profile.mcp_command, signal, requireProjection: true, fields: [...new Set([...fields, ...required])]});
    signal?.throwIfAborted();
    // Cache only the matching revision when its turn arrives. Never seed a later prerequisite early.
    return (address, revision) => {
      const node = found.get(address);
      if (!node || node.archived) return node;
      if (node.address !== address || node.kind !== address.split(':')[0] || node.historical !== false ||
          node.current_revision !== revision || node.document?.revision !== revision) return undefined;
      if (node.document.present === true && !nodeAssignee(node)) {
        const key = JSON.stringify(['joppa_objects', {address, fields: required}]);
        if (!snapshots.has(key)) snapshots.set(key, node);
      }
      return node;
    };
  };
}

export async function* snapshotPages(readPage, read, query, signal, readBatch) {
  const revisions = await collect(readPage, query, signal);
  const fields = [...new Set([...query.fields, 'present', 'data.assignee'])];
  const addresses = [...revisions.keys()];
  let batch;
  for (const [index, address] of addresses.entries()) {
    signal?.throwIfAborted();
    if (readBatch && index % 25 === 0) batch = await readBatch(addresses.slice(index, index + 25), fields);
    const revision = revisions.get(address);
    const node = batch?.(address, revision) ?? await read('joppa_objects', {address, fields});
    signal?.throwIfAborted();
    if (node?.archived) continue;
    if (node?.address !== address || node.historical !== false || !Number.isSafeInteger(node.current_revision))
      throw new Error('Selection needs the current object');
    // A changed row must qualify again in the next native search.
    if (node.document?.present !== true || nodeAssignee(node) || node.current_revision !== revision ||
        node.document.revision !== revision) continue;
    const row = Object.fromEntries(query.fields.map(field => [field, node[field]]));
    yield {items: [{...row, address, revision}]};
  }
}
