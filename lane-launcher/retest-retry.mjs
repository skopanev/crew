// Check the confirmed Task saves that returned this retest to the queue.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {hash, plain} from './group-repair.mjs';
import {confirmed, digest, key64, tokenId} from './tester-receipt.mjs';

const read = file => JSON.parse(plain(file));
const need = (ok, message) => { if (!ok) throw new Error('Retest retry: ' + message); };
const terminal = new Set(['SUCCESS', 'FAILURE', 'INTERNAL_ERROR', 'TIMEOUT', 'CANCELLED', 'EXPIRED']);

function stopped(job, candidate, running) {
  const {attempt, key, lease} = running, {token} = lease;
  const proof = read(path.join(job, 'stop-proof-' + token + '.json'));
  const folder = path.join(job, token), evidence = path.join(folder, 'executor-stop.json');
  need(proof.key === key && proof.token === token && proof.attempt === attempt &&
    proof.termination_confirmed === true && proof.external_builds_terminal === true &&
    proof.evidence === evidence && Array.isArray(proof.builds) &&
    proof.builds.every(row => typeof row.id === 'string' && /^[a-zA-Z0-9-]+$/.test(row.id) &&
      terminal.has(row.status)), 'unconfirmed stop');
  const stop = read(evidence);
  need(stop.key === key && stop.token === token && stop.stopped === true &&
    (stop.attempt === undefined || stop.attempt === attempt) &&
    stop.image === candidate.environment.image && stop.cloud_native === lease.cloud_native &&
    stop.broker_binding === lease.broker_binding &&
    (lease.route === 'remote' ? stop.remote === true : !stop.remote), 'different executor stop');
  if (lease.route !== 'cloud') {
    need(!proof.builds.length && !proof.assumed_not_created?.length &&
      !fs.existsSync(path.join(folder, 'cloud-ledger')), 'unexpected external builds');
  }
  let remote;
  if (lease.broker_binding !== undefined || stop.broker) {
    const file = path.join(folder, 'remote.json');
    remote = fs.existsSync(file) && read(file);
    need(lease.route === 'remote' && stop.broker === true &&
      (remote ? remote.machine.id === lease.machine && remote.key === key && remote.token === token &&
        remote.attempt === attempt && remote.image === stop.image && remote.container === stop.container
        : stop.before_docker === true), 'different broker stop');
  }
  if (stop.deferred) {
    // The coordinator owns the list of deferral reasons. No executor can have started.
    need(typeof stop.deferred === 'string' && stop.deferred.trim() && lease.route === 'cloud' &&
      stop.before_docker === true && stop.attempt === attempt && stop.container === null && stop.code === 0 &&
      proof.builds.length === 0 && proof.assumed_not_created?.length === 0 &&
      !['cloud-ledger', 'agent-result.json', 'tester-' + token + '.ids.json', 'host-runs',
        'app-host.request.json', 'app-host.grant.json'].some(name => fs.existsSync(path.join(folder, name))),
    'unproven deferral');
  }
  return {stop, remote};
}

// A storage pause requires evidence from the same broker version and the same attempt.
function brokerStoragePause(job, held, remote) {
  if (held.reason !== 'CONNECTOR_EXIT' || remote?.phase !== 'dispatching' || remote.entered !== true) return false;
  const {id, host, transport, remote_root, switch_version: version} = remote.machine;
  if (typeof version !== 'string' || !version || transport !== 'broker' || path.basename(id) !== id ||
    digest({id, host, transport, remote_root}) !== held.lease.broker_binding) return false;

  const root = path.dirname(path.dirname(job)), folder = path.join(job, held.lease.token);
  need(path.isAbsolute(job) && job === path.join(root, 'jobs', held.key), 'different broker job');
  const file = path.join(root, 'fleet', id + '.storage-' + digest(version) + '.json');
  const log = path.join(folder, 'connector.log');
  if (!fs.existsSync(file) || !fs.existsSync(log)) return false;
  const storage = read(file);
  if (storage.version !== version || storage.status !== 'offline' || storage.reason !== 'storage-failed') return false;

  const lines = plain(log).toString().split(/\r?\n/);
  const failure = "ENOSPC: no space left on device, mkdir '" + path.join(folder, 'air-export') + "'";
  const metadata = /^(?:time="[^"\r\n]+" level=error msg="Error waiting for container: |docker: Error response from daemon: )(?:write|open) \/var\/lib\/(?:desktop-containerd|containerd|docker)\/[^"\r\n]*\/meta\.db: (?:read-only file system|no space left on device)"?$/;
  return lines.includes(failure) && lines.some(line => metadata.test(line));
}

