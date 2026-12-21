// An explicit late refusal is independent of the closed run's publication.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {hash, plain, verifyPins} from '../lane-launcher/group-repair.mjs';
import {durable} from '../lane-launcher/interrupted-proof.mjs';
import {closeJoppaClients} from '../lane-launcher/joppa-api.mjs';
import {acquireFileLock, ownsFileLock} from '../planning-joppa/file-lock.mjs';
import {Joppa} from '../planning-joppa/mcp.mjs';
import {mutate} from '../planning-joppa/publication.mjs';
import {digest, require as need} from '../planning-joppa/common.mjs';
import {stageEvidence} from './evidence.mjs';
import {releasedRun, heldReturn} from './released-run.mjs';
import {proveIsolation} from './isolated-proof.mjs';

function freeze(source, proof, manifest, directory) {
  const {folder, sums, state, pin} = source;
  stageEvidence(directory, staging => {
    for (const [name, expected] of Object.entries(sums)) {
      const file = path.join(staging, name === 'artifacts/lander.json' ? 'original/lander.json' : name);
      fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
      const data = plain(path.join(folder, name));
      need(hash(data) === expected, 'Original evidence changed');
      fs.writeFileSync(file, data, {mode: 0o600, flag: 'wx'});
      need(hash(plain(file)) === expected, 'Evidence copy failed');
    }
    durable(path.join(staging, 'owner.json'), {run: folder});
    durable(path.join(staging, 'proof.json'), manifest);
    // Keep the original refusal and the derived repair index separate.
    durable(path.join(staging, 'artifacts/lander.json'), {...state, failed: {[pin.address]: 'BRANCH_GATE_FAIL'},
      isolatedReturn: proof, branchChecks: state.branchChecks.filter(b => b.attempt === proof.attempt)});
  });
}

export async function returnIsolated(args, api) {
  const {file, run, address, revision, parserFile, parserHash, apply} = args;
  const raw = plain(file), config = JSON.parse(raw), {workspace, retained_runs_folder: home} = config;
  const budget = plain(config.repair_budget), dispatcher = JSON.parse(budget);
  need(config.url === api.url && path.isAbsolute(home) && fs.realpathSync(home) === home &&
    !home.startsWith(config.runs_folder + '/') && home !== config.runs_folder, 'Invalid service or evidence root');
  const code = plain(parserFile);
  need(hash(code) === parserHash && ![config.runs_folder, home].some(root => parserFile.startsWith(root + '/')),
    'Use a reviewed parser outside the evidence folders');
  const parser = await import('data:text/javascript;base64,' + code.toString('base64'));
  await api.call('joppa_tree', {workspace});
  await api.call('joppa_help', {workspace});
  const source = releasedRun(config, run, address);
  const {folder, sums, state, pin, repo} = source;
  const lock = path.join(folder, '.lock');
  plain(lock);
  const release = await acquireFileLock(lock, {create: false});
  try {
    const key = 'isolated-' + hash(run);
    const kept = path.join(home, key), reservation = path.join(home, '.' + key);
    need(!fs.lstatSync(kept, {throwIfNoEntry: false}) && !fs.lstatSync(reservation, {throwIfNoEntry: false}),
      'A return already exists. Inspect the saved evidence and mutation receipt');
    const proof = proveIsolation({...source, parser});
    const read = () => api.call('joppa_objects', {workspace, address});
    const live = await read();
    const patch = heldReturn(config, source, live, revision, dispatcher);
    const refs = {target: state.target, base: state.base, pins: [pin]};
    const manifest = {workspace, run, address, revision, refs, proof, parserHash, sums, patch,
      configHash: hash(raw), policyHash: hash(budget)};
    const token = digest(manifest);
    const note = {op: 'note', target: address, id: 'lander-isolated-' + token,
      text: 'BRANCH_GATE_FAIL. Retained the hold and original delivery for repair. Run ' + run +
        '. No acceptance credit. Evidence ' + kept + '/proof.json. Failed test ' + proof.failed[0].slice(0, 360)};
    need(note.text.length <= 1000, 'Evidence path too long for the return note');
    const guard = async () => {
      need(ownsFileLock(release, lock) && plain(file).equals(raw) && plain(config.repair_budget).equals(budget) &&
        plain(parserFile).equals(code) && fs.realpathSync(home) === home, 'Recovery inputs changed');
      const current = releasedRun(config, run, address);
      need(Object.entries(sums).every(([name, sha]) => hash(plain(path.join(folder, name))) === sha),
        'A source receipt changed');
      need(same(heldReturn(config, current, await read(), revision, dispatcher), patch), 'The repair patch changed');
      await verifyPins(config, repo, refs);
    };
    await guard();
    const summary = {run, address, revision, refs, failed: proof.failed, data: patch.command.data,
      digest: token, acceptance_verified: false};
    if (!apply) return {...summary, status: 'preview'};
    need(apply === token, 'Preview digest mismatch');
    fs.mkdirSync(reservation, {mode: 0o700});
    durable(path.join(reservation, 'request.json'), {token, manifest});
    const staged = path.join(reservation, 'copy');
    freeze(source, proof, manifest, staged);
    await guard();
    need(!fs.lstatSync(kept, {throwIfNoEntry: false}), 'A repair record already exists');
    const receipt = path.join(reservation, 'publication.json');
    const result = await mutate(api, receipt, 'joppa_batch', {workspace, operations: [patch, {command: note}]});
    const [save, comment] = result.results;
    need(result.results.length === 2 && save.command.op === 'save_object' && save.object.address === address &&
      save.object.revision === revision + 1 && same(comment.command, {op: 'note', target: address, id: note.id}),
    'Inspect the receipt before any further action');
    durable(path.join(staged, 'return.json'), JSON.parse(plain(receipt)));
    fs.renameSync(staged, kept);
    return {...summary, status: 'returned', newRevision: revision + 1, kept, receipt};
  } finally { release(); }
}

if (import.meta.main) {
  try {
    const argv = process.argv.slice(2);
    const [file, run, address, rev, parserFile, parserHash, flag, apply] = argv;
    need((argv.length === 6 || argv.length === 8 && flag === '--apply' && /^[a-f0-9]{64}$/.test(apply)) &&
      /^[1-9]\d*$/.test(rev) && /^[a-f0-9]{64}$/.test(parserHash),
    'Use CONFIG RUN TASK REVISION PARSER SHA256 [--apply DIGEST]');
    const config = JSON.parse(plain(file));
    const api = new Joppa(config.url, config.token_file, config.mcp_command);
    console.log(JSON.stringify(await returnIsolated({file, run, address, revision: Number(rev), parserFile, parserHash, apply}, api)));
  } catch (error) {
    console.error('Lander return refused. ' + error.message);
    process.exitCode = 1;
  } finally { closeJoppaClients(); }
}
