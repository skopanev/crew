// A diagnostic can stop another attempt. It never grants permission to push.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {stripVTControlCharacters} from 'node:util';
import {digest, equal, hash, within} from '../lane/bin/gate-files.mjs';
import {load} from '../lane/bin/no-new-red.mjs';
import {parse} from '../lane/bin/test-report.mjs';

function earlyMarker(text, early, candidate, base) {
  const lines = text.split(/\r?\n/);
  if (lines.filter(line => line.includes(early.marker)).length !== 1) return false;
  const start = '[lander] ' + early.marker + ' head=' + candidate.commit + ' tree=' + candidate.tree + ' base=' + base + ' files=';
  return lines.at(-2)?.startsWith(start) && /^[1-9]\d*$/.test(lines.at(-2).slice(start.length)) &&
    lines.at(-1).startsWith('[lander] ' + early.phase + ' ') && /^\[lander\] [a-z0-9-]+ finished in \d+s \(rc=1\)$/.test(lines.at(-1));
}

export function prepushProof(state, repo, candidate, attempt, filename, receipt) {
  try {
    const cwd = fs.realpathSync(state.checkout);
    const actual = execFileSync('git', ['rev-parse', 'HEAD', 'HEAD^{tree}'], {cwd, encoding: 'utf8'}).trim().split('\n');
    if (!equal(actual, [candidate.commit, candidate.tree])) return null;
    return recordedPrepushProof({...state, checkout: cwd}, repo, candidate, attempt, filename, receipt);
  } catch { return null; }
}

// Recheck the recorded refusal after checkout removal. The operator must also match the original cache entry.
export function recordedPrepushProof(state, repo, candidate, attempt, filename, receipt) {
  const policy = repo.prepushFailure;
  const early = policy?.early && receipt?.early_exit === policy.exitCode;
  if (!receipt || !policy || (!early && receipt.prepush_exit !== policy.exitCode) || receipt.interrupted ||
      !Number.isInteger(policy.exitCode) || policy.exitCode < 2 || policy.exitCode >= 124 ||
      receipt.unchanged !== true || receipt.passed !== false || receipt.file_sample ||
      receipt.base !== candidate.commit || receipt.tree !== candidate.tree ||
      receipt.repository !== repo.path || !equal(receipt.commands, repo.gateCommands) ||
      receipt.checks?.length !== (early ? 1 : repo.gateCommands.length)) return null;
  try {
    const root = fs.realpathSync(path.dirname(filename)), cwd = state.checkout;
    const {checks, commands, test_report: report} = receipt, last = checks.at(-1);
    if (receipt.run !== fs.realpathSync(attempt) || !within(path.join(receipt.run, 'artifacts/gates'), root) ||
        receipt.cwd !== cwd || checks.some((row, i) => row.cwd !== cwd || row.timed_out !== false ||
          fs.realpathSync(row.log) !== path.join(root, (i + 1) + '.log') ||
          row.termination_confirmed === false || row.stdout_matches !== true) ||
        last.command !== commands[checks.length - 1] ||
        !Object.keys(repo.testReport).every(key => report[key] === repo.testReport[key])) return null;
    const bytes = fs.readFileSync(last.log);
    if (hash(bytes) !== last.sha256) return null;
    const text = stripVTControlCharacters(bytes.toString('utf8')).trimEnd();
    const proof = {version: policy.version, tree: candidate.tree, commit: candidate.commit,
      heads: candidate.heads.map(item => item.head).sort(), exitCode: policy.exitCode,
      log: last.log, logHash: last.sha256, receiptHash: digest(filename)};
    if (early) {
      const status = repo.gateResourceIndex === 0 && last.exit_code === 125 && !last.resource &&
        last.termination_confirmed === true ? last.exit_before_resource : last.exit_code;
      if (status !== policy.exitCode || last.resource || report.results || report.sha256 ||
          fs.existsSync(path.join(root, 'test-report', report.path)) ||
          !earlyMarker(text, policy.early, candidate, state.base)) return null;
      return {...proof, early: true, base: state.base};
    }
    if (last.exit_code !== policy.exitCode || !new RegExp(policy.pattern).test(text)) return null;
    // Verify the green prefix independently. The final exit is a diagnostic outside the test report.
    const prefix = checks.slice(0, -1);
    if (prefix.some(row => row.exit_code !== 0)) return null;
    load(filename, {...receipt, checks: prefix, commands: commands.slice(0, -1)});
    const xml = fs.readFileSync(path.join(root, 'test-report', report.path));
    if (hash(xml) !== report.sha256 || !report.results.some(row => row.outcome === 'pass') ||
        !equal(parse(xml, report.identity), report.results)) return null;
    return {...proof, reportHash: report.sha256};
  } catch {
    // Missing or inconsistent evidence keeps the original interruption and permits a fresh check.
    return null;
  }
}
