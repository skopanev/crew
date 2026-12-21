// Both ordinary failure and a verified late refusal keep the configured repair markers.
export function branchReturn(item, revision, reason, value, failedData) {
  const {address} = item;
  return {command: {op: 'save_object', kind: item.kind,
    id: address.slice(address.indexOf(':') + 1), revision,
    data: {...failedData, ...(Array.isArray(failedData.tags) ?
      {tags: [...new Set([...(item.document.data.tags || []), ...failedData.tags])]} : {}),
      ...(value.retain_failed_delivery ? {} : {delivery: null})},
    reason: (reason.startsWith('INTERACTION_') ? 'Lander excluded an incompatible combination member: ' :
      'Lander excluded this branch: ') + reason}};
}
