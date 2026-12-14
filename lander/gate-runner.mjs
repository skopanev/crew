import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {compilerFailure, gateError} from './compiler-failure.mjs';
import {incompleteFailure} from './failure-attribution.mjs';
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
export function environment(state, repo, attempt) {
  return {...process.env, MEDULLA_RUN_DIR: attempt, ticket_id: 'lander-' + process.env.MEDULLA_RUN_ID,
    project_dir: repo.path, module_name: '.', gate_commands: JSON.stringify(repo.gateCommands),
    gate_timeout_seconds: String(repo.gateTimeoutSeconds || 900), VERIFY_ONLY: 'false',
    LANE_TEST_BINDINGS_REQUIRED: 'false',
    // An inherited host flag must not enable the comparison for another repository.
    NO_NEW_RED: '', test_report: repo.testReport ? JSON.stringify(repo.testReport) : '',
    NOT_REPRODUCED: repo.notReproduced ? JSON.stringify(repo.notReproduced) : '',
    ...(repo.noNewRed ? {NO_NEW_RED: 'last'} : {})};
}
export function runGate(state, repo, attempt, log, commands, extraEnv = {}) {
  fs.mkdirSync(path.join(attempt, 'artifacts'), {recursive: true});
  const env = {...environment(state, repo, attempt),
    ...(commands === repo.gateCommands ? {} : {test_report: '', NO_NEW_RED: '', NOT_REPRODUCED: ''}),
    ...extraEnv, LANDER_GATE_METADATA: path.join(attempt, 'gate-metadata.json'), gate_commands: JSON.stringify(commands),
    ...(commands === repo.gateCommands ? {GATE_CHECKPOINT_DIR: state.checkpoint?.proofFolder || '',
      GATE_RESUME_RECEIPT: state.resumeReceipt || '', gate_timeouts: JSON.stringify(repo.gateTimeouts || [])} : {})};
  const process = spawnSync('bun', ['run', path.join(tooling, 'lane/bin/gates.mjs'), 'run'],
    {cwd: state.checkout, env, timeout: gateBudget(repo, commands, commands === repo.gateCommands ? state.resumeReceipt : null) + 30000,
      stdio: ['ignore', log, log]});
  const folder = path.join(attempt, 'artifacts/gates');
  const files = fs.existsSync(folder) ? fs.readdirSync(folder).map(name => path.join(folder, name, 'receipt.json'))
    .filter(file => fs.existsSync(file)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs) : [];
  let receipt;
  try { receipt = files.length ? read(files[0]) : null; } catch { receipt = null; }
  const infrastructure = process.status === 124 || receipt?.checks?.some(check => check.timed_out || check.exit_code === 124) ? 'GATE_TIMEOUT' :
    process.error || process.signal || [125, 126, 127, 130, 137, 143].includes(process.status) || !receipt || receipt.checks?.some(check =>
      [125, 126, 127, 130, 137, 143].includes(check.exit_code)) ? 'GATE_INTERRUPTED' : undefined;
  const compiler = process.status !== 0 ? compilerFailure(attempt, repo.compilerFailurePatterns) : null;
  const incomplete = !infrastructure && process.status !== 0 ? incompleteFailure(receipt) : null;
  return {passed: !infrastructure && process.status === 0 && receipt.passed === true, receipt: files[0] || null,
    ...(process.status !== 0 ? {error: gateError(receipt, process)} : {}),
    ...(compiler ? {compilerFailure: compiler} : {}),
    ...(incomplete ? {incomplete} : {}),
    ...(infrastructure ? {infrastructure, retainCheckout: !(receipt?.execution_finished === true &&
      (!receipt.interrupted || receipt.termination_confirmed === true) &&
      (receipt.checks || []).every(check => !check.timed_out || check.termination_confirmed === true))} : {})};
}
export function prepare(state, repo, attempt, log) {
  if (!repo.preflight) return {passed: true};
  return runGate(state, repo, fs.mkdtempSync(path.join(attempt, 'setup-')), log, [repo.preflight]);
}
