// Release only the original batch after a terminal prepush refusal and an external parent hold.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {isDeepStrictEqual as equal} from 'node:util';
import {fileURLToPath} from 'node:url';
import {cachedPrepush} from './candidate-policy.mjs';
import {verifyPrepush} from '../lane-launcher/group-return.mjs';
import {hash, plain, verifyPins} from '../lane-launcher/group-repair.mjs';
import {durable} from '../lane-launcher/interrupted-proof.mjs';
import {closeJoppaClients} from '../lane-launcher/joppa-api.mjs';
import {Joppa} from '../planning-joppa/mcp.mjs';
import {withFileLock} from '../planning-joppa/file-lock.mjs';
import {configuration} from '../planning-joppa/flow-config.mjs';
import {claimed, currentOwned, marker, owned, saveCommand} from '../planning-joppa/planning-claims.mjs';
import {mutate} from '../planning-joppa/publication.mjs';
import {require as need} from '../planning-joppa/common.mjs';

function evidence(file, run) {
  const sums = {};
  const bytes = filename => {
    const data = plain(filename);
    sums[filename] = hash(data);
    return data;
  };
  const config = JSON.parse(bytes(file)), folder = path.join(config.runs_folder, run);
  const target = path.join(folder, 'artifacts');
  const read = name => JSON.parse(bytes(path.join(target, name + '.json')));
  const state = read('lander'), input = read('input'), hold = read('parent-hold');
  const result = read('result'), output = read('operations'), claim = read('claim');
  const outcome = JSON.parse(bytes(path.join(folder, 'outcome.json')));
  const journal = bytes(path.join(folder, 'journal.jsonl')).toString().trim().split('\n').map(JSON.parse);
  const [, build, publish] = journal;
  need(outcome.outcome === 'failed' && outcome.run_id === run.split('-').at(-1) &&
    outcome.error?.node === 'clean_failure' && outcome.error.signal === 'CLEANED' &&
    equal(journal.map(row => [row.node, row.signal, row.next]), [
      ['prepare', 'PREPARED', 'build'], ['build', 'REPORT', 'publish'], ['publish', 'BLOCKED', 'complete_ac'],
      ['complete_ac', 'BLOCKED', 'clean_failure'], ['clean_failure', 'CLEANED', '__exit_fail__']]) &&
    build.message === 'PREPUSH_FAILED' && publish.message === 'An owning AC is excluded from work' &&
    result.reason === publish.message && result.status === 'blocked' && result.claim_released === false &&
    result.needs_recovery === true && !result.release_pending && hold.run === run &&
    output.outcome?.status === 'blocked' && output.outcome.reason_code === 'PREPUSH_FAILED' && equal(output.operations, []),
  'Expected a terminal prepush failure blocked by an owning AC');
  need(!fs.readdirSync(target).some(name => /^(publication|release|push-|landing\.)/.test(name)) &&
    !fs.readdirSync(folder).some(name => name.startsWith('push-')), 'Publication or release may have started');
  const repo = config.repositories.find(item => item.id === state.repository);
  const {checked, pins, base} = state, proof = checked?.prepushFailure;
  need(repo && repo.targetBranch === state.target && state.pending === 'PREPUSH_FAILED' &&
    !state.landed && !state.hookProof && !state.landed_at && !state.rebuilds && !fs.existsSync(state.checkout) &&
    equal(state.accepted, []) && equal(state.deferred, []) && equal(state.failed, {}) &&
    state.fullCheckCount === 1 && equal(state.fullCheckHistory, [checked]) && checked.passed === false &&
    !checked.skipped && !checked.tolerated && proof && pins.length > 0 && pins.length <= 50 &&
    new Set(pins.map(pin => pin.head)).size === pins.length &&
    equal(cachedPrepush(repo, base, pins.map(pin => pin.head)), proof), 'Missing the original zero-landing refusal');
  verifyPrepush(target, state, repo, pins);
  need(input.workspace === config.workspace && claim.server === config.url && claim.tool === 'joppa_batch' &&
    claim.arguments.workspace === config.workspace && !claim.revisions &&
    claim.arguments.operations.length === pins.length && Object.keys(claimed(claim)).length === pins.length &&
    new Set(pins.map(pin => pin.address)).size === pins.length &&
    equal(hold.tasks, input.items.map(item => item.address)) && hold.tasks.length === pins.length,
  'The claim, assignment and parent hold differ');
  const owner = marker(target), revisions = {};
  const operations = claim.arguments.operations.map(({command}, index) => {
    const saved = claim.result.results[index].object, address = 'task:' + command.id;
    const item = input.items.find(row => row.address === address), data = item?.document.data;
    const pin = pins.find(row => row.address === address);
    need(command.kind === 'task' && equal(command.data, {assignee: owner}) && saved.address === address &&
      Number.isSafeInteger(saved.revision) && saved.revision > 1 && saved.revision === command.revision + 1 &&
      item?.kind === 'task' && item.current_revision === saved.revision && data.assignee === owner &&
      data.repository === repo.id && pin && data.delivery?.state === 'pending' &&
      data.delivery.branch === pin.branch && data.delivery.head === pin.head && data.commit === pin.head &&
      data.delivery.target === state.target, 'Invalid original claim or delivery: ' + address);
    revisions[address] = saved.revision;
    return {command: saveCommand({address, kind: 'task', current_revision: saved.revision}, null,
      'Release this stopped batch after a verified prepush refusal.')};
  });
  need(equal(revisions, input.claim_revisions), 'The assignment revisions differ from the claim');
  return {config, target, repo, state, claim, result, operations, owner, revisions,
    digest: hash(JSON.stringify({sums, operations}))};
}

