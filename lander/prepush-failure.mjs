// Only the last command can supply a prepush refusal. It never grants permission to push.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {stripVTControlCharacters} from 'node:util';
import {digest, equal, hash, within} from '../lane/bin/gate-files.mjs';
import {load} from '../lane/bin/no-new-red.mjs';
import {parse} from '../lane/bin/test-report.mjs';

export function prepushProof(state, repo, candidate, attempt, filename, receipt) {
  const policy = repo.prepushFailure;
  if (!receipt || !policy || receipt.prepush_exit !== policy.exitCode || receipt.interrupted ||
      !Number.isInteger(policy.exitCode) || policy.exitCode < 2 || policy.exitCode >= 124 ||
      receipt.unchanged !== true || receipt.passed !== false || receipt.file_sample ||
      receipt.base !== candidate.commit || receipt.tree !== candidate.tree ||
      receipt.repository !== repo.path || !equal(receipt.commands, repo.gateCommands) ||
      receipt.checks?.length !== repo.gateCommands.length) return null;
  try {
    const root = fs.realpathSync(path.dirname(filename)), cwd = fs.realpathSync(state.checkout);
    const {checks, commands, test_report: report} = receipt, last = checks.at(-1);
    if (receipt.run !== fs.realpathSync(attempt) || !within(path.join(receipt.run, 'artifacts/gates'), root) ||
        receipt.cwd !== cwd || checks.some((row, i) => row.cwd !== cwd || row.timed_out !== false ||
          fs.realpathSync(row.log) !== path.join(root, (i + 1) + '.log') ||
          row.termination_confirmed === false || row.stdout_matches !== true) ||
        last.exit_code !== policy.exitCode || last.command !== commands.at(-1) ||
        !Object.keys(repo.testReport).every(key => report[key] === repo.testReport[key])) return null;
    const actual = execFileSync('git', ['rev-parse', 'HEAD', 'HEAD^{tree}'], {cwd, encoding: 'utf8'}).trim().split('\n');
    if (!equal(actual, [candidate.commit, candidate.tree])) return null;
    // Verify the green prefix independently. The final exit is a diagnostic outside the test report.
    const prefix = checks.slice(0, -1);
    if (prefix.some(row => row.exit_code !== 0)) return null;
    load(filename, {...receipt, checks: prefix, commands: commands.slice(0, -1)});
    const xml = fs.readFileSync(path.join(root, 'test-report', report.path));
    if (hash(xml) !== report.sha256 || !report.results.some(row => row.outcome === 'pass') ||
        !equal(parse(xml, report.identity), report.results)) return null;
    const bytes = fs.readFileSync(last.log);
    if (hash(bytes) !== last.sha256 ||
        !new RegExp(policy.pattern).test(stripVTControlCharacters(bytes.toString('utf8')).trimEnd())) return null;
    return {version: policy.version, tree: candidate.tree, commit: candidate.commit,
      heads: candidate.heads.map(item => item.head).sort(), exitCode: last.exit_code,
      log: last.log, logHash: last.sha256, reportHash: report.sha256, receiptHash: digest(filename)};
  } catch {
    // Missing or inconsistent evidence keeps the original interruption and permits a fresh check.
    return null;
  }
}
