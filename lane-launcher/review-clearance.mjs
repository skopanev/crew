// The operator authenticates the reviewer before apply. A local file alone cannot clear a hold.
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {api} from './joppa-common.mjs';
import {hash, need, plain} from './group-repair.mjs';

export async function reviewComment(config, worker, pins) {
  const {review_node: address, review_id: id} = pins;
  need(typeof address === 'string' && /^[\w-]+:[\w-]+$/.test(address) && typeof id === 'string' && id.trim(),
    'Pin the independent review node and comment');
  const current = await api(config, worker, 'joppa_objects', {workspace: config.workspace, address,
    fields: ['revision', 'present', 'data', 'comments']});
  const row = current.annotations?.comments?.[id];
  need(current.address === address && current.historical === false && current.document.present &&
    row?.id === id && row.alias && typeof row.text === 'string' && hash(row.text) === pins.clearance_sha256,
  'The recorded clearance is absent or changed');
  return row;
}

export async function clearance(config, worker, review, pins, subjectHash, savedEvidence) {
  const row = await reviewComment(config, worker, pins);
  return checkClearance(row, subjectHash, savedEvidence ?? plain(path.resolve(path.dirname(review), pins.bundle + '.evidence')));
}

export function checkClearance(row, subjectHash, evidence) {
  const auth = JSON.parse(row.text);
  const keys = ['evidence_sha256', 'product_hold', 'rationale', 'reviewer', 'subjectHash', 'unresolved', 'verdict'];
  need(auth && equal(Object.keys(auth).sort(), keys) && typeof row.alias === 'string' && row.alias.trim() &&
    auth.verdict === 'CLEAR' && auth.reviewer === row.alias && typeof auth.rationale === 'string' &&
    auth.rationale.trim() && auth.subjectHash === subjectHash && equal(auth.unresolved, []) &&
    auth.product_hold === false && evidence.length && hash(evidence) === auth.evidence_sha256,
  'The independent check must cover this exact correction and clear all holds');
  return auth;
}