async function inspect(file, run, api) {
  const data = evidence(file, run);
  const {config, repo, state, claim, target, revisions} = data;
  need(api.url === config.url, 'The service changed');
  const held = await currentOwned(api, config.workspace, target);
  need(equal(revisions, Object.fromEntries(Object.entries(held).map(([id, row]) => [id, row.current_revision]))),
    'The run no longer holds the exact original revisions');
  await owned(api, config.workspace, claim);
  await verifyPins(config, repo, state);
  for (const {head} of state.pins) {
    const git = spawnSync('git', ['--no-replace-objects', 'merge-base', '--is-ancestor', head, state.base],
      {cwd: repo.path, timeout: 10000, env: {...process.env, GIT_NO_LAZY_FETCH: '1'}});
    need(git.status === 1 && !git.error, 'A head is already on target or ancestry is unknown');
  }
  need(evidence(file, run).digest === data.digest, 'The evidence changed during inspection');
  return data;
}

// Only the finalizer of this run may initiate recovery without an operator preview.
export async function releaseHeldPrepush(file, config, folder) {
  const run = path.basename(folder);
  need(path.join(config.runs_folder, run) === folder && fs.realpathSync(folder) === folder,
    'The completed run is outside the configured folder');
  const target = path.join(folder, 'artifacts');
  const result = JSON.parse(plain(path.join(target, 'result.json')));
  if (result.claim_released !== false || result.needs_recovery !== true ||
      JSON.parse(plain(path.join(target, 'lander.json'))).pending !== 'PREPUSH_FAILED') return;
  const initial = evidence(file, run);
  need(initial.target === target && equal(configuration(file, JSON.stringify(initial.config), config.input ?? 0), config),
    'The Lander snapshot differs from the completed workflow');
  return recoverPrepush(file, run, initial.digest);
}

export async function recoverPrepush(file, run, apply) {
  need(/^\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d-[a-f0-9]{8}$/.test(run), 'Use the full native run name');
  const initial = evidence(file, run), {config, target} = initial;
  const lock = path.join(path.dirname(target), '.lock');
  plain(lock);
  const api = new Joppa(config.url, config.token_file, config.mcp_command);
  await api.call('joppa_tree', {workspace: config.workspace});
  await api.call('joppa_help', {workspace: config.workspace});
  return withFileLock(lock, async () => {
    const {digest, owner, revisions, operations, result} = await inspect(file, run, api);
    need(initial.digest === digest, 'The run changed before recovery');
    const preview = {run, digest, owner, revisions, action: 'Clear only the assignee on each original Task'};
    if (apply == null) return {...preview, dryRun: true};
    need(digest === apply, 'The reviewed digest differs');
    const reply = await mutate(api, path.join(target, 'release.json'), 'joppa_batch',
      {workspace: config.workspace, operations});
    need(reply.results?.length === operations.length && reply.results.every(({object}, i) =>
      object.address === 'task:' + operations[i].command.id && object.revision === operations[i].command.revision + 1),
    'Check the release receipt before any further action');
    need(!Object.keys(await currentOwned(api, config.workspace, target)).length, 'The run still holds claims');
    durable(path.join(target, 'result.json'), {...result, claim_released: true, needs_recovery: false,
      acceptance_verified: false, release_pending: false, prepush_recovery: digest,
      item_revisions: Object.fromEntries(reply.results.map(({object}) => [object.address, object.revision]))});
    return {...preview, released: true};
  }, {timeoutMs: 2000, localOnly: true});
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [file, run, mode, digest, ...extra] = process.argv.slice(2);
    need(file && run && !extra.length && (mode === '--dry-run' && digest === undefined ||
      mode === '--apply' && /^[a-f0-9]{64}$/.test(digest)), 'Use lander:recover-prepush CONFIG RUN (--dry-run | --apply DIGEST)');
    console.log(JSON.stringify(await recoverPrepush(path.resolve(file), run, digest), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 2; }
  finally { closeJoppaClients(); }
}
