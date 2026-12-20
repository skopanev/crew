// A target refresh reuses one failed delivery without a correction bundle.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual as equal} from 'node:util';
import {verifyPreviousRefresh} from './return-replacement.mjs';
import {confirmRefreshHistory} from './refresh-release.mjs';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';
import {checkRefreshMerge} from '../lane/bin/delivery-repair-worktree.mjs';
import {reviewGit} from './review-source.mjs';
import {laneGit} from './checkout-git.mjs';
import {groupFolder, hash, need, plain, testerSource} from './group-repair.mjs';
import {withinTaskPaths, taskRepositoryChoice} from './task-contract.mjs';

const oid = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const validPath = file => typeof file === 'string' && file.split('/').every(part =>
  /^[\w.@+-]+$/.test(part) && !['.', '..'].includes(part));
const fields = ['status', 'kind', 'task', 'task_revision', 'ac_revision', 'repository', 'branch', 'source_head',
  'target', 'target_head', 'tester_key', 'source_sha256', 'expected_tree', 'prerequisite', 'path', 'old_blob',
  'new_blob', 'authorization'].sort();

export function refreshPins(pins) {
  const {authorization, path: file} = pins;
  // A replacement of a stale reviewed return also names the old return digest.
  const names = Object.keys(pins).filter(name => name !== 'previous_return' || !digest(pins.previous_return)).sort();
  need(equal(names, fields) && pins.status === 'review_only' && pins.kind === 'target_refresh' &&
    [pins.source_head, pins.target_head, pins.expected_tree, pins.prerequisite, pins.old_blob, pins.new_blob].every(oid) &&
    pins.old_blob !== pins.new_blob && digest(pins.tester_key) && digest(pins.source_sha256) &&
    authorization && typeof authorization === 'object' && !Array.isArray(authorization) && Object.keys(authorization).length &&
    validPath(file),
  'Expected only the pinned target refresh and its authorization');
}

function cleanRefresh(git, repo, pins, tester) {
  const {source_head: head, target_head: base, expected_tree: merged} = pins;
  need(tester.kind === 'target_refresh' && tester.sourceHash === pins.source_sha256 &&
    tester.key === pins.tester_key, 'Different refresh source');
  for (const id of [head, base]) need(git('cat-file', '-t', id) === 'commit', 'Expected a commit');
  const ancestor = git('merge-base', '--all', head, base);
  need(oid(ancestor) && git('merge-tree', '--write-tree', '--no-messages', head, base) === merged &&
    merged !== tester.sourceTree, 'Expected one merge base and a clean change to the source');
  const files = (a, b) => git('diff', '--name-only', '--no-renames', '-z', a, b);
  const source = new Set(files(ancestor, head)), changed = files(base, merged);
  need(changed.length && changed.every(name => source.has(name) && !/[\s\\\uFFFD]/.test(name) &&
    withinTaskPaths(name, repo.paths)), 'The refresh is empty or outside the original change');
  return prerequisites(git, repo, pins, ancestor, merged);
}

// The verifier can check additional fixes against the same objects without access to the Git runner.
function prerequisites(git, repo, pins, ancestor, merged) {
  const {source_head: head, target_head: base} = pins;
  const check = ({commit, path: file, old_blob: before, new_blob: after}) => {
    need([commit, before, after].every(oid) && before !== after && validPath(file) && withinTaskPaths(file, repo.paths) &&
      git('cat-file', '-t', commit) === 'commit', 'Invalid prerequisite commit, path or blobs');
    git('merge-base', '--is-ancestor', commit, base);
    const entry = ref => git('--literal-pathspecs', 'ls-tree', ref, '--', file);
    const old = '100644 blob ' + before + '\t' + file, current = '100644 blob ' + after + '\t' + file;
    need(entry(head) === old && entry(ancestor) === old && entry(commit + '^1') === old &&
      entry(commit) === current && entry(base) === current && entry(merged) === current,
    'The source or target changed the prerequisite path');
    return true;
  };
  const primary = {commit: pins.prerequisite, path: pins.path, old_blob: pins.old_blob, new_blob: pins.new_blob};
  check(primary);
  let confirmed = false;
  const verifyPrerequisite = ({commit, path, old_blob, new_blob}) => {
    const fix = {commit, path, old_blob, new_blob};
    if (!equal(fix, primary)) return check(fix);
    confirmed = true;
    return true;
  };
  return {verifyPrerequisite, confirmed: () => confirmed};
}

