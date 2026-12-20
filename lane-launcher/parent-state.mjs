import {CONTRACT_FIELDS} from './joppa-detail.mjs';

export const PARENT_DETAIL_FIELDS = Object.freeze([...CONTRACT_FIELDS, 'contract_hash', 'parent_changed', 'computed', 'status']);

export function parentStateIssue(node) {
  if (typeof node?.parent_changed !== 'boolean') return {code: 'PARENT_STATE_UNAVAILABLE',
    message: `Native parent state is unavailable for ${node?.address ?? 'selected Task'}; implementation refused`};
  if (node.parent_changed) return {code: 'PARENT_CHANGED',
    message: `Parent contract changed for ${node.address}; planning must review this node before implementation`};
  return null;
}

export function requireCurrentParent(node) {
  const issue = parentStateIssue(node);
  if (issue) throw Object.assign(new Error(`${issue.code}: ${issue.message}`),
    {code: issue.code, rejected: true, claimValidation: true});
}
