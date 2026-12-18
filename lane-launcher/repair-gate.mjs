// Only a typed failure from this gate can replace the workflow exit code.
import fs from 'node:fs';
import path from 'node:path';
import {infrastructureFailure} from './failure-exit.mjs';

const nodes = new Set(['prepare', 'create_worktree', 'delivery_repair', 'implement_code', 'prepare_review',
  'expert_review', 'expert_review_synthesis', 'tester_handoff', 'post_review_gate', 'git_landing',
  'git_fix', 'commit_fix', 'reject_gate']);
const exit = value => Number.isInteger(value) && value >= -64 && value <= 255 ? value : null;

function receipt(run, directory, step) {
  const root = path.join(directory, 'artifacts/gates');
  if (!fs.lstatSync(root, {throwIfNoEntry: false})?.isDirectory()) return;
  const matches = [];
  for (const entry of fs.readdirSync(root, {withFileTypes: true})) {
    if (!entry.isDirectory()) continue;
    const file = path.join(root, entry.name, 'receipt.json');
    const stat = fs.lstatSync(file, {throwIfNoEntry: false});
    if (!stat?.isFile() || stat.size > (8 << 20)) continue;
    const gate = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (gate.schema !== 1 || gate.task !== run.executionId || typeof gate.run !== 'string' ||
        path.basename(gate.run) !== path.basename(directory) || gate.workflow_step !== step) continue;
    matches.push(gate);
  }
  if (matches.length !== 1 || matches[0].passed !== false) return;
  const gate = matches[0];
  if (gate.start_error === 'MISSING_TOOL' || gate.start_error === 'STARTUP')
    return {cause: gate.start_error, exit_code: null};
  const check = gate.checks?.at(-1);
  if (!check || exit(check.exit_code) === null || check.exit_code === 0 && check.stdout_matches !== false) return;
  const code = check.exit_code;
  const cause = code === -9 && check.oom_kill === true ? 'OOM' : 'CODE_OR_TEST';
  return {cause, exit_code: code};
}

export function repairGate(run, result, artifacts, origin) {
  const startup = ['LANE_STARTUP_FAILED', 'STARTUP_INTERRUPTED'].includes(origin.signal);
  const infra = infrastructureFailure(origin.signal);
  if (!['GATE_FAIL', 'GATE_INFRA'].includes(origin.signal) && !startup &&
      !(infra && result.reasonCode === 'GATE_FAIL')) return;
  let row, check;
  try {
    const directory = path.dirname(artifacts);
    const journal = fs.readFileSync(path.join(directory, 'journal.jsonl'), 'utf8')
      .trim().split('\n').filter(Boolean).map(JSON.parse);
    const last = journal.findLast(item => item.node !== 'notify_failure');
    if (last && last.node === origin.node && last.signal === origin.signal &&
        Number.isSafeInteger(last.step) && last.step > 0) {
      row = last;
      check = receipt(run, directory, row.step);
    }
  } catch { /* Missing evidence cannot prove a process failure. */ }
  const cause = startup ? 'STARTUP' : infra ? 'INFRA' : check?.cause ?? 'UNCLASSIFIED';
  return {step: row?.step ?? null, node: nodes.has(origin.node) ? origin.node : 'unknown',
    exit_code: check ? check.exit_code : exit(row?.rc), cause};
}

export function gateSummary(gate) {
  return `Repair gate step=${gate.step ?? 'unknown'} node=${gate.node} exit=${gate.exit_code ?? 'unknown'} cause=${gate.cause}`;
}