// A resolution of a new target conflict. Both parents are the source and the current target. The prerequisite
// entries must survive in the resolved tree.
function conflictRefresh(git, repo, pins, tester, tmp, bundle) {
  const {source_head: head, target_head: base, fix, fix_tree: tree} = pins;
  need(tester.kind === 'refresh_conflict' && tester.sourceHash === pins.source_sha256 && tester.key === pins.tester_key &&
    hash(bundle) === pins.bundle_sha256, 'Different conflict refresh source or bundle');
  fs.writeFileSync(path.join(tmp, 'fix.bundle'), bundle, {flag: 'wx', mode: 0o600});
  git('bundle', 'verify', 'fix.bundle');
  const ref = git('bundle', 'unbundle', 'fix.bundle');
  need(ref.startsWith(fix + ' refs/heads/') && !ref.includes('\n') && git('show', '-s', '--format=%P', fix) === head + ' ' + base &&
    git('rev-parse', fix + '^{tree}') === tree, 'Wrong conflict resolution or parents');
  const [, ...conflicts] = git('merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', head, base);
  const ancestor = git('merge-base', '--all', head, base);
  need(conflicts.length && oid(ancestor), 'Expected one merge base and a real conflict on the current target');
  return prerequisites(git, repo, pins, ancestor, tree);
}

