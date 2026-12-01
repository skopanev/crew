import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {save} from './runtime.mjs';
import {api, batchRequest, mutateTasks, claimTasks} from './joppa-common.mjs';
import {writerGone, checkoutPath, recordRetained, retainedLine} from './retained-checkout.mjs';
import {nodeAssignee, nodeStage} from './joppa-nodes.mjs';
import {failureRequest} from './failure-exit.mjs';
import {completionEvent, reasonCode} from '../notify.mjs';
const require = (condition, message) => { if (!condition) throw new Error(message); };
const text = value => typeof value === 'string' && value.trim();
const excerpt = value => Buffer.from(value, 'utf8').subarray(0, 1500).toString('utf8').replace(/\uFFFD$/, '');
const SPLIT_NOTE_LIMIT = 4000;
const SPLIT_TRUNCATED = '…[truncated, full split.md in run artifacts]';

function splitText(run, artifacts) {
  if (!artifacts) return '';
  const file = path.join(artifacts, 'split.md');
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink()) return '';
  const root = fs.realpathSync(artifacts);
  require(root.startsWith(fs.realpathSync(run.runFolder) + path.sep), 'Split artifacts escape the run folder');
  require(fs.realpathSync(file).startsWith(root + path.sep), 'split.md escapes its artifacts folder');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) return '';
    const buffer = Buffer.alloc(SPLIT_NOTE_LIMIT * 4);
    const body = buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8').replace(/\uFFFD$/, '').trim();
    if (!body || body.includes('\0')) return '';
    const note = Array.from('CREW_SPLIT\n' + body);
    return note.length > SPLIT_NOTE_LIMIT || stat.size > buffer.length
      ? note.slice(0, SPLIT_NOTE_LIMIT - Array.from(SPLIT_TRUNCATED).length).join('') + SPLIT_TRUNCATED
      : note.join('');
  } finally { fs.closeSync(fd); }
}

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
  let failure = preexisting ? 'The worktree already exists. Inspect it before a retry.' :
    failureFile && fs.existsSync(failureFile) ? fs.readFileSync(failureFile, 'utf8') :
      result.error || 'Lane failed before a failure report was written.';
  let panelReference;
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
      if (fs.lstatSync(file).isFile() && fs.realpathSync(file) === file)
        panelReference = {kind: 'crew_panel_artifact', path: file};
    }
    failure = excerpt(failure) + `\nFull failure: ${failureFile}` +
      '\nFailed checkout cleanup is configured after Joppa confirms this outcome.' +
      (lastRound ? `\nReview findings (last round excerpt):\n${excerpt(lastRound)}\nFull review: ${panel}` : '');
  }
  const runId = path.basename(path.dirname(stateFile));
  const code = preexisting ? 'WORKTREE_PREEXISTED' : reasonCode(completionEvent(run, result, artifacts));
  // Record a clean retained checkout once its writer is gone. A later claim of this Task may reuse it.
  if (!preexisting && claims.length === 1 && !run.blockRequest && run.retained === undefined) {
    run.retained = recordRetained(run, artifacts);
    persist();
  }
  const stage = run.config.FAILED_TASK_STAGE;
  require(text(stage) && stage === stage.trim(), 'FAILED_TASK_STAGE is required before a failed Task can be released');
  const split = run.blockRequest ? '' : splitText(run, artifacts);
  run.blockRequest ||= await failureRequest(run, objects, `${code}: ${(failure || 'Lane failed').trim()}`, objects.flatMap(object => [
    {op: 'note', target: object.address, id: randomUUID(), reply_to: null,
      text: `CREW_FAILURE\nTask: ${object.address}\nRun: ${runId}\nReason: ${code}\n${run.retained ? retainedLine(run.retained) + '\n' : ''}${(failure || 'Lane failed').trim()}`},
    ...(panelReference ? [{op: 'note', target: object.address, id: `crew-panel-${runId}`,
      reply_to: null, text: JSON.stringify(panelReference)}] : []),
    ...(split ? [{op: 'note', target: object.address, id: `crew-split-${runId}`, reply_to: null, text: split}] : [])]));
  persist();
  await mutateTasks(run, run.blockRequest);
  result.tasks = [];
  for (const claim of claims) {
    const requested = op => run.blockRequest.operations.find(({command}) => command.op === op &&
      (command.target ?? `${command.kind}:${command.id}`) === claim.address)?.command;
    const expectedStage = requested('save_object')?.data?.stage;
    const archived = Boolean(requested('archive_object')) || !requested('save_object');
    const notes = run.blockRequest.operations.map(row => row.command)
      .filter(command => command.op === 'note' && command.target === claim.address);
    const confirmed = await api(run.config, run.joppaWorker, 'joppa_objects', {workspace: run.workspace, address: claim.address});
    if (archived) {
      require(confirmed.address === claim.address && (confirmed.archived || confirmed.document?.present === false),
        'Joppa did not confirm the failed Task archive');
      result.tasks.push({address: claim.address, status: 'archived'});
      continue;
    }
    require(confirmed.address === claim.address && confirmed.historical === false &&
      confirmed.document?.present === true && !nodeAssignee(confirmed) && expectedStage === stage && nodeStage(confirmed) === stage &&
      notes.length > 0 && notes.every(note => {
        const comment = confirmed.annotations?.comments?.[note.id];
        return comment && comment.withdrawn !== true && comment.actor === run.joppaWorker.actor && comment.text === note.text;
      }),
      'Joppa did not confirm every Task block; outcome requires inspection');
    result.tasks.push({address: claim.address, status: 'blocked', revision: confirmed.current_revision});
  }
  result.blockConfirmed = true;
}

export async function noteHeldTask(run, stateFile, reason) {
  // Preserve the request ID if the server response is lost. Do not release or rerun the Task.
  run.failureRequest ||= batchRequest(run, claimTasks(run).map(claim => ({op: 'note', target: claim.address,
    id: randomUUID(), text: `${reason}\nRun: ${path.basename(path.dirname(stateFile))}\nOutcome not confirmed. Inspect evidence before retrying.`, reply_to: null})));
  save(stateFile, run);
  // Notes identify their targets through command.target; object identifies the note itself.
  await api(run.config, run.joppaWorker, run.failureRequest.operations ? 'joppa_batch' : 'joppa_command', run.failureRequest);
}
