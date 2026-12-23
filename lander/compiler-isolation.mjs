import {checkEnd} from './check-clock.mjs';
// A source path can identify a caller. Only the same failed check on an isolated branch can prove a regression.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {confirmedCompiler} from '../lane/bin/compiler-record.mjs';
import {gateBudget} from './gate-runner.mjs';

function proof(result, read) {
  if (result.infrastructure || !result.receipt) return null;
  const receipt = read(result.receipt), last = receipt.checks?.at(-1);
  if (!receipt.execution_finished || receipt.interrupted || receipt.base !== result.commit ||
      !receipt.unchanged || !last || last.timed_out || !last.stdout_matches) return null;
  if (receipt.compiler_failure) {
    try {
      const confirmed = confirmedCompiler(result.receipt, receipt, result.compilerFailure?.proof?.base);
      if (!confirmed || confirmed.proof.sha256 !== result.compilerFailure?.proof?.sha256) return null;
      return {typed:true, command:last.command, messages:confirmed.proof.diagnostics};
    } catch { return null; }
  }
  if (result.passed && receipt.passed) return {green:true};
  if (!result.compilerFailure || ![1, 2].includes(last.exit_code) || !last.log) return null;
  if (createHash('sha256').update(fs.readFileSync(last.log)).digest('hex') !== last.sha256) return null;
  const messages = result.compilerFailure.diagnostics.filter(row => row.log === last.log).map(row => row.message.trim());
  return messages.length ? {command:last.command, messages} : null;
}

export function isolateCompiler(state, repo, heads, root, checked, helpers) {
  const {check, branchUnits, merge, read, git, runGate} = helpers;
  const original = proof(checked, read);
  if (!original?.messages) return {pending:checked.infrastructure || 'GATE_INTERRUPTED'};
  const command = checked.preflight ? repo.preflight : original.typed ? repo.compilerCheckCommand : null;
  if ((original.typed || helpers.noFull) && !command) return {pending:'BUILD_FAILED'};
  const evidence = {base:state.base, candidate:checked.commit, samples:[]};
  (state.compilerChecks ??= []).push(evidence);
  const reserve = gateBudget(repo) + (repo.prepushTimeoutSeconds || 0) * 1000 + 60000;
  const limit = Date.now() + (repo.branchCheckTimeoutSeconds ?? 1200) * 1000;
  const deadline = () => Math.min(limit,
    checkEnd(state) ? checkEnd(state) - reserve : Infinity);
  function sample(items) {
    if (!command) return check(state, repo, items, root);
    const merged = merge(state, items, repo);
    if (merged.infrastructure || merged.conflict) return merged;
    const seconds = Math.floor((deadline() - Date.now()) / 1000);
    if (seconds < 1) return {infrastructure:'GATE_BUDGET_LOW'};
    const commit = git(state.checkout, 'rev-parse', 'HEAD');
    const attempt = fs.mkdtempSync(path.join(root, 'checks', 'compile-'));
    const log = fs.openSync(path.join(attempt, 'output.log'), 'a');
    try {
      const limits = {...repo, gateTimeoutSeconds:Math.min(seconds, repo.gateTimeoutSeconds || 900)};
      return {...runGate(state, limits, attempt, log, [command]), commit, attempt};
    } finally { fs.closeSync(log); }
  }
  function compare(items) {
    const result = sample(items);
    const record = {...result, base:state.base, tasks:items.map(item => item.address)};
    evidence.samples.push(record);
    const value = proof(result, read);
    if (value?.green) return {green:true};
    if (value?.command === (command || original.command) && value?.typed === original.typed &&
        value.messages?.some(message => original.messages.includes(message)))
      return {regression:record};
    return {pending: result.infrastructure || (original.typed ? 'BUILD_FAILED' :
      result.compilerFailure && !value ? 'GATE_INTERRUPTED' : 'BUILD_FAILED')};
  }
  const baseline = compare([]);
  if (!baseline.green) return {pending:baseline.pending || 'BASELINE_RED'};
  const units = branchUnits(heads);
  let lower = 0, upper = units.length;
  while (upper - lower > 1) {
    const middle = Math.floor((lower + upper) / 2);
    const prefix = compare(units.slice(0, middle).flat());
    if (prefix.pending) return prefix;
    if (prefix.green) lower = middle;
    else upper = middle;
  }
  const unit = units[upper - 1], isolated = compare(unit);
  if (!isolated.regression) return {pending:isolated.pending || 'BUILD_FAILED'};
  (state.branchChecks ??= []).push(isolated.regression);
  return {unit};
}
