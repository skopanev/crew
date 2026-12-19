import path from 'node:path';
import {read, require} from '../planning-joppa/common.mjs';

export function repairBudget(value) {
  if (value.repair_budget == null) return null;
  require(typeof value.repair_budget === 'string' && path.isAbsolute(value.repair_budget), 'repair_budget needs an absolute Dolber config path');
  const policy = read(value.repair_budget).repairDelivery;
  require(policy && typeof policy.attemptField === 'string' && policy.attemptField.trim() &&
    Number.isSafeInteger(policy.maxAttempts) && policy.maxAttempts > 0 &&
    typeof policy.exhaustedTag === 'string' && value.exclude_tags?.includes(policy.exhaustedTag), 'Invalid shared repair budget');
  return {field: policy.attemptField, max_attempts: policy.maxAttempts, exhausted_tag: policy.exhaustedTag};
}
