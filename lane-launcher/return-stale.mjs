// Opt-in operator action. The configured Tester supplies its candidate and stop validators.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {acquireFileLock, ownsFileLock} from '../planning-joppa/file-lock.mjs';
import {durable} from './interrupted-proof.mjs';
import {exists, json, need, sha, bytes} from './host-pressure.mjs';
import {checkedNote, confirmed, key64} from './tester-receipt.mjs';
import {stalePlan} from './stale-plan.mjs';

export async function returnStale(rt, adapter, address, revision, apply) {
  const lock = path.join(rt.config.state_dir, 'exchange.json');
  const release = apply ? await acquireFileLock(lock, {create: false}) : null;
  try {
    await rt.readApi('joppa_tree', {});
    await rt.readApi('joppa_help', {});
    const plan = () => stalePlan(rt, adapter, address, revision);
    const {root, proof, task, token} = await plan();
    const {workspace, parent, parentRevision, refs, tester, tests, changes, repair, repository} = proof;
    const name = 'stale-' + tester.key, reservation = path.join(root, '.' + name), kept = path.join(root, name);
    need(!exists(reservation) && !exists(kept), 'Inspect the existing return and receipt');
    const summary = {address, revision, parent, parentRevision, refs, tester, tags: proof.tags, changes,
      attempts: proof.attempts, limit: proof.limit, previousTests: tests.before.length, currentTests: tests.after.length,
      added: tests.added, digest: token, acceptance_verified: false};
    if (!apply) return {...summary, status: 'preview'};
    need(token === apply, 'Preview digest mismatch');
    fs.mkdirSync(reservation, {mode: 0o700});
    const staged = path.join(reservation, 'copy'), artifacts = path.join(staged, 'artifacts');
    durable(path.join(staged, 'proof.json'), proof);
    // Index the stopped snapshot separately. The original Lander result remains authoritative.
    durable(path.join(artifacts, 'input.json'), {source: 'tester', workspace, items: [task]});
    durable(path.join(artifacts, 'lander.json'), {source: 'tester', repository, target: refs.target,
      pins: refs.pins, failed: {[address]: repair.reason}, original: repair, staleReturn: token});
    const receipt = path.join(reservation, 'request.json'), id = 'tester-stale-' + token;
    const operations = changes.map(command => ({command}));
    for (const target of [address, parent]) operations.push({command: {op: 'note', id, target,
      text: 'STALE_TEST_CONTRACT. Retain the pending branch and all previous attempts. Require a new candidate, review and Tester run. Evidence ' + token}});
    need((await plan()).token === token && ownsFileLock(release, lock) && !exists(receipt) && !exists(kept),
      'Inputs changed before the return');
    await adapter.mutation(rt, receipt, operations);
    const row = json(receipt);
    need(same(row.arguments.operations, operations), 'Inspect the recorded operation list');
    for (const [i, target] of [address, parent].entries()) {
      confirmed(row, workspace, target, 4, i);
      checkedNote(row, i + 2, target, id);
    }
    durable(path.join(staged, 'return.json'), row);
    fs.renameSync(staged, kept);
    return {...summary, status: 'returned', newRevision: revision + 1, newParentRevision: parentRevision + 1, receipt, kept};
  } finally { release?.(); }
}

if (import.meta.main) {
  let api;
  try {
    const argv = process.argv.slice(2), [file, address, rev, flag, apply] = argv;
    need((argv.length === 3 || argv.length === 5 && flag === '--apply' && key64(apply)) &&
      /^task:[a-zA-Z0-9_-]+$/.test(address) && /^[1-9]\d*$/.test(rev) && Number.isSafeInteger(Number(rev)),
    'Use CONFIG TASK REVISION [--apply DIGEST]');
    const config = fs.realpathSync(file);
    const load = name => import(pathToFileURL(path.join(path.dirname(config), 'tester', name + '.mjs')).href);
    const settings = [config, path.resolve(path.dirname(config), json(config).dolber_config)];
    const fingerprint = () => settings.map(file => sha(bytes(file)));
    const initial = fingerprint();
    const {runtime, active, mutation} = await load('runtime');
    const rt = await runtime(config);
    api = await import(pathToFileURL(path.join(rt.config.engine, 'lane-launcher/joppa-api.mjs')).href);
    active(rt.config);
    const {loadCandidate, fresh} = await load('candidate-load');
    const {stopProof} = await load('stop-proof');
    const {testSnapshots} = await load('joppa-reads');
    const adapter = {loadCandidate, fresh, stopProof, testSnapshots, mutation: (...args) => {
      need(same(initial, fingerprint()), 'Configuration changed');
      return mutation(...args);
    }};
    console.log(JSON.stringify(await returnStale(rt, adapter, address, Number(rev), apply)));
  } catch (error) {
    console.error('Tester return refused. ' + error.message);
    process.exitCode = 1;
  } finally { api?.closeJoppaClients(); }
}
