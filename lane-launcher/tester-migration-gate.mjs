// Verify the same migration failure on three local attempts or three confirmed native builds.
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {bytes, exists, need, sha} from './host-pressure.mjs';
import {cloudAttempt} from './tester-migration-cloud.mjs';
import {checkedNote, digest, key64, tokenId} from './tester-receipt.mjs';

function failedSelection(manifest, result, log) {
  const report = result.app_report, files = manifest.selection.appLiveE2e;
  const rows = report.files.filter(row => row.file.endsWith('/run.playwright.json'));
  need(Array.isArray(files) && files.length === 1 && report.scope === 'observed' && report.complete === false &&
    (report.status === 'unavailable' || report.status === 'collected' && report.has_failure === false) &&
    rows.length === 1 && !report.files.some(row => row.file.endsWith('/run.json')), 'Expected one unbound test report');
  const [row] = rows, parts = row.file.split('/');
  need(parts.length === 3 && /^[\w-]+$/.test(parts[0]) && tokenId(parts[1]), 'Invalid test report path');
  const raw = bytes(path.join(result.run, 'artifacts/app-report/native', row.file));
  const {suites, stats, errors} = JSON.parse(raw), [suite] = suites;
  const tests = new Set(manifest.tests.map(test => test.address)), ids = new Map();
  need(sha(raw) === row.sha256 && !errors.length && suites.length === 1 && !suite.suites?.length &&
    files[0].endsWith('/' + suite.file) && !stats.expected && !stats.flaky && !stats.skipped &&
    stats.unexpected > 0 && stats.unexpected === suite.specs.length && stats.unexpected === tests.size &&
    tests.size === manifest.tests.length, 'Incomplete migration failure report');
  const lines = log.trimEnd().split('\n');
  const guards = lines.filter(line => line.startsWith('MigrationGuardError:'));
  need(guards.length === tests.size && new Set(guards).size === 1 &&
    /^MigrationGuardError: SCHEMA_CUTOVER_ACTIVE\b/.test(guards[0]) &&
    lines.at(-2).includes(files[0] + ' created 0 bound reports') && lines.at(-1).endsWith('exited 125'),
  'Different migration guard or bound report');
  for (const spec of suite.specs) {
    const [, id] = /^\[test_id:([\w-]+)\] /.exec(spec.title) ?? [];
    const [test] = spec.tests, [failure] = test.results;
    need(id && !spec.title.includes('[test_id:', 1) && tests.delete('test:' + id) &&
      typeof spec.id === 'string' && spec.id && !ids.has(spec.id) && spec.file === suite.file &&
      spec.tests.length === 1 && test.expectedStatus === 'passed' && test.status === 'unexpected' &&
      test.results.length === 1 && failure.status === 'failed' && failure.errors.length === 1 &&
      failure.error.message.startsWith('AssertionError:') && failure.error.message.includes('migration failed') &&
      failure.stderr.some(line => line.text?.includes('\n' + guards[0] + '\n')), 'Unrelated live test failure');
    ids.set(spec.id, id);
  }
  return {guard: guards[0], ids: [...ids].sort(), outputs: result.live_backend.outputs};
}

