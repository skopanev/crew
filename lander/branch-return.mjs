import {require} from '../planning-joppa/common.mjs';

// The state change keeps the original branch identity and all delivery evidence.
export function repairPatch(data, failed) {
  if (failed.tags) return {...failed, tags: [...new Set([...(data.tags ?? []), ...failed.tags])]};
  const {delivery} = data;
  require(delivery?.state === 'pending' && typeof delivery.branch === 'string' && delivery.branch.trim() &&
    delivery.head === data.commit && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(delivery.head) &&
    typeof delivery.target === 'string' && delivery.target.trim() && !Object.hasOwn(delivery, 'group_return') &&
    !Object.hasOwn(delivery, 'admission_return'), 'Expected a retained pending branch');
  return {...failed, delivery: {...delivery, state: 'repair'}};
}

export function branchReturn(item, revision, reason, value, failedData) {
  const {address} = item;
  return {command: {op: 'save_object', kind: item.kind,
    id: address.slice(address.indexOf(':') + 1), revision,
    data: value.retain_failed_delivery ? repairPatch(item.document.data, failedData) :
      {...failedData, ...(Array.isArray(failedData.tags) ?
      {tags: [...new Set([...(item.document.data.tags || []), ...failedData.tags])]} : {}),
      delivery: null},
    reason: (reason.startsWith('INTERACTION_') ? 'Lander excluded an incompatible combination member: ' :
      'Lander excluded this branch: ') + reason}};
}
