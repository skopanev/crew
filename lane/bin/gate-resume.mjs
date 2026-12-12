// Reuse only the verified prefix of an unchanged plan and candidate.
import fs from 'node:fs';
import path from 'node:path';
import {atomic, digest, equal, file, read, require, resolvePath, within} from './gate-files.mjs';
import * as report from './test-report.mjs';

export function timeouts(commands, fallback) {
  const values = JSON.parse(process.env.gate_timeouts || '[]');
  if (Array.isArray(values) && !values.length) return commands.map(() => fallback);
  require(Array.isArray(values) && values.length === commands.length && values.every(v => Number.isInteger(v) && v > 0),
    'gate_timeouts must give one positive timeout for each command');
  return values;
}

function copy(source, target) {
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.copyFileSync(source, target);
  const {atime, mtime} = fs.statSync(source);
  fs.utimesSync(target, atime, mtime);
}

export function restore(receipt, folder) {
  if (!process.env.GATE_RESUME_RECEIPT) return null;
  const source = resolvePath(process.env.GATE_RESUME_RECEIPT), old = read(source);
  require(old.unchanged === true, 'gate resume candidate changed during its earlier checks');
  require(['base', 'tree', 'commands', 'command_timeouts'].every(key => equal(old[key], receipt[key])),
    'gate resume candidate or plan differs');
  for (const [i, check] of (old.checks ?? []).entries()) {
    if (check.exit_code !== 0 || check.timed_out || check.stdout_matches !== true) break;
    require(i < receipt.commands.length && equal(check.command, receipt.commands[i]), 'gate resume command order differs');
    const log = resolvePath(check.log), target = path.join(folder, (i + 1) + '.log');
    require(within(path.dirname(source), log) && digest(log) === check.sha256, 'gate resume log changed or leaves its checkpoint');
    copy(log, target);
    receipt.checks.push({...check, log: target, reused_from: source});
  }
  receipt.resumed_from = {receipt: source, sha256: digest(source), commands: receipt.checks.length};
  return path.dirname(source);
}

export function reportState(folder, source) {
  if (!source) return report.begin(folder);
  const settings = report.config(), directory = path.join(folder, 'test-report');
  fs.mkdirSync(directory);
  if (!settings) return null;
  const old = path.join(source, 'test-report', settings.path);
  if (fs.existsSync(old)) {
    require(within(source, resolvePath(old)), 'gate resume report leaves its checkpoint');
    const proof = read(path.join(source, 'receipt.json')).test_report;
    require(proof?.sha256 === digest(old), 'gate resume report digest changed');
    copy(old, path.join(directory, settings.path));
  }
  process.env[report.ENV] = directory;
  return {settings, directory};
}

export function persist(receipt, folder, state) {
  const xml = state?.directory && path.join(state.directory, state.settings.path);
  const local = xml && file(xml) && within(resolvePath(state.directory), resolvePath(xml));
  if (!local || receipt.test_report?.sha256 !== digest(xml)) {
    const started = receipt.checks.length ? Math.min(...receipt.checks.map(row => row.started_at)) : Date.now() / 1000;
    const entry = report.finish(state, started);
    if (entry) receipt.test_report = entry;
  }
  atomic(path.join(folder, 'receipt.json'), receipt);
  const target = process.env.GATE_CHECKPOINT_DIR;
  if (!target) return;
  fs.mkdirSync(target, {recursive: true});
  const checks = receipt.checks.map((check, i) => {
    require(within(resolvePath(folder), resolvePath(check.log)) && digest(check.log) === check.sha256,
      'gate checkpoint log changed or leaves its run');
    const log = path.join(target, (i + 1) + '.log');
    copy(check.log, log);
    return {...check, log};
  });
  if (local) copy(xml, path.join(target, 'test-report', state.settings.path));
  atomic(path.join(target, 'receipt.json'), {...receipt, checks});
}
