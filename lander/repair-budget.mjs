import path from 'node:path';
import {read, require} from '../planning-joppa/common.mjs';

export function repairBudget(value) {
  if (value.repair_budget == null) return null;
  require(typeof value.repair_budget === 'string' && path.isAbsolute(value.repair_budget), 'repair_budget needs an absolute Dolber config path');
  const dispatcher = read(value.repair_budget), policy = dispatcher.repairDelivery;
  require(policy && typeof policy.attemptField === 'string' && policy.attemptField.trim() &&
    Number.isSafeInteger(policy.maxAttempts) && policy.maxAttempts > 0 &&
    typeof policy.exhaustedTag === 'string' && value.exclude_tags?.includes(policy.exhaustedTag), 'Invalid shared repair budget');
  const failed = value.vars?.FAILED_DATA;
  if (failed && !failed.tags) {
    require(value.retain_failed_delivery === true && Object.keys(failed).length === 1 &&
      typeof failed.stage === 'string' && failed.stage.trim() && failed.stage === dispatcher.joppa?.filter?.data?.stage &&
      typeof value.selection?.data?.stage === 'string' && failed.stage !== value.selection.data.stage &&
      dispatcher.delivery === 'branch' && dispatcher.joppa.excludeTags?.includes(policy.exhaustedTag) &&
      Array.isArray(policy.evidenceFolders) && policy.evidenceFolders.includes(value.retained_runs_folder),
    'A state return needs distinct stages, retained evidence and the shared repair budget');
  }
  return {field: policy.attemptField, max_attempts: policy.maxAttempts, exhausted_tag: policy.exhaustedTag};
}