function paused(job, held, {stop, remote}) {
  const {key, lease, reason} = held, {token, machine} = lease;
  if (reason === 'OPERATOR_RESTART') return true;
  if (stop.deferred) return stop.deferred !== 'BACKEND_SEED_MISS';
  if (!stop.broker || lease.route !== 'remote') return false;
  const folder = path.join(job, token), marker = path.join(folder, 'air-disabled.json');
  if (fs.existsSync(marker)) {
    const row = read(marker);
    need(row.key === key && row.token === token && row.machine === machine, 'different broker pause');
    return true;
  }
  for (const name of ['air-battery', 'air-image-missing']) {
    const file = path.join(folder, name);
    if (fs.existsSync(file)) {
      const value = plain(file).toString().trim();
      need(stop.before_docker === true && value === (name === 'air-battery' ? '' : stop.image),
        'different pre-launch pause');
      return true;
    }
  }
  return brokerStoragePause(job, held, remote);
}

function returnState(job, held, queued, evidence) {
  const {lease, attempt, infra_failures: previous} = held, {infra_failures, shard_retry, shard_timeouts} = queued;
  need(Number.isSafeInteger(infra_failures) && infra_failures === previous + Number(!paused(job, held, evidence)),
    'different infrastructure counter');
  const state = {...held, state: 'queued', lease: null, reason: null, infra_failures};
  // Earlier coordinators recorded the stopped machine until the next claim.
  if (queued.retry_machine !== undefined) state.retry_machine = lease.machine;
  delete state.shard_retry;
  if (!equal(shard_timeouts, held.shard_timeouts)) {
    need(lease.cloud_native && Array.isArray(shard_timeouts) && shard_timeouts.length &&
      shard_timeouts.every(row => held.shard_timeouts?.some(old => equal(old, row)) ||
        row.token === lease.token && row.attempt === attempt && row.manifest_sha256 === held.manifest_sha256 &&
        key64(row.files_sha256) && Number.isSafeInteger(row.shard) && row.shard > 0 &&
        Number.isSafeInteger(row.seconds) && row.seconds > 0),
    'different shard timeouts');
    state.shard_timeouts = shard_timeouts;
  }
  if (shard_retry !== undefined) {
    need(lease.cloud_native && shard_retry.token === lease.token && shard_retry.attempt === attempt &&
      key64(shard_retry.sha256) && shard_timeouts?.some(row => row.token === lease.token &&
        row.shard === shard_retry.shard), 'different shard retry');
    state.shard_retry = shard_retry;
  }
  return state;
}

function verifyActiveResult(job, running, data, stop) {
  const {lease: {token, machine, cloud_native}, attempt, key, manifest_sha256} = running;
  const raw = plain(path.join(job, 'agent-result-' + token + '.json')), row = JSON.parse(raw);
  need(row.schema === 1 && row.key === key && row.token === token && row.attempt === attempt &&
    row.manifest_sha256 === manifest_sha256 && row.machine === machine && row.cloud_native === cloud_native,
  'different agent result');
  if (stop) {
    need(!stop.deferred && row.status === 'infra' && row.passed !== true &&
      (cloud_native === undefined || row.route === 'local' && stop.build_status === 'SUCCESS' &&
        tokenId(stop.build_id) && stop.result_sha256 === digest(row)), 'different infrastructure result');
  } else {
    need(row.status === 'completed' && typeof row.passed === 'boolean', 'missing completed result');
  }
  const state = {...running, state: stop ? 'infra_hold' : 'awaiting_verification', result_sha256: hash(raw)};
  need(equal(data, {tester: state}), 'different result receipt');
  return state;
}

