// A configured gate wrapper writes this record after its compiler exits and all peer work has stopped.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';

const digest = value => createHash('sha256').update(value).digest('hex');
const oid = value => typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
const line = value => typeof value === 'string' && value.trim() && value.length <= 2000 && !/[\r\n\0]/.test(value);
const regular = file => {
  const stat = fs.lstatSync(file);
  return stat.isFile() && stat.nlink === 1 && fs.realpathSync(file) === file && stat;
};

export function compilerRecord(folder, receipt, base) {
  const index = receipt.checks.length - 1, check = receipt.checks[index];
  const file = path.join(folder, 'compile-' + (index + 1), 'failure.json');
  if (!fs.lstatSync(file, {throwIfNoEntry: false})) return null;
  const stat = regular(file), code = check.exit_before_resource ?? check.exit_code;
  if (!stat || stat.size > 256 * 1024 || stat.mtimeMs + 1000 < check.started_at * 1000 ||
      ![1, 2].includes(code) || check.timed_out !== false || check.termination_confirmed === false ||
      check.exit_before_resource !== undefined && (check.resource || check.termination_confirmed !== true) ||
      check.stdout_matches !== true || check.command !== receipt.commands[index] || receipt.unchanged !== true ||
      receipt.passed !== false || receipt.interrupted || receipt.test_report?.sha256 || receipt.test_report?.results ||
      receipt.test_report?.path && fs.lstatSync(path.join(folder, 'test-report', receipt.test_report.path), {throwIfNoEntry: false}) ||
      check.log !== path.join(folder, (index + 1) + '.log') || !regular(check.log))
    throw new Error('Unconfirmed compiler exit');
  const bytes = fs.readFileSync(file), value = JSON.parse(bytes);
  const {candidate, tree, step, exitCode, diagnostics, archiveDigest, shard} = value;
  if (value.schema !== 1 || ![candidate, tree, base].every(oid) || candidate !== receipt.base ||
      tree !== receipt.tree || value.base !== base || !line(step) || ![1, 2].includes(exitCode) ||
      archiveDigest !== undefined && !/^[a-f0-9]{64}$/.test(archiveDigest) ||
      shard !== undefined && (!Number.isSafeInteger(shard) || shard < 0) ||
      !Array.isArray(diagnostics) || !diagnostics.length || diagnostics.length > 50 || !diagnostics.every(line))
    throw new Error('Invalid compiler step or candidate');
  const log = fs.readFileSync(check.log), lines = new Set(log.toString().split(/\r?\n/));
  if (digest(log) !== check.sha256 || diagnostics.some(item => !lines.has(item)))
    throw new Error('The gate log does not confirm the compiler diagnostics');
  return {file, sha256: digest(bytes), step, exitCode, candidate, tree, base, diagnostics};
}

export function confirmedCompiler(filename, receipt, base) {
  if (!receipt?.compiler_failure || receipt.execution_finished !== true) return null;
  const proof = compilerRecord(path.dirname(filename), receipt, base);
  if (!proof || !equal(proof, receipt.compiler_failure)) return null;
  const log = receipt.checks.at(-1).log;
  return {code: 'BUILD_FAILED', proof, diagnostics: proof.diagnostics.map(message => ({log, message}))};
}
