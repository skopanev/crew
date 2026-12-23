import {read, require} from './git.mjs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {completionPolicy} from './ac-completion.mjs';
import {gateBudget} from './gate-runner.mjs';
import {doneTaskStage} from '../lane-launcher/joppa-nodes.mjs';
const config = () => read(process.env.PLANNING_JOPPA_CONFIG);
import {repairBudget} from './repair-budget.mjs';
export function settings(root) {
  const value = config(), assignment = read(path.join(root, 'input.json'));
  completionPolicy(value, assignment.schema);
  const items = assignment.items || [assignment.selected], ids = new Set(items.map(item => item.document.data.repository));
  require(ids.size === 1, 'The claimed batch must use one configured repository');
  const repo = value.repositories?.find(item => item.id === [...ids][0]);
  require(repo && path.isAbsolute(repo.path) && Array.isArray(repo.gateCommands) && repo.gateCommands.length &&
    repo.gateCommands.every(command => typeof command === 'string' && command.trim()), 'Repository needs path and full gateCommands');
  require(repo.preflight == null || typeof repo.preflight === 'string', 'Repository preflight must be a shell command');
  require(repo.branchGateCommands == null || Array.isArray(repo.branchGateCommands) && repo.branchGateCommands.length > 0 &&
    repo.branchGateCommands.every(command => typeof command === 'string' && command.trim()),
  'Repository branchGateCommands must contain nonempty shell commands');
  require(repo.failureSampleCommand === undefined || repo.testReport &&
    Array.isArray(repo.failureSampleCommand) && repo.failureSampleCommand.length > 0 &&
    repo.failureSampleCommand.every(arg => typeof arg === 'string' && arg && !arg.includes('\0')),
    'failureSampleCommand requires a report and command arguments');
  require(repo.stopAfterReproduction === undefined || typeof repo.stopAfterReproduction === 'boolean',
    'stopAfterReproduction must be boolean');
  require(!repo.stopAfterReproduction || repo.failureSampleCommand && !repo.failureReviewFolder &&
    !repo.resumeGates && typeof repo.redCandidateCache === 'string' && path.isAbsolute(repo.redCandidateCache) &&
    value.retained_runs_folder && value.retain_failed_delivery,
    'stopAfterReproduction needs a focused command, retained evidence and a red candidate cache without resume or review mode');
  require(repo.cleanupCommand == null || typeof repo.cleanupCommand === 'string' && repo.cleanupCommand.trim(),
    'Repository cleanupCommand must be a nonempty shell command');
  require(repo.afterLanded == null || Array.isArray(repo.afterLanded) && repo.afterLanded.length > 0
    && repo.afterLanded.every(arg => typeof arg === 'string' && arg && !arg.includes('\0')),
    'Repository afterLanded must be command argv');
  require(repo.gateTimeoutSeconds == null || Number.isSafeInteger(repo.gateTimeoutSeconds) && repo.gateTimeoutSeconds > 0,
    'Repository gateTimeoutSeconds must be positive');
  require(repo.resumeGates === undefined || typeof repo.resumeGates === 'boolean', 'resumeGates must be boolean');
  if (repo.prepushFailure !== undefined) {
    const policy = repo.prepushFailure;
    const controlled = repo.retryFailedFileFirst || repo.gateResourceIndex !== undefined;
    require(policy && typeof policy.version === 'string' && policy.version.trim() &&
      Number.isInteger(policy.exitCode) && policy.exitCode > 1 && policy.exitCode < 124 &&
      ((!controlled && policy.pattern === undefined) ||
        typeof policy.pattern === 'string' && policy.pattern.trim() && !new RegExp(policy.pattern).test('')) &&
      (policy.early === undefined || typeof policy.early?.marker === 'string' && /^[A-Z][A-Z_0-9]+$/.test(policy.early.marker) &&
        typeof policy.early.phase === 'string' && /^[a-z][a-z0-9-]*$/.test(policy.early.phase)) &&
      repo.gateCommands.length > 1 && repo.testReport && repo.redCandidateCache && !repo.failureReviewFolder &&
      (controlled || policy.early),
    'prepushFailure needs a version, exitCode 2..123, testReport, redCandidateCache and either early or controlled gates with a pattern');
  }
  require(repo.gateTimeouts === undefined || Array.isArray(repo.gateTimeouts) && repo.gateTimeouts.length === repo.gateCommands.length &&
    new Set(repo.gateCommands).size === repo.gateCommands.length && repo.gateTimeouts.every(value => Number.isSafeInteger(value) && value > 0),
  'gateTimeouts must give a positive timeout for each unique gate command');
  require(repo.gateResourceIndex === undefined || Number.isSafeInteger(repo.gateResourceIndex) &&
    repo.gateResourceIndex >= 0 && repo.gateResourceIndex < repo.gateCommands.length && repo.gateTimeouts && repo.testReport,
    'gateResourceIndex needs a valid command index, gateTimeouts and testReport');
  if (repo.gateWaitSeconds !== undefined) {
    require(repo.gateResourceIndex !== undefined && Number.isSafeInteger(repo.gateWaitSeconds) && repo.gateWaitSeconds > 0,
      'gateWaitSeconds needs a resource command and a positive integer');
    const total = repo.gateTimeouts.reduce((sum, seconds) => sum + seconds, repo.gateWaitSeconds);
    require(total * 1000 + 30000 <= 2147483647, 'Resource gate exceeds the process timer range');
  }
  require(repo.gateMarkerGraceSeconds === undefined || repo.gateWaitSeconds !== undefined &&
    Number.isSafeInteger(repo.gateMarkerGraceSeconds) && repo.gateMarkerGraceSeconds >= 0 &&
    repo.gateMarkerGraceSeconds <= repo.gateTimeouts[repo.gateResourceIndex],
    'gateMarkerGraceSeconds needs gateWaitSeconds and must fit within the resource command timeout');
  require(repo.retryFailedFileFirst === undefined || typeof repo.retryFailedFileFirst === 'boolean',
    'retryFailedFileFirst must be boolean');
  require(!repo.retryFailedFileFirst || repo.notReproduced && !repo.noNewRed,
    'retryFailedFileFirst needs notReproduced and cannot use noNewRed');
  require(!(repo.retryFailedFileFirst || repo.gateResourceIndex !== undefined) || repo.gateTimeoutSeconds,
    'Resource waits and file confirmation need a gateTimeoutSeconds limit');
  require(repo.prepushTimeoutSeconds === undefined || Number.isSafeInteger(repo.prepushTimeoutSeconds) && repo.prepushTimeoutSeconds > 0,
    'prepushTimeoutSeconds must be positive');
  require(repo.infraRefusalSeconds === undefined || Number.isSafeInteger(repo.infraRefusalSeconds) && repo.infraRefusalSeconds >= 0,
    'infraRefusalSeconds must be a non-negative integer');
  const minReserve = (repo.prepushTimeoutSeconds || 0) + 60;
  require(repo.gateReserveSeconds === undefined || Number.isSafeInteger(repo.gateReserveSeconds) &&
    repo.gateReserveSeconds >= minReserve && repo.gateReserveSeconds <= gateBudget(repo) / 1000 + minReserve,
  'gateReserveSeconds must fit between the push reserve and the full gate budget');
  require(repo.compilerCheckCommand === undefined || typeof repo.compilerCheckCommand === 'string' &&
    repo.compilerCheckCommand.trim() && !repo.compilerCheckCommand.includes('\0'), 'compilerCheckCommand needs a shell command');
  if (repo.compilerFailurePatterns !== undefined) require(Array.isArray(repo.compilerFailurePatterns) &&
    repo.compilerFailurePatterns.length > 0 && repo.compilerFailurePatterns.every(pattern => {
      try { return typeof pattern === 'string' && pattern.length > 0 && Boolean(new RegExp(pattern)); } catch { return false; }
    }), 'compilerFailurePatterns must contain valid regular expressions');
  require(repo.noNewRed == null || repo.noNewRed?.testCommand === repo.gateCommands.at(-1) &&
    Object.keys(repo.noNewRed).length === 1 && repo.testReport && typeof repo.testReport === 'object',
  'Repository noNewRed must name the last gate command as testCommand and needs testReport');
  if (repo.notReproduced != null) require(repo.testReport && typeof repo.notReproduced === 'object' &&
    !Array.isArray(repo.notReproduced) && Object.keys(repo.notReproduced).every(key => ['command', 'attempts'].includes(key)) &&
    [1, 2].includes(repo.notReproduced.attempts) && Array.isArray(repo.notReproduced.command) &&
    repo.notReproduced.command.length && repo.notReproduced.command.every(arg => typeof arg === 'string' && arg && !arg.includes('\0')),
  'Repository notReproduced needs testReport, command argv and attempts 1 or 2');
  const failedData = JSON.parse(process.env.FAILED_DATA || '{}');
  require(failedData && typeof failedData === 'object' && !Array.isArray(failedData) && Object.keys(failedData).length &&
    !Object.keys(failedData).some(key => ['assignee', 'commit', 'repository', 'delivery', 'acceptance'].includes(key)),
  'FAILED_DATA must be a nonempty native patch without host-owned fields');
  require(value.retain_failed_delivery == null || typeof value.retain_failed_delivery === 'boolean',
    'retain_failed_delivery must be boolean');
  if (value.retain_failed_delivery && !failedData.tags)
    require(value.repair_budget && equal(failedData, value.vars?.FAILED_DATA), 'Unexpected state return settings');
  else if (value.retain_failed_delivery) require(Array.isArray(failedData.tags) && failedData.tags.length > 0 && failedData.tags.every(tag =>
      typeof tag === 'string' && tag && value.exclude_tags?.includes(tag)),
    'Retained failed delivery needs excluded failure tags');
  require(value.retained_runs_folder == null || typeof value.retained_runs_folder === 'string' && path.isAbsolute(value.retained_runs_folder),
    'retained_runs_folder must be an absolute path');
  if (value.retained_runs_folder != null) require(value.retain_failed_delivery, 'retained_runs_folder needs retained failed delivery');
  const budget = repairBudget(value);
  if (value.retained_runs_folder != null && value.repair_budget != null) {
    const folders = read(value.repair_budget).repairDelivery?.evidenceFolders;
    require(Array.isArray(folders) && folders.includes(value.retained_runs_folder),
      'retained_runs_folder must be in evidenceFolders of the repair budget');
  }
  if (budget != null) {
    require(equal(failedData, value.vars?.FAILED_DATA), 'Failure patch differs from the shared policy');
    require(!failedData.tags?.includes(budget.exhausted_tag) && !Object.hasOwn(failedData, budget.field),
      'Failed Task data cannot set the AC stop tag or replace the repair counter');
    require(value.retain_failed_delivery, 'Repair budget needs retained delivery');
    for (const item of items) if (item.document.data[budget.field] != null) require(
      Number.isSafeInteger(item.document.data[budget.field].count) && item.document.data[budget.field].count >= 0,
      'Invalid repair attempt count');
  }
  for (const item of items) require(doneTaskStage(value, assignment.schema, item) !== failedData.stage,
    'DONE_TASK_STAGE must differ from FAILED_DATA.stage');
  return {value, assignment, items, repo, failedData, budget};
}