function noKit(config, task) {
  const dir = path.join(config.sourceRoot, '.medulla', 'manual-fixes'), key = task.replace(':', '-');
  let names;
  try { names = fs.readdirSync(dir); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  need(fs.realpathSync(dir) === dir && !names.some(name => name === key + '.json' || name === key + '.bundle' ||
    name.startsWith(key + '.reserved-')), 'A target refresh cannot use a manual correction');
}

// Only the configured workflow selects the verifier. The review cannot supply code or a module path.
async function approval(config, node, parent, pins, tester, phase, workflow, saved, inspect = cleanRefresh) {
  noKit(config, node.address);
  const adapter = config.deferredOutcome.module;
  need(typeof adapter === 'string' && !path.isAbsolute(adapter) &&
    adapter.split('/').every(part => !['', '.', '..'].includes(part)), 'Invalid workflow adapter');
  // A worker has a copy without Git metadata. Resolve the original from its launch record.
  const source = workflow?.source ?? config.workflow;
  const cwd = path.dirname(fs.realpathSync(source));
  const git = (...args) => execFileSync('git', args, {cwd, timeout: 10000,
    env: {PATH: process.env.PATH, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1'}});
  const root = fs.realpathSync(git('rev-parse', '--show-toplevel').toString().trim());
  const relative = path.join(path.dirname(adapter), 'target-refresh.mjs');
  const file = path.join(root, relative), moduleHash = hash(plain(file));
  need(hash(git('cat-file', 'blob', 'HEAD:' + relative)) === moduleHash, 'Expected a committed target refresh verifier');
  if (saved) need(JSON.parse(saved).moduleHash === moduleHash, 'The target refresh module changed');
  if (workflow) need(workflow.file === path.join(workflow.root, path.relative(root, source)) &&
    (config.workflow === source || config.workflow === workflow.file) &&
    hash(plain(path.join(workflow.root, relative))) === moduleHash, 'Different target refresh in the workflow snapshot');
  const {verifyTargetRefresh} = await import(pathToFileURL(file).href + '?sha256=' + moduleHash);
  need(typeof verifyTargetRefresh === 'function', 'The workflow must verify the target refresh');
  const repo = taskRepositoryChoice(config, node.document.data, {required: true});
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'target-refresh-'));
  let result;
  try {
    const sourceGit = reviewGit(tmp, repo, pins.source_head, tester);
    const {verifyPrerequisite, confirmed} = inspect(sourceGit, repo, pins, tester, tmp);
    result = await verifyTargetRefresh({config: {...config, workflow: source}, node, parent,
      pins: structuredClone(pins), phase, verifyPrerequisite});
    need(confirmed(), 'The workflow did not check the pinned prerequisite');
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
  const proofHash = result?.proofHash;
  need(digest(proofHash) && equal(result, {approved: true, proofHash}) && hash(plain(file)) === moduleHash,
    'Missing or changed target refresh approval');
  return {proofHash, log: Buffer.from(JSON.stringify({moduleHash, proofHash}))};
}

function refreshEvidence(config, node, parent, pins, run, kind) {
  const policy = config.repairDelivery, data = node.document.data, attempt = data[policy.attemptField];
  const {delivery, tester} = data, tags = parent.document.data.tags;
  need(policy.maxAttempts === 2 && attempt.count === 2 && attempt.head === delivery.head &&
    /^ticket-tester-[\w-]+$/.test(attempt.branch) && tester?.state === 'failed' && tester.key === pins.tester_key &&
    delivery.source === 'tester' && delivery.state === 'repair' && delivery.exit_code === 1 &&
    typeof tester.lease?.token === 'string' && /^[\w-]+$/.test(tester.lease.token) &&
    run === delivery.run && run === 'tester-' + tester.lease.token && delivery.branch === 'ticket-' + run &&
    Array.isArray(tags) && tags.filter(tag => tag === policy.exhaustedTag).length === 1,
  'Expected the exhausted Tester delivery and its parent stop');
  const source = testerSource(config, delivery, path.dirname(delivery.log));
  const state = JSON.parse(plain(path.join(source.evidence, 'lander.json'))), reason = state.failed[node.address];
  const input = JSON.parse(plain(path.join(source.evidence, 'input.json')));
  const items = input.items.filter(item => item.address === node.address);
  need(source.sourceHash === pins.source_sha256 && oid(source.sourceTree) && typeof reason === 'string' && reason.trim() &&
    state.repository === pins.repository && state.target === pins.target && items.length === 1 &&
    input.items.length === 1 && state.pins.length === 1 &&
    equal(items[0].document.data.delivery, delivery) && state.pins.some(pin => pin.address === node.address &&
      pin.branch === delivery.branch && pin.head === delivery.head), 'Different original Tester delivery');
  return {evidence: {kind, ...source, key: tester.key}, reason, parentTags: tags.filter(tag => tag !== policy.exhaustedTag)};
}

export async function inspectRefresh(config, node, parent, pins, run) {
  const {evidence, reason, parentTags} = refreshEvidence(config, node, parent, pins, run, 'target_refresh');
  const {log, proofHash} = await approval(config, node, parent, pins, evidence, 'review');
  return {log, reviewed: {base: pins.target_head, merged: pins.expected_tree, tester: {...evidence, proofHash, parentTags, reason}}};
}

// Only a proved target refresh can become a conflict refresh. The old pins replay the old clean merge.
export async function inspectConflict(config, node, parent, pins, run, previous, bundle) {
  const prior = previous.priorPins, plan = previous.prior;
  refreshPins(prior);
  const {kind, previous_return: marker, base, fix, fix_tree: tree, bundle: name, bundle_sha256: bundleHash,
    extra_paths: paths, extra_sha256: edit, ...rest} = pins;
  need(paths === undefined && edit === undefined || Array.isArray(paths) && paths.length && paths.every(validPath) &&
    digest(edit), 'A conflict refresh needs both the extra paths and their edit digest');
  refreshPins({...rest, kind: 'target_refresh'});
  need(kind === 'refresh_conflict' && marker === previous.previous.digest && [base, fix, tree].every(oid) && digest(bundleHash) &&
    name === pins.task.replace(':', '-') + '.bundle' && base === pins.target_head && pins.expected_tree === tree &&
    plan.reviewed.tester?.kind === 'target_refresh' && plan.base === prior.target_head && plan.reviewed.merged === prior.expected_tree &&
    previous.guard === parent.current_revision && pins.ac_revision === parent.current_revision &&
    pins.target_head !== prior.target_head && ['task', 'repository', 'branch', 'source_head', 'target', 'tester_key',
      'source_sha256', 'prerequisite', 'path', 'old_blob', 'new_blob'].every(key => pins[key] === prior[key]),
  'Expected one conflict refresh of the previous target refresh with its parent stopped');
  const {evidence, reason, parentTags} = refreshEvidence(config, node, parent, pins, run, 'refresh_conflict');
  const replay = (git, repo, current, tester, tmp) => {
    cleanRefresh(git, repo, prior, {...tester, kind: 'target_refresh'});
    return conflictRefresh(git, repo, current, tester, tmp, bundle);
  };
  const {log, proofHash} = await approval(config, node, parent, pins, evidence, 'review', undefined, undefined, replay);
  return {log, tester: {...evidence, proofHash, parentTags, reason}};
}

function checkCheckout(config, run, prepared) {
  const birth = run.hostCheckout, cwd = birth.checkout, stat = fs.lstatSync(cwd);
  need(run.config.worktreeRoot === config.worktreeRoot && cwd === path.join(config.worktreeRoot, run.executionId) &&
    stat.dev === birth.dev && stat.ino === birth.ino, 'Different target refresh checkout');
  const git = laneGit(cwd, {allowAlternates: true, env: {PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1'}});
  checkRefreshMerge(git, run.repairDelivery, prepared);
}

export async function confirmRefresh(config, node, parent, group, imported, checkedRun, workflow, readNode) {
  const marker = node.document.data.delivery.group_return, folder = groupFolder(config, marker.receipt, false);
  const raw = plain(path.join(folder, 'receipt.json')), pins = JSON.parse(raw), {tester, merged} = group.reviewed;
  refreshPins(pins);
  const at = async (address, number) => {
    const row = await readNode('joppa_objects', {address, revision: number, fields: CONTRACT_FIELDS});
    need(row.address === address && row.document.present && row.document.revision === number, 'Missing refresh history');
    return row;
  };
  if (pins.previous_return) await verifyPreviousRefresh(config, await at(node.address, pins.task_revision), pins, at);
  const revision = await confirmRefreshHistory(config, node, folder, group, pins.task_revision + 1, at);
  need(hash(raw) === marker.receipt && pins.task === node.address && pins.ac_revision === group.reviewParent[1] &&
    pins.repository === taskRepositoryChoice(config, node.document.data, {required: true}).id &&
    pins.source_head === group.pins[0].head && pins.branch === group.pins[0].branch && pins.target === group.target &&
    pins.target_head === group.base && pins.expected_tree === merged && pins.tester_key === tester.key &&
    pins.source_sha256 === tester.sourceHash, 'The target refresh pins changed');
  if (imported !== undefined) {
    const {artifact} = checkedRun(config, node, group, imported, revision, pins);
    const prepared = JSON.parse(artifact('integration-repair-prepared.json'));
    need(imported.phase === 'imported' && imported.run.workflow?.root &&
      !fs.readdirSync(imported.artifacts).some(name => name.startsWith('manual-fix.')), 'Different prepared target merge');
    checkCheckout(config, imported.run, prepared);
  }
  const saved = plain(path.join(folder, 'gate.log'));
  const {proofHash, log} = await approval(config, node, parent, pins, tester, imported ? 'imported' : 'claim',
    imported ? imported.run.workflow : workflow, saved);
  need(tester.proofHash === proofHash && saved.equals(log),
    'The target refresh verifier or its approval changed');
}
