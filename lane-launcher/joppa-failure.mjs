import {confirmStops, publishStops} from './ac-stop.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {save} from './runtime.mjs';
import {api, batchRequest, mutateTasks, claimTasks} from './joppa-common.mjs';
import {writerGone, checkoutPath, recordRetained} from './retained-checkout.mjs';
import {nodeAssignee, nodeStage} from './joppa-nodes.mjs';
import {failureRequest, failureOrigin, infrastructureFailure, INFRA_HOLD_TAG} from './failure-exit.mjs';
import {completionEvent, reasonCode} from '../notify.mjs';
const require = (condition, message) => { if (!condition) throw new Error(message); };
const text = value => typeof value === 'string' && value.trim();

export async function failTask(run, stateFile, result, artifacts, {claims, objects, owned, persist}) {
  const output = fs.readFileSync(path.join(path.dirname(stateFile), 'output.log'), 'utf8');
  const preexisting = result.code === 73;
  const failureFile = artifacts && path.join(artifacts, 'failure.txt');
  const recoveryFailure = output.match(/^RECOVERY_VERIFY_FAILED: [^\r\n]+/m)?.[0];
  if (recoveryFailure) {
    result.held = true;
    result.blocked = false;
    throw new Error(recoveryFailure);
  }
  require(!result.cleanupError && (!run.launchPgid || writerGone(run, checkoutPath(run))),
    'A lane process or container can still write; failure outcome requires inspection');
  objects = objects.filter(object => !object.archived && object.document?.present !== false);
  if (!run.blockRequest && !objects.length) {
    result.tasks = claims.map(({address}) => ({address, status: 'archived'}));
    result.blocked = result.blockConfirmed = true;
    return;
  }
  require(objects.every(object => owned(object) || !nodeAssignee(object)), 'Task holder changed; package outcome not written');
  result.blocked = true;
  const failure = preexisting ? 'The worktree already exists. Inspect it before a retry.' :
    failureFile && fs.existsSync(failureFile) ? fs.readFileSync(failureFile, 'utf8') :
      result.error || 'Lane failed before a failure report was written.';
  if (!preexisting && artifacts && run.config.discardFailedWorktree === true) {
    const exchange = path.join(artifacts, 'exchange.json');
    const panel = fs.existsSync(exchange) ? exchange : path.join(artifacts, 'panel-findings.txt');
    const review = fs.existsSync(panel) && fs.lstatSync(panel).isFile() &&
      fs.realpathSync(panel).startsWith(fs.realpathSync(run.runFolder) + path.sep) ? fs.readFileSync(panel, 'utf8') : '';
    const lastRound = panel === exchange && review ? JSON.stringify(JSON.parse(review).reviews || {}) :
      review.split(/^---[ \t]*\r?$/m).filter(part => part.trim()).at(-1) || '';
    if (lastRound && lastRound !== '{}') {
      const file = path.join(artifacts, 'panel-findings.txt');
      if (!fs.existsSync(file)) {
        try { fs.writeFileSync(file, lastRound + '\n', {flag: 'wx', mode: 0o600}); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
    }
  }
  const {signal} = failureOrigin(result, artifacts);
  const code = infrastructureFailure(signal) ? signal : reasonCode(completionEvent(run, result, artifacts));
  // A saved request keeps its original classification and operations during recovery.
  const infrastructure = run.blockRequest ? run.failureInfrastructure === true :
    run.overtimeRecord?.requeued !== false && infrastructureFailure(code);
  // Record a clean retained checkout once its writer is gone. A later claim of this Task may reuse it.
  if (!preexisting && claims.length === 1 && !run.blockRequest && run.retained === undefined) {
    run.retained = recordRetained(run, artifacts);
    persist();
  }
  const stage = run.config.FAILED_TASK_STAGE;
  require(text(stage) && stage === stage.trim(), 'FAILED_TASK_STAGE is required before a failed Task can be released');
  if (!run.blockRequest) {
    run.failureInfrastructure = infrastructure;
    run.blockRequest = await failureRequest(run, objects, `${code}: ${(failure || 'Lane failed').trim()}`,
      {infrastructure: infrastructure ? code : null, code});
  }
  persist();
  await publishStops(run, 'blockRequest', persist);
  const stopped = await confirmStops(run, run.blockRequest);
  result.tasks = [];
  for (const claim of claims) {
    const requested = op => run.blockRequest.operations.find(({command}) => command.op === op &&
      (command.target ?? `${command.kind}:${command.id}`) === claim.address)?.command;
    const savedChanges = requested('save_object')?.data, expectedStage = savedChanges?.stage;
    const archived = Boolean(requested('archive_object')) || !requested('save_object');
    const confirmed = await api(run.config, run.joppaWorker, 'joppa_objects', {workspace: run.workspace, address: claim.address,
      fields: ['revision', 'present', 'computed', 'data.stage', 'data.assignee', 'data.tags', 'data.infra_failures']});
    if (archived) {
      require(confirmed.address === claim.address && (confirmed.archived || confirmed.document?.present === false),
        'Joppa did not confirm the failed Task archive');
      result.tasks.push({address: claim.address, status: 'archived'});
      continue;
    }
    require(confirmed.address === claim.address && confirmed.historical === false &&
      confirmed.document?.present === true && !nodeAssignee(confirmed) &&
      (infrastructure || [stage, 'failed'].includes(expectedStage)) && nodeStage(confirmed) === expectedStage,
      'Joppa did not confirm every Task block; outcome requires inspection');
    if (infrastructure) require(confirmed.document.data.infra_failures === savedChanges.infra_failures &&
      (!savedChanges.tags || isDeepStrictEqual(confirmed.document.data.tags, savedChanges.tags)),
    'Joppa did not confirm the infrastructure counter and hold tag');
    result.tasks.push({address: claim.address, status: infrastructure
      ? stopped.has(claim.address) || confirmed.document.data.tags?.includes(run.config.infrastructureHoldTag ?? INFRA_HOLD_TAG) ? 'infra_hold' : 'requeued'
      : 'blocked', revision: confirmed.current_revision});
  }
  result.blockConfirmed = !infrastructure;
  if (infrastructure) {
    run.releaseConfirmed = true;
    const infrastructureHeld = result.tasks.some(task => task.status === 'infra_hold');
    Object.assign(result, {released: true, requeued: !infrastructureHeld, infrastructureFailure: true, infrastructureHeld,
      held: false, blocked: false, reasonCode: code});
    persist();
  }
}

export async function noteHeldTask(run, stateFile, reason) {
  // Preserve the request ID if the server response is lost. Do not release or rerun the Task.
  run.failureRequest ||= batchRequest(run, claimTasks(run).map(claim => ({op: 'note', target: claim.address,
    id: randomUUID(), text: `${reason}\nRun: ${path.basename(path.dirname(stateFile))}\nOutcome not confirmed. Inspect evidence before retrying.`, reply_to: null})));
  save(stateFile, run);
  // Notes identify their targets through command.target; object identifies the note itself.
  await api(run.config, run.joppaWorker, run.failureRequest.operations ? 'joppa_batch' : 'joppa_command', run.failureRequest);
}
