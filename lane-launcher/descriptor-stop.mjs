// An independent process check can authorize a new review. The original guard still failed closed.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {bytes, directory, json, need, policyFor, sha} from './host-pressure.mjs';
import {requireExited} from './build-process-identity.mjs';

export function manualFiles(run, reserved) {
  const folder = directory(path.join(run.config.sourceRoot, '.medulla', 'manual-fixes'));
  const key = run.task.replace(':', '-');
  const matches = fs.readdirSync(folder).filter(name => name.startsWith(key + '.')).sort();
  need(equal(matches, [key + '.bundle', reserved]), 'ambiguous manual correction');
  return {file: path.join(folder, reserved), bundle: path.join(folder, key + '.bundle')};
}

function correction(run, binding, pins) {
  const {claim, repository, task, config} = run, ticket = claim.ticket;
  const name = path.basename(binding.folder), reserved = task.replace(':', '-') + '.reserved-' + name + '.json';
  need(/^[\w-]+$/.test(name) && /^[a-f0-9]{8}$/.test(binding.run) && name.endsWith('-' + binding.run) &&
    !ticket.retained && !ticket.repair && !ticket.integrationRepair && !ticket.overtimeRecovery &&
    !ticket.readyBranch && !ticket.recovery && claim.digest === binding.contract &&
    ticket.repository === repository.id && claim.tasks[0].digest === binding.contract, 'not an ordinary correction');
  const {file, bundle} = manualFiles(run, reserved), raw = bytes(file), manifest = JSON.parse(raw);
  const artifact = key => bytes(path.join(directory(path.join(binding.folder, 'artifacts')), key));
  const saved = artifact('claim.json'), record = artifact('manual-fix.json'), kit = artifact('manual-fix.bundle');
  const {fix, source_head} = manifest;
  need(equal(JSON.parse(saved), {...claim, joppa_url: config.joppa.url, excluded_tags: config.joppa.excludeTags ?? [],
    run_dir: binding.folder}) && /^[a-f0-9]{40}$/.test(fix) && /^[a-f0-9]{40}$/.test(source_head) &&
    fix !== source_head && fix !== pins.target && kit.equals(bytes(bundle)) &&
    equal(manifest, {schema: 1, workspace: claim.workspace, task, route: 'ordinary', repository: repository.id,
      claim_revision: binding.revision, contract_digest: binding.contract, target: repository.targetBranch,
      base: pins.target, source_head, fix, tree: pins.tree, bundle_sha256: sha(kit)}) &&
    equal(JSON.parse(record), {schema: 1, task, run: name, reserved, manifest_sha256: sha(raw), route: 'ordinary',
      base: pins.target, repair_head: pins.target, source_head, fix, fix_tree: pins.tree, expected_tree: pins.tree,
      target: pins.target, target_branch: repository.targetBranch}), 'manual correction or reservation changed');
  return {reserved, manifest: sha(raw), bundle: sha(kit), record: sha(record), claim: sha(saved), fix, source_head};
}

export function descriptorStop(run, pins) {
  const {hostStartup: host, pressureHold: hold, result, worker} = run, root = directory(host.control);
  const id = pins.descriptor, file = name => path.join(root, name);
  need(typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) &&
    pins.base === undefined && pins.held === undefined && !hold.receipt &&
    hold.error === 'HOST_HOLD: writers unconfirmed' && directory(file('hold')) &&
    sha(bytes(file('crew-host-exec.json'))) === host.buildDescriptor, 'wrong descriptor hold');
  const attempt = 'attempt-' + id + '.json', invocation = 'invocation-' + id + '.json';
  const receipt = 'crew-host-exec-guard-' + id + '.json';
  need(equal(fs.readdirSync(root).filter(n => /^(attempt-|invocation-|build-|\.writing-)|-guard-/.test(n)).sort(),
    [attempt, receipt, invocation]), 'unexpected host attempts');
  const raw = bytes(file(invocation)), row = JSON.parse(raw), binding = json(file(attempt));
  const guardBytes = bytes(file(receipt)), guard = JSON.parse(guardBytes), digest = sha(guardBytes);
  need(equal(row, {schema: 1, state: 'finished', receipt: file(receipt), binding, pressure: {uncertain: true},
    verified: true, code: 20, signal: null, sha256: digest}) && binding.uuid === id &&
    binding.name === 'crew-host-exec' && binding.node === 'create_worktree' && binding.step === 2 &&
    binding.attempt === '002.p1' && binding.seat === null &&
    Object.entries(policyFor(run)).every(([key, value]) => value === binding[key]), 'wrong manual import invocation');
  const rootPid = guard.root, time = Date.parse(guard.observed_at);
  need(guard.schema === 1 && guard.mode === 'prefix' && guard.outcome === 'fail_closed' &&
    guard.reason === 'FD_PROBE_FAILED' && guard.fail_closed === true && guard.stop_confirmed === true &&
    [undefined, false].includes(guard.survivors_unknown) && equal(guard.survivors, []) && equal(guard.members, []) &&
    equal(guard.pid_reuse_events, []) && guard.child_signal === null && guard.child_exit_code === 0 &&
    !Object.hasOwn(guard, 'pressure_marker') && [undefined, id].includes(guard.invocation_uuid) &&
    rootPid.uid === process.getuid() && Number.isFinite(Date.parse(rootPid.lstart)) &&
    equal(guard.stopped_pids, [{pid: rootPid.pid, lstart: rootPid.lstart, signal: 'SIGTERM'}]) &&
    Date.parse(worker.startedAt) <= binding.started && binding.started <= time && time <= Date.parse(result.finishedAt),
  'descriptor failure does not prove a stop');
  requireExited([worker.pid, run.launchPgid], guard);
  const manual = {...correction(run, binding, pins), invocation: sha(raw), attempt: sha(bytes(file(attempt)))};
  return {receipt: digest, record: {snapshot: hold.snapshot, stops: [{binding}]}, manual};
}