function migrationGate(job, row) {
  const {start, end, stop, proof, item, attempt} = row;
  const {key, digest: manifestHash, manifest: m, dir} = job, {token, machine, route} = start.lease;
  const run = path.join(dir, token, 'worker', key + '-' + token, 'run');
  const raw = bytes(path.join(dir, 'agent-result-' + token + '.json')), result = JSON.parse(raw);
  const build = route === 'cloud' ? cloudAttempt(job, row, result, raw) : null;
  if (route !== 'cloud') need(route === 'local' && !start.lease.cloud_native && !start.lease.cloud_project && !start.lease.broker_binding &&
    !proof.remote && !proof.broker && !exists(path.join(dir, token, 'cloud-ledger')) &&
    !stop.cloud_project && equal(stop.builds, []) && equal(stop.assumed_not_created, []) &&
    proof.code === 0 && !proof.cloud_native && !proof.cloud_project && !proof.before_docker &&
    proof.build_id === undefined && proof.image === m.environment.image &&
    (proof.attempt === undefined || proof.attempt === attempt) && result.route === route && result.cloud_native == null,
  'Expected a confirmed local executor');
  need(sha(raw) === end.result_sha256 && result.key === key && result.token === item.token && result.token === token &&
    result.manifest_sha256 === manifestHash && result.run === run && result.attempt === attempt &&
    result.machine === machine &&
    result.status === 'infra' && result.passed === false && result.exit_code === 1 && result.timed_out === false &&
    /^[a-f0-9]{40}$/.test(m.shared_types_sha) && result.live_backend.backend_sha === m.shared_types_sha &&
    Object.keys(result.live_backend.outputs).length && Object.values(result.live_backend.outputs).every(key64),
  'Expected a confirmed infrastructure failure');
  const folder = path.dirname(result.receipt), log = path.join(folder, '1.log');
  need(path.dirname(folder) === path.join(run, 'artifacts/gates') && /^[a-f0-9]{32}$/.test(path.basename(folder)) &&
    result.receipt === path.join(folder, 'receipt.json'), 'Different gate directory');
  const packet = bytes(result.receipt), gate = JSON.parse(packet), [check] = gate.checks;
  need(sha(packet) === result.receipt_sha256 && gate.schema === 1 && gate.run === run && gate.base === m.commit &&
    gate.tree === m.tree && gate.module === m.repository && gate.task === m.claim.ticket.id &&
    gate.execution_finished === true && gate.unchanged === true && gate.passed === false && !gate.interrupted &&
    gate.termination_confirmed !== false && equal(gate.commands, m.commands) && gate.checks.length === 1 &&
    check.command === m.commands[0] && check.exit_code === 125 && check.stdout_matches === true &&
    check.termination_confirmed !== false && check.timed_out === false && check.log === log, 'Different migration gate');
  const output = bytes(log);
  need(sha(output) === check.sha256, 'Different migration log');
  return {build, selection: failedSelection(m, result, output.toString()), log, receipt: result.receipt,
    failure: {token, route, log_sha256: check.sha256, receipt_sha256: result.receipt_sha256}};
}

export function migrationChecks(job, node, policy, requests) {
  const {tester, tags} = node.document.data, token = tester.stopped_token;
  const gates = [], after = [];
  function verify(row) {
    const {start, running, end, batch, retry, item, attempt} = row;
    const final = attempt === 3, change = final ?
      {state: 'stuck', stopped_token: token, reason: 'INFRA_RETRIES_EXHAUSTED', cause: 'GATE_INFRA exit 1'} :
      {state: 'queued', retry_machine: running.lease.machine, reason: null};
    need(attempt <= 3 && (token === item.token) === final && retry.data.assignee === null &&
      equal(end, {...running, state: 'infra_hold', result_sha256: end.result_sha256}) &&
      equal(retry.data.tester, {...end, ...change, lease: null, infra_failures: attempt}),
    'Different migrated retry');
    if (final) {
      const note = checkedNote(batch, 1, node.address, 'infra-' + token + '-' + digest(node.address).slice(0, 12));
      need(equal(retry.data.tags, [...tags, policy.exhaustedTag]) &&
        note.includes(path.join(job.dir, 'stop-proof-' + token + '.json')), 'Expected the original Task stop');
    }
    const route = start.lease.route;
    need(!gates.length || route === gates[0].failure.route, 'Mixed migration routes');
    if (route === 'cloud') need(node.document.data[policy.attemptField]?.count === 1 &&
      policy.maxAttempts === 2 && job.name === 'accept.json', 'Expected the original cloud repair at one attempt');
    const gate = migrationGate(job, row);
    need(!gate.build || gates.every(previous => previous.build !== gate.build), 'Reused cloud build');
    need(!gates.length || equal(gate.selection, gates[0].selection), 'Migration failures differ');
    gates.push(gate);
    after.push({token: item.token, receipt: gate.failure.receipt_sha256, stop: item.stop_sha256, revision: retry.revision + 1});
  }
  return {requests, token, verify, gates, after};
}
