import path from 'node:path';
import {reviewerInputs} from './lane-options.mjs';
import {quote} from './runtime.mjs';
import {validateHostVariables} from './host-runtime.mjs';

// Build the same variable map before the claim and at native startup.
export function nativeLaneVariables(run, repository, {claimFile = '', hooksFile = '', connector = '',
  unavailable = false, trustedSecrets} = {}) {
  const config = run.config, reviewers = reviewerInputs(config.reviewers);
  const variables = {...config.vars, ...config.env, ...trustedSecrets?.environment, TOOLING_ROOT: run.engine?.root ?? config.engine ?? '', SOURCE_ROOT: config.sourceRoot,
    LANE_WORKTREE: path.join(config.worktreeRoot, run.executionId), project_dir: repository.path,
    ticket_id: run.executionId, ticket_title: run.claim?.ticket?.title ?? '', project_name: run.workspace, module_name: '.',
    LAUNCH_CLAIM_FILE: claimFile, TICKET_SOURCE: 'joppa', TARGET_BRANCH: repository.targetBranch,
    DELIVERY: config.delivery, DELIVERY_BRANCH: run.deliveryBranch || '', REPOSITORY_PREFLIGHT: repository.preflight || '',
    SCOUT_ENABLED: String(config.scout ?? true), gate_commands: JSON.stringify(repository.gateCommands),
    review_commands: JSON.stringify(repository.reviewCommands ?? config.reviewCommands ?? repository.gateCommands),
    gate_timeout_seconds: String(repository.gateTimeoutSeconds ?? config.gateTimeoutSeconds ?? 900),
    ticket_test_command: JSON.stringify(repository.testCommand ?? []),
    test_report: repository.testReport == null ? '' : JSON.stringify(repository.testReport),
    REPAIR_BASELINE_ENABLED: String(repository.repairBaseline ?? false), CBM_MCP_COMMAND: unavailable ? '' : connector,
    CBM_PROJECT: unavailable ? 'unavailable. Use source reads' : repository.cbmProject,
    REQUIREMENT_READER_FILE: '', JOPPA_READER_COMMAND_JSON: '', LANE_MEMORY_CONFIG: '',
    LANE_HOOKS_FILE: hooksFile || '', LANE_SHARED_LOCK_DIR: config.sharedLockDir || '',
    GIT_SSH_COMMAND: config.sshDir ? 'ssh -F /dev/null -i ' + quote(path.join(config.sshDir, 'id_ed25519')) +
      ' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=' + quote(path.join(config.sshDir, 'known_hosts')) : '',
    ...(config.prompt_rules ? {DOLBER_PROMPT_RULES: JSON.stringify(config.prompt_rules)} : {}),
    ...(reviewers ? {REVIEWERS_JSON: JSON.stringify(reviewers)} : {})};
  for (const role of ['scout', 'coder', 'reviewer', 'gitfix'])
    variables['LANE_MEMORY_' + role + '_ROLE'] = config.context?.roles?.[role] ?? '';
  validateHostVariables(variables);
  return variables;
}
