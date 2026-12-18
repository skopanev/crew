// Current Joppa holders and links determine context conflicts for this selection pass.
import {nodePages, nodeAssignee} from '../lane-launcher/joppa-nodes.mjs';

const require = (condition, message) => { if (!condition) throw new Error('Context admission: ' + message); };
const kinds = value => Array.isArray(value) ? value : [value];

// The callback accepts the effective profile from queue recursion, including profiles without related context.
export function contextAdmission(config) {
  const profiles = (config.inputs || [{}]).map(profile => ({...config, ...profile, inputs: undefined}));
  const objects = new Map(), holders = new Map(), incoming = new Map();
  const full = async (address, read) => {
    if (!objects.has(address)) objects.set(address, read('joppa_objects',
      {address, fields: ['revision', 'present', 'parent', 'relations', 'data.assignee']}));
    const item = await objects.get(address);
    if (item?.archived) return item;
    require(item?.address === address && item.historical === false && item.document &&
      Number.isSafeInteger(item.current_revision), 'object read is not current');
    return item;
  };
  const scope = async (profile, selected, read) => {
    require(typeof selected.address === 'string' && selected.address.includes(':'), 'selected identity is missing');
    const addresses = new Set([selected.address]), spec = profile.related;
    if (!spec) return addresses;
    if (spec.parent) {
      const parent = (await full(selected.address, read)).document.parent;
      require(typeof parent === 'string' && parent.includes(':'), 'related parent is unavailable');
      addresses.add(parent);
    }
    if (spec.incoming) {
      const key = JSON.stringify([selected.address, spec.incoming]);
      if (!incoming.has(key)) incoming.set(key, (async () => {
        const found = [];
        for await (const page of nodePages(read, {relations_of: selected.address, direction: 'incoming',
          relation: spec.incoming.relation, fields: ['kind', 'revision']})) {
          for (const row of page.items) {
            if (!kinds(spec.incoming.kind).includes(row.kind)) continue;
            const item = await full(row.address, read);
            if (item.archived || item.document.present === false) continue;
            require(item.relations?.[spec.incoming.relation]?.edges?.some(edge => edge.to === selected.address),
              'incoming relation changed');
            found.push(item.address);
          }
        }
        return found;
      })());
      for (const address of await incoming.get(key)) addresses.add(address);
    }
    return addresses;
  };
  return async (row, profile, read) => {
    if (!profile.related && !profiles.some(item => item.related)) return false;
    const candidate = await scope(profile, row, read);
    for (const address of candidate) {
      if (nodeAssignee(await full(address, read))) return true;
    }
    for (const current of profiles) {
      const {kind, parent, depth} = current.selection;
      const key = JSON.stringify([kind, parent, depth]);
      if (!holders.has(key)) holders.set(key, (async () => {
        const found = [];
        // Joppa 0a9d540: selection.parent can be a list of domains, read natively.
        const scope = {parent, depth};
        for await (const page of nodePages(read, {kind, ...scope, fields: ['data.assignee', 'revision']})) {
          for (const item of page.items) if (nodeAssignee(item)) found.push(item.address);
        }
        return found;
      })());
      for (const address of await holders.get(key)) {
        const held = await full(address, read);
        if (held.archived || held.document.present === false || !nodeAssignee(held)) continue;
        const occupied = await scope(current, held, read);
        if ([...candidate].some(item => occupied.has(item))) return true;
      }
    }
    return false;
  };
}
