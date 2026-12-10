// Classify time stops without treating an attempted publication as an unpublished candidate.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
const publishing = new Set(['git_landing', 'cleanup', 'notify_success']);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function greenGate(run, artifacts) {
  try {
    const gates = fs.realpathSync(path.join(artifacts, 'gates'));
    const pointer = JSON.parse(fs.readFileSync(path.join(gates, 'current.json'), 'utf8'));
    const folder = path.join(gates, path.basename(path.dirname(pointer.receipt)));
    const read = file => {
      const target = fs.realpathSync(file);
      if (!fs.lstatSync(file).isFile() || !target.startsWith(gates + path.sep)) throw new Error('Gate evidence escaped its folder');
      return fs.readFileSync(target);
    };
    const bytes = read(path.join(folder, 'receipt.json')), receipt = JSON.parse(bytes);
    return hash(bytes) === pointer.sha256 && receipt.passed === true && receipt.task === run.executionId &&
      path.basename(receipt.run) === path.basename(path.dirname(artifacts)) &&
      Array.isArray(receipt.commands) && receipt.commands.length > 0 &&
      Array.isArray(receipt.checks) && receipt.checks.length === receipt.commands.length &&
      receipt.checks.every((check, i) => check.exit_code === 0 && check.stdout_matches !== false &&
        JSON.stringify(check.command) === JSON.stringify(receipt.commands[i]) &&
        hash(read(path.join(folder, path.basename(check.log)))) === check.sha256);
  } catch { return false; }
}

function timedOut(artifacts, origin) {
  if (['__timeout__', 'TIMEOUT'].includes(origin.signal)) return true;
  try {
    const rows = fs.readFileSync(path.join(path.dirname(artifacts), 'journal.jsonl'), 'utf8')
      .trim().split('\n').filter(Boolean).map(JSON.parse);
    return rows.findLast(row => row.node === origin.node)?.timed_out === true;
  } catch { return false; }
}

export function budgetStop(run, result, artifacts, origin) {
  if (result.publicationUncertain) return null;
  const signals = [origin.signal, result.reasonCode];
  const low = signals.includes('PUBLISH_BUDGET_LOW');
  const deadline = signals.some(signal => ['OVER_TIME', 'E_DEADLINE'].includes(signal));
  const afterGate = artifacts && timedOut(artifacts, origin) && greenGate(run, artifacts);
  const cause = low ? 'PUBLISH_BUDGET_LOW' : deadline ? 'OVER_TIME' : afterGate ? 'TIMEOUT' :
    run.overtimeAttempt && run.overtimeRecord ? run.overtimeRecord.cause || 'OVER_TIME' : null;
  if (!cause) return null;
  if (publishing.has(origin.node) && (!low || origin.node !== 'git_landing')) return null;
  if (low && !artifacts) return null;
  if (artifacts) {
    const log = path.join(artifacts, 'landing-log.txt');
    // A branch retry can exhaust its budget after an earlier push returned an error.
    if (['landing.txt', 'verification.txt'].some(name => fs.existsSync(path.join(artifacts, name))) ||
        fs.existsSync(log) && /lane-push: git push origin|lane-push: OK\b/.test(fs.readFileSync(log, 'utf8'))) {
      result.publicationUncertain = true;
      return null;
    }
  }
  return cause;
}
