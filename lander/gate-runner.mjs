import {checkEnd, creditGate} from './check-clock.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {confirmedCompiler} from '../lane/bin/compiler-record.mjs';
import {compilerFailure, gateError} from './compiler-failure.mjs';
import {incompleteFailure} from './failure-attribution.mjs';
import {prepushProof} from './prepush-failure.mjs';
const tooling = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
export function gateBudget(repo, commands = repo.gateCommands, receipt = null) {
  const limits = commands === repo.gateCommands && repo.gateTimeouts || commands.map(() => repo.gateTimeoutSeconds || 900);
  let skip = 0;
  if (receipt) for (const check of read(receipt).checks || []) {
    if (check.exit_code !== 0 || check.timed_out || check.stdout_matches !== true) break;
    skip++;
  }
  return limits.slice(skip).reduce((sum, seconds) => sum + seconds, 0) * 1000;
}
export function gateReserve(repo, receipt = null) {
  const full = gateBudget(repo, repo.gateCommands, receipt) + (repo.prepushTimeoutSeconds || 0) * 1000 + 60000;
  return repo.gateReserveSeconds === undefined ? full : Math.min(full, repo.gateReserveSeconds * 1000);
}
export function environment(state, repo, attempt) {
  return {...process.env, MEDULLA_RUN_DIR: attempt, ticket_id: 'lander-' + process.env.MEDULLA_RUN_ID,
    project_dir: repo.path, module_name: '.', gate_commands: JSON.stringify(repo.gateCommands),
    gate_timeout_seconds: String(repo.gateTimeoutSeconds || 900), VERIFY_ONLY: 'false',
    LANE_TEST_BINDINGS_REQUIRED: 'false',
    GATE_RESOURCE_WAIT_MS: '', GATE_MARKER_GRACE_MS: '',
    GATE_RESOURCE_INDEX: String(repo.gateResourceIndex ?? ''), GATE_DEADLINE_MS: '', CREW_GATE_RESOURCE_FILE: '',
    GATE_RETRY_FILE_FIRST: !repo.failureReviewFolder && repo.retryFailedFileFirst ? '1' : '',
    // An inherited host flag must not enable the comparison for another repository.
    NO_NEW_RED: '', test_report: repo.testReport ? JSON.stringify(repo.testReport) : '',
    NOT_REPRODUCED: !repo.failureReviewFolder && repo.notReproduced ? JSON.stringify(repo.notReproduced) : '',
    ...(repo.noNewRed ? {NO_NEW_RED: 'last'} : {})};
}
export function runGate(state, repo, attempt, log, commands, extraEnv = {}, candidate = null) {
  fs.mkdirSync(path.join(attempt, 'artifacts'), {recursive: true});
  const full = commands === repo.gateCommands;
  const controlled = full && (repo.retryFailedFileFirst || repo.gateResourceIndex !== undefined);
  const typed = full && (controlled || repo.compilerCheckCommand) ||
    commands.length === 1 && repo.compilerCheckCommand && commands[0] === repo.compilerCheckCommand;
  const prepush = full && candidate && repo.prepushFailure;
  const now = Date.now();
  const separate = full && repo.gateWaitSeconds !== undefined;
  const total = separate ? repo.gateWaitSeconds * 1000 + gateBudget(repo) : repo.gateTimeoutSeconds * 1000;
  const hard = state.clock?.cap ?? state.checkDeadline ?? Infinity;
  const baseLimit = controlled ? total : gateBudget(repo, commands, full ? state.resumeReceipt : null);
  const clockCapped = Boolean(Number.isFinite(hard) && hard - now < baseLimit);
  const budget = controlled ? Math.min(total, hard - now)
    : Math.min(state.clock ? hard - now : Infinity, baseLimit);
  if ((controlled || state.clock) && (budget <= 0 || checkEnd(state) <= now)) return {passed: false, infrastructure: 'GATE_BUDGET_LOW'};
  const env = {...environment(state, repo, attempt), CREW_GATE_TIMING: state.clock ? '1' : '',
    ...(full ? {} : {test_report: '', NO_NEW_RED: '', NOT_REPRODUCED: '', GATE_RETRY_FILE_FIRST: '', GATE_RESOURCE_INDEX: ''}),
    ...(controlled ? {GATE_DEADLINE_MS: String(now + budget)} : {}),
    ...(separate ? {GATE_RESOURCE_WAIT_MS: String(repo.gateWaitSeconds * 1000),
      GATE_MARKER_GRACE_MS: String((repo.gateMarkerGraceSeconds ?? 0) * 1000)} : {}),
    ...extraEnv, CREW_COMPILER_BASE: typed ? state.base : '', GATE_PREPUSH_EXIT: prepush && (controlled || prepush.early) ? String(prepush.exitCode) : '',
    LANDER_GATE_METADATA: path.join(attempt, 'gate-metadata.json'), gate_commands: JSON.stringify(commands),
    ...(full ? {GATE_CHECKPOINT_DIR: state.checkpoint?.proofFolder || '',
      GATE_RESUME_RECEIPT: state.resumeReceipt || '', gate_timeouts: JSON.stringify(repo.gateTimeouts || [])} : {})};
  const process = spawnSync('bun', ['run', path.join(tooling, 'lane/bin/gates.mjs'), 'run'],
    {cwd: state.checkout, env, timeout: budget + 30000,
      stdio: ['ignore', log, log]});
  const folder = path.join(attempt, 'artifacts/gates');
  const files = fs.existsSync(folder) ? fs.readdirSync(folder).map(name => path.join(folder, name, 'receipt.json'))
    .filter(file => fs.existsSync(file)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs) : [];
  let receipt;
  try {
    if (controlled && files.length === 2 && read(files[0]).file_sample?.result === 'green') files.reverse();
    receipt = files.length ? read(files[0]) : null;
  } catch { receipt = null; }
  const end = Date.now();
  if (state.clock && !process.error && !process.signal && [0, 1].includes(process.status) &&
      receipt?.execution_finished === true && !receipt.interrupted) {
    creditGate(state, repo, attempt, commands, receipt, now, end);
    if (end > checkEnd(state)) return {passed:false, receipt: files[0], infrastructure:'GATE_BUDGET_LOW'};
  }
  const early = prepush?.early && receipt?.execution_finished === true && receipt.early_exit === prepush.exitCode;
  if (prepush && (controlled || early) && process.status === 1 && !process.error && !process.signal) {
    const proof = prepushProof(state, repo, candidate, attempt, files[0], receipt);
    if (proof) return {passed: false, receipt: files[0], prepushFailure: proof, error: 'PREPUSH_FAILED: ' + proof.log};
  }
  const interrupted = process.error || process.signal || receipt?.interrupted === true ||
    [125, 126, 127, 130, 137, 143].includes(process.status) ||
    receipt?.checks?.some(check => [125, 126, 127, 130, 137, 143].includes(check.exit_code));
  const deadlineExceeded = clockCapped && !interrupted &&
    (receipt?.deadline_exceeded === true || receipt?.checks?.some(check => check.deadline_exceeded === true));
  const infrastructure = deadlineExceeded ? 'GATE_BUDGET_LOW' :
    process.status === 124 || receipt?.checks?.some(check => check.timed_out || check.exit_code === 124) ? 'GATE_TIMEOUT' :
    interrupted || controlled && (!receipt?.execution_finished || receipt.file_sample?.result === 'green') ||
    !receipt ? 'GATE_INTERRUPTED' : undefined;
  let compiler;
  if (typed && receipt?.compiler_failure) {
    try {
      if (!infrastructure && process.status === 1 && receipt.repository === repo.path &&
          receipt.run === fs.realpathSync(attempt) && receipt.cwd === fs.realpathSync(state.checkout) && (!candidate ||
          receipt.base === candidate.commit && receipt.tree === candidate.tree))
        compiler = confirmedCompiler(files[0], receipt, state.base);
    } catch { /* Missing or changed evidence cannot prove a code failure. */ }
    if (!compiler) return {passed:false, receipt: files[0], infrastructure: infrastructure || 'GATE_INTERRUPTED'};
  } else if (!typed && process.status !== 0) compiler = compilerFailure(attempt, repo.compilerFailurePatterns);
  const incomplete = !infrastructure && process.status !== 0 ? incompleteFailure(receipt) : null;
  return {passed: !infrastructure && process.status === 0 && receipt.passed === true, receipt: files[0] || null,
    ...(process.status !== 0 ? {error: gateError(receipt, process)} : {}),
    ...(compiler ? {compilerFailure: compiler} : {}),
    ...(incomplete ? {incomplete} : {}),
    ...(infrastructure ? {infrastructure, retainCheckout: controlled && (process.status === 125 ||
      receipt?.checks?.some(check => check.exit_code === 125)) || !(receipt?.execution_finished === true &&
      (!receipt.interrupted || receipt.termination_confirmed === true) &&
      (receipt.checks || []).every(check => !check.timed_out || check.termination_confirmed === true))} : {})};
}
export function prepare(state, repo, attempt, log) {
  if (!repo.preflight) return {passed: true};
  return runGate(state, repo, fs.mkdtempSync(path.join(attempt, 'setup-')), log, [repo.preflight]);
}
