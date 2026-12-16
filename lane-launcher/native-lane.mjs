import fs from 'node:fs';
import path from 'node:path';
import {prepareHostWorkerStartup} from './host-worker-startup.mjs';
import {prepareHostCheckout} from './host-checkout.mjs';
import {main as syncSources} from './safe-sync.mjs';
import {reviewerInputs} from './lane-options.mjs';
import {quote} from './runtime.mjs';
import {connect} from '../lane/bridge/cbm-connect.mjs';
import {checkSecretRoots} from './native-secret-files.mjs';

const need = (ok, text) => { if (!ok) throw new Error('HOST_STARTUP: ' + text); };
async function sourcePreflight(config, connector) {
  const settings = {LANE_REPOSITORIES_JSON: JSON.stringify(config.repositories),
    LANE_CBM_REQUIRED: String(config.cbmRequired ?? true), LANE_CBM_MODE: config.cbmMode ?? 'refresh'};
  if (config.sshDir) settings.GIT_SSH_COMMAND = 'ssh -F /dev/null -i ' + quote(path.join(config.sshDir, 'id_ed25519')) +
    ' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=' + quote(path.join(config.sshDir, 'known_hosts'));
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  Object.assign(process.env, settings);
  try { return await syncSources(config.sourceRoot, connector, null); }
  finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}
// The existing worker retains claims and outcomes. This backend supplies only the native command.
export async function prepareNativeLane(run, directory, {claimFile, reuseHead, ownedCheckout, hooksFile, signal, trustedSecrets} = {}) {
  const config = run.config;
  need(config.laneRuntime === 'host' && run.claim?.claimed === true && run.claim.status === 'in_progress',
    'the existing worker must confirm the claim first');
  need(config.host.snapshotModule, 'the host needs a trusted tracker snapshot producer');
  need(!run.resume && !run.finalizeOnly, 'native resume needs its own confirmed native run');
  signal?.throwIfAborted();
  let connector = config.host.cbmConnector ?? '';
  if (!connector && config.cbmRequired !== false) {
    const bridge = fs.mkdtempSync(path.join(directory, 'host-cbm-'));
    fs.chmodSync(bridge, 0o700);
    try { connector = connect([config.cbmMcpCommand, config.sourceRoot, config.cbmCacheDir,
      path.join(bridge, 'mcp.cjs')], {target: 'host'}); }
    catch (error) { if (config.cbmRequired !== false) throw error; }
  }
  if (connector) {
    need(path.isAbsolute(connector) && fs.statSync(connector).isFile(), 'native CBM connector must be an absolute file');
    connector = fs.realpathSync(connector);
  } else need(config.cbmRequired === false, 'configure a scoped native CBM connector before host startup');
  const unavailable = await sourcePreflight(config, connector);
  signal?.throwIfAborted();
  const checkoutProof = await prepareHostCheckout(run, directory, {reuseHead, ownedCheckout});
  const repository = run.repository, reviewers = reviewerInputs(config.reviewers);
  const variables = {...config.vars, ...config.env, ...trustedSecrets?.environment, TOOLING_ROOT: run.engine.root, SOURCE_ROOT: config.sourceRoot,
    LANE_WORKTREE: path.join(config.worktreeRoot, run.executionId), project_dir: repository.path,
    ticket_id: run.executionId, ticket_title: run.claim.ticket?.title ?? '', project_name: run.workspace, module_name: '.',
    LAUNCH_CLAIM_FILE: claimFile, TICKET_SOURCE: 'joppa', TARGET_BRANCH: repository.targetBranch,
    DELIVERY: config.delivery, DELIVERY_BRANCH: run.deliveryBranch || '', REPOSITORY_PREFLIGHT: repository.preflight || '',
    SCOUT_ENABLED: String(config.scout ?? true), gate_commands: JSON.stringify(repository.gateCommands),
    review_commands: JSON.stringify(repository.reviewCommands ?? config.reviewCommands ?? repository.gateCommands),
    gate_timeout_seconds: String(repository.gateTimeoutSeconds ?? config.gateTimeoutSeconds ?? 900),
    ticket_test_command: JSON.stringify(repository.testCommand ?? []), test_report: JSON.stringify(repository.testReport ?? null),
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
  const prepared = await prepareHostWorkerStartup(run, {checkout: variables.LANE_WORKTREE, controlRoot: directory, variables});
  const command = prepared.command;
  checkSecretRoots(trustedSecrets, [prepared.layout.root, prepared.layout.cwd, prepared.layout.runs,
    run.engine.root, run.workflow.root]);
  Object.assign(command.env, trustedSecrets?.environment);
  // This proof is never a user variable. The private workflow checks its execution and clone identity.
  if (checkoutProof) command.env.HOST_CHECKOUT_PREPARED = checkoutProof;
  run.runFolder = prepared.layout.runs;
  const coderTimeout = repository.coderTimeoutSeconds ?? config.coderTimeoutSeconds;
  if (coderTimeout !== undefined) command.args.push('--node-timeout', 'implement_code=' + coderTimeout);
  return command;
}
