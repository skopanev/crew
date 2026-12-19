// Release only the original batch after a terminal prepush refusal and an external parent hold.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {isDeepStrictEqual as equal} from 'node:util';
import {fileURLToPath} from 'node:url';
import {evidence} from './prepush-evidence.mjs';
import {plain, verifyPins} from '../lane-launcher/group-repair.mjs';
import {durable} from '../lane-launcher/interrupted-proof.mjs';
import {closeJoppaClients} from '../lane-launcher/joppa-api.mjs';
import {Joppa} from '../planning-joppa/mcp.mjs';
import {withFileLock} from '../planning-joppa/file-lock.mjs';
import {configuration} from '../planning-joppa/flow-config.mjs';
import {currentOwned, owned} from '../planning-joppa/planning-claims.mjs';
import {mutate} from '../planning-joppa/publication.mjs';
import {require as need} from '../planning-joppa/common.mjs';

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
