import fs from 'node:fs';
import path from 'node:path';
import {BINDINGS, RECORD, checkBindings, parseBindings} from '../../lane-launcher/test-bindings.mjs';
import {atomic, digest, file, read, repr, require, resolvePath, sortText, within} from './gate-files.mjs';
import {config} from './test-report.mjs';

export const invalidate = gates => fs.rmSync(path.join(path.dirname(gates), RECORD), {force: true});

export function ticket(artifacts, optional = false) {
  const claim = path.join(artifacts, 'claim.json');
  const source = file(claim) ? claim : path.join(artifacts, 'ticket.json');
  const value = optional && !file(source) ? {} : read(source);
  return value.ticket ?? value;
}

function formatPairs(pairs) {
  pairs.sort((a, b) => sortText(a[0], b[0]) || sortText(a[1], b[1]) || sortText(a[2], b[2]));
  return '[' + pairs.map(pair => '(' + pair.map(repr).join(', ') + ')').join(', ') + ']';
}

// Bind the exact passing receipt before it becomes current. A refusal invalidates the previous record.
export function bind(gates, receiptPath = null) {
  const artifacts = path.dirname(gates), record = path.join(artifacts, RECORD);
  invalidate(gates);
  const input = ticket(artifacts, true), expected = new Map();
  for (const task of input.tasks?.length ? input.tasks : [input]) {
    for (const {ac, check} of task.testAcceptance || []) {
      const row = {task: task.address, ac, check};
      expected.set(JSON.stringify(row), row);
    }
  }
  if (!expected.size) {
    console.log('bindings: no Task data.acceptance_checks; nothing to bind');
    return;
  }
  if (!receiptPath) {
    const pointer = read(path.join(gates, 'current.json'));
    receiptPath = resolvePath(pointer.receipt);
    require(within(resolvePath(gates), receiptPath) && digest(receiptPath) === pointer.sha256,
      'BINDING_FROZEN_MISMATCH: gate receipt is outside this run or has changed');
  }
  receiptPath = resolvePath(receiptPath);
  const receipt = read(receiptPath);
  const base = {schema: 1, receipt: receiptPath, receipt_sha256: digest(receiptPath),
    tree: receipt.tree, candidate_sha: receipt.candidate_sha};
  if ([process.env.VERIFY_ONLY, process.env.TEST_BINDINGS_VERIFY_ONLY].includes('true')) {
    atomic(record, {...base, status: 'verify_only'}, true);
    console.log('bindings: BINDING_MISSING: verification run has no coder bindings');
    return;
  }
  if (!config()) {
    atomic(record, {...base, status: 'no_report'}, true);
    console.log('bindings: BINDING_NO_REPORT: repository has no testReport; no test acceptance is recorded');
    return;
  }
  const name = path.join(artifacts, BINDINGS);
  require(file(name), 'BINDING_MISSING: write ' + name + ' with one verified test for each Task acceptance check');
  let value;
  try { value = read(name); } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error('BINDING_INVALID: ' + BINDINGS + ' is not valid JSON: ' + error.message);
  }
  const rows = parseBindings(value);
  checkBindings(rows, [...expected.values()], receipt.test_report, formatPairs);
  const count = new Set(rows.map(row => JSON.stringify([row.ac, row.test]))).size;
  const limit = input.bindingNodeLimit;
  require(!Number.isInteger(limit) || count <= limit, 'PACKAGE_BUDGET: ' + count +
    ' distinct criterion tests exceed the ' + limit + ' node saves that the completion batch can hold');
  atomic(record, {...base, status: 'bound', bindings_sha256: digest(name), rows}, true);
  console.log('bindings: ' + rows.length + ' bindings for ' + expected.size + ' acceptance checks; record ' + record);
}
