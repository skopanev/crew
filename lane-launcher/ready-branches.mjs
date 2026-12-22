// An operator can supply one existing branch for one normally selected Task.
import {execFileSync} from 'node:child_process';
import {repositoryGit} from './publication-guard.mjs';
import {defaultWorkflow, supportsReadyBranches} from './workflow-config.mjs';

const need = (ok, message) => {
  if (!ok) throw Object.assign(new Error('READY_BRANCH_INVALID: ' + message), {code: 'CANDIDATE_INVALID', rejected: true});
};
export function branchInput(value, target) {
  need(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === 2 && Object.hasOwn(value, 'branch') && Object.hasOwn(value, 'head'),
  'use {branch, head}');
  need(typeof value.branch === 'string' && value.branch !== target && value.branch !== 'HEAD', 'source must differ from target');
  need(/^[a-f0-9]{40}$/.test(value.head ?? ''), 'head must be a complete 40-character commit SHA');
  try { execFileSync('git', ['check-ref-format', 'refs/heads/' + value.branch], {stdio: 'ignore'}); }
  catch { need(false, 'source branch is invalid'); }
  return {...value, target};
}
export function validateReadyBranches(config) {
  if (config.readyBranches === undefined) return;
  need(config.readyBranches && typeof config.readyBranches === 'object' && !Array.isArray(config.readyBranches),
    'readyBranches must map Task addresses to {branch, head}');
  let shared = false;
  for (const [address, value] of Object.entries(config.readyBranches)) {
    need(/^[^\s:\x00-\x1f]+:[^\s:\x00-\x1f]+$/.test(address), 'use complete Task addresses');
    // Validate a dedicated definition only when this Task reaches the queue.
    if (Object.hasOwn(value ?? {}, 'workflow')) continue;
    branchInput(value);
    shared = true;
  }
  if (shared) need(supportsReadyBranches(config.workflow ?? defaultWorkflow),
    'the configured workflow must support ready-branch-v1');
}
export function readyBranchInput(config, address, repo) {
  if (!Object.hasOwn(config.readyBranches ?? {}, address)) return null;
  need(supportsReadyBranches(config.workflow ?? defaultWorkflow), 'the configured workflow must support ready-branch-v1');
  return branchInput(config.readyBranches[address], repo.targetBranch);
}
export async function verifyReadyBranch(config, input, taskCount, deliveryBranch) {
  const ready = input.ticket.readyBranch;
  if (!ready) return;
  need(taskCount === 1, 'a ready branch must run as one Task');
  need(config.delivery !== 'branch' || ready.branch !== (deliveryBranch || 'ticket-' + input.ticket.id),
    'source branch must differ from the publication branch');
  const refs = (await repositoryGit(config, input.repo, ['ls-remote', 'origin',
    'refs/heads/' + ready.branch, 'refs/heads/' + ready.target])).split('\n').map(line => line.split(/\s+/));
  need(refs.some(([head, ref]) => head === ready.head && ref === 'refs/heads/' + ready.branch),
    'source branch no longer has the configured head');
  need(refs.some(([head, ref]) => /^[a-f0-9]{40}$/.test(head) && ref === 'refs/heads/' + ready.target),
    'the configured target is absent');
}