function hold(job, running, stop, take, has) {
  const {token} = running.lease;
  const result = 'result-' + token, held = 'hold-' + token;
  if (!has(result) && !has(held)) {
    need(stop.deferred && !has('agent-result-' + token), 'missing hold or result');
    return running;
  }
  need(!has(result) || !has(held), 'ambiguous hold');
  if (has(result)) return verifyActiveResult(job, running, take(result), stop);
  const data = take(held), state = {...running, state: 'infra_hold', reason: data.tester.reason};
  need(typeof state.reason === 'string' && state.reason.trim(), 'missing hold reason');
  need(equal(data, {tester: state}), 'different hold state');
  return state;
}

function renew(running, token, rows, take) {
  const prefix = 'heartbeat-' + token + '-';
  for (const [file, cmd] of rows) {
    if (!file.startsWith(prefix)) continue;
    const sequence = running.lease.sequence + 1, name = prefix + sequence;
    need(file === name || file === name + '-revision-' + digest([cmd.revision]).slice(0, 16),
      'different heartbeat sequence');
    const data = take(file), {expires_at} = data.tester.lease;
    need(Date.parse(expires_at) > Date.parse(running.lease.expires_at), 'invalid lease extension');
    running = {...running, lease: {...running.lease, sequence, expires_at}};
    need(equal(data, {tester: running}), 'different heartbeat');
  }
  return running;
}

// A later claim can already exist when a reviewer checks a historical queue revision.
export function verifyRetry({job, names, candidate, address, workspace, command, expected, limit}) {
  let state = command.data.tester, revision = command.revision + 1;
  const rows = new Map(), has = name => names.includes(name + '.json');
  for (const file of names.filter(name => /^(claim|retry|heartbeat|result|hold)-.*\.json$/.test(name))) {
    const row = read(path.join(job, file));
    if (row.status === 'rejected' || row.arguments.operations[0].command.revision >= limit) continue;
    need(row.arguments.alias === 'crew/tester', 'different Tester alias');
    rows.set(file.slice(0, -5), confirmed(row, workspace, address, 1));
  }
  const ordered = [...rows].sort((a, b) => a[1].revision - b[1].revision);
  const take = name => {
    const cmd = rows.get(name);
    need(cmd && rows.delete(name) && cmd.revision >= revision && cmd.revision + 1 <= limit,
      'missing or stale ' + name);
    revision = cmd.revision + 1;
    return cmd.data;
  };
  for (const [name] of ordered) {
    if (!name.startsWith('claim-')) continue;
    const token = name.slice(6), data = take(name), {lease} = data.tester;
    need(tokenId(token) && lease.token === token && lease.sequence === 0 &&
      ['local', 'cloud', 'remote'].includes(lease.route) && typeof lease.machine === 'string' &&
      lease.machine.trim() && Number.isFinite(Date.parse(lease.expires_at)), 'different claim lease');
    const running = {...state, state: 'running', attempt: state.attempt + 1, lease};
    for (const field of ['local_retry', 'retry_machine', 'retry_host_app', 'unsupported_machines']) delete running[field];
    const assignee = 'crew-tester:' + state.key.slice(0, 16) + ':' + token;
    need(equal(data, {assignee, tester: running}), 'different claim');
    const last = renew(running, token, ordered, take);
    // The active claim must follow the last confirmed queue. Only earlier attempts need a retry.
    if (expected.lease?.token === token) {
      state = expected.state === 'awaiting_verification'
        ? verifyActiveResult(job, last, take('result-' + token)) : last;
      break;
    }
    const evidence = stopped(job, candidate, last);
    const held = hold(job, last, evidence.stop, take, has);
    const retry = take('retry-' + token);
    state = returnState(job, held, retry.tester, evidence);
    need(equal(retry, {assignee: null, tester: state}), 'different queued state');
  }
  need(!rows.size && equal(expected, state), 'Different retest queue receipt or revision');
}
