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

export async function* snapshotPages(readPage, read, query, signal) {
  const revisions = await collect(readPage, query, signal);
  const fields = [...new Set([...query.fields, 'present', 'data.assignee'])];
  for (const [address, revision] of revisions) {
    signal?.throwIfAborted();
    const node = await read('joppa_objects', {address, fields});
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
