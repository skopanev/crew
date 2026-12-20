// A change of priority can keep the same native contract. Preserve the digest of all other inputs.
import {isDeepStrictEqual as equal} from 'node:util';
import {contractDigest, sameContext} from './joppa-common.mjs';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';

const valid = hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash);

export function acceptanceSnapshot(node, criterion) {
  const snapshot = {address: node.address, revision: node.current_revision, digest: contractDigest(node), criterion};
  if (criterion && valid(node.contract_hash)) {
    snapshot.contract_hash = node.contract_hash;
    snapshot.parent = node.document.parent;
    if (Object.hasOwn(node.document.data, 'priority')) snapshot.priority = node.document.data.priority;
  }
  return snapshot;
}

export async function currentContext(node, snapshot, claim, read) {
  if (!snapshot.criterion || snapshot.source) return sameContext(node, snapshot, claim);
  if (node.address !== snapshot.address || node.parent_changed === true ||
      !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1 || node.current_revision < snapshot.revision) return false;
  let saved = snapshot;
  if (!Object.hasOwn(snapshot, 'contract_hash')) {
    if (sameContext(node, snapshot, claim)) return true;
    if (!valid(node.contract_hash) || node.current_revision === snapshot.revision) return false;
    // A legacy digest must first identify the exact historical AC. Never guess its prior priority.
    const original = await read('joppa_objects', {address: snapshot.address, revision: snapshot.revision,
      fields: [...CONTRACT_FIELDS, 'contract_hash', 'current_revision']});
    if (original?.address !== snapshot.address || original.document?.revision !== snapshot.revision ||
        !original.document.present || original.current_revision !== node.current_revision ||
        contractDigest(original) !== snapshot.digest) return false;
    saved = acceptanceSnapshot(original, true);
  }
  if (!valid(saved.contract_hash) || saved.contract_hash !== node.contract_hash ||
      !saved.parent || saved.parent !== node.document.parent) return false;
  const data = {...node.document.data};
  if (Object.hasOwn(saved, 'priority')) data.priority = saved.priority;
  else delete data.priority;
  return contractDigest({...node, document: {...node.document, data}}) === snapshot.digest;
}

// A replacement can use exactly one subsequent priority edit. Bind every other field and relation.
export function priorityEdit(previous, current) {
  const prior = previous?.document, live = current.document;
  const from = prior?.data?.priority, to = live.data.priority;
  const restored = {...current, document: {...live, data: {...live.data, priority: from}}};
  if (!prior?.present || !live.present || previous.address !== current.address ||
      prior.revision + 1 !== current.current_revision || current.parent_changed !== false ||
      !valid(previous.contract_hash) || previous.contract_hash !== current.contract_hash ||
      !prior.parent || prior.parent !== live.parent || ![from, to].every(v => typeof v === 'string' && v.trim()) ||
      from === to || !equal(prior.data, restored.document.data) || !equal(previous.relations, current.relations) ||
      contractDigest(previous) !== contractDigest(restored)) throw new Error('Expected only one priority edit');
  return {from, to, previousDigest: contractDigest(previous), currentDigest: contractDigest(current),
    revision: current.current_revision, contract_hash: current.contract_hash, parent: live.parent};
}
