// Refresh one confirmed initial timeout after exactly six other deliveries landed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual as equal} from 'node:util';
import {api, contractDigest} from './joppa-common.mjs';
import {closeJoppaClients} from './joppa-api.mjs';
import {PARENT_DETAIL_FIELDS} from './parent-state.mjs';
import {nodeAssignee} from './joppa-nodes.mjs';
import {taskRepositoryChoice} from './task-contract.mjs';
import {taskQuery} from './task-filter.mjs';
import {repairEvidence, repairAttempts} from './repair-delivery.mjs';
import {groupFolder, hash, need, plain, verifyPins} from './group-repair.mjs';
import {applyReturn, prepareReturn, returnChanges, returnSettings} from './group-return.mjs';
import {checkRelease, dispatcher} from './initial-timeout.mjs';
import {inspectInitialCheckout} from './checkout-recovery.mjs';
import {liveRunDirectories} from './runtime.mjs';
import {inventory, read} from './initial-evidence.mjs';

const oid = value => /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
const digest = value => hash(JSON.stringify(value));

export async function confirmLast(config, node, group, query) {
  const {last, pins, target} = group, {parent, archived, previous} = last;
  const folder = groupFolder(config, previous.receipt, false);
  const bytes = plain(path.join(folder, 'plan.json')), prior = JSON.parse(bytes);
  need(hash(bytes) === previous.digest && !prior.last && !prior.admission && prior.task === node.address &&
    equal(prior.pins, pins) && prior.target === target && prior.base !== group.base &&
    hash(plain(path.join(folder, 'receipt.json'))) === previous.receipt &&
    hash(plain(path.join(folder, 'gate.log'))) === prior.proof.logHash &&
    hash(plain(path.join(folder, 'infra-' + last.revision + '.json'))) === last.release,
  'The original group history changed');
  const data = node.document.data, selected = pins.find(p => p.address === node.address);
  need(pins.length === 7 && archived.length === 6 && new Set(pins.map(p => p.address)).size === 7 &&
    selected?.head === data.delivery.head && selected.branch === data.delivery.branch &&
    parent[0] === node.document.parent && equal(data[config.repairDelivery.attemptField], last.attempt) &&
    config.repairDelivery.maxAttempts === last.limit,
  'The selected delivery, repair budget or attempt count changed');
  const result = await query('joppa_objects', {address: [...archived, parent].map(([id]) => id).join(','),
    all_versions: true, fields: ['revision', 'archived', 'parent_changed', 'stage', 'assignee', 'delivery', 'commit']});
  need(result.items.length === 7 && !result.next_cursor, 'Incomplete group read');
  for (const [address, revision] of [...archived, parent]) {
    const row = result.items.find(item => item.address === address);
    need(row?.revision === revision && !row.assignee && row.parent_changed === false, 'Group revision or owner changed');
    if (address === parent[0]) {
      need(!row.archived && row.stage === config.repairDelivery.parentStage, 'The parent changed');
      continue;
    }
    const pin = pins.find(p => p.address === address);
    need(pin && pin !== selected && row.archived === true && row.stage === 'done' && row.commit === pin.head &&
      row.delivery?.target === target && row.delivery.branch === pin.branch && row.delivery.head === pin.head,
    'An archived delivery changed');
  }
}

function correction(repo, prior, task, base, fix, bundle, expectedTree, first, roots) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'last-member-'));
  const env = {PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0'};
  const output = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args],
    {cwd: tmp, env, timeout: 60000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
  const git = (...args) => args.includes('-z') ? output(...args) : output(...args).trim();
  try {
    const objects = git('-C', repo.path, 'rev-parse', '--path-format=absolute', '--git-path', 'objects');
    need(!objects.includes(path.delimiter) && fs.realpathSync(objects) === objects &&
      git('-C', repo.path, 'rev-parse', '--is-shallow-repository') === 'false', 'Need a complete repository');
    git('init', '--bare', '--template=', '.');
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = objects;
    git('merge-base', '--is-ancestor', prior.base, base);
    for (const pin of prior.pins) {
      const merged = git('merge-base', pin.head, base) === pin.head;
      need(merged === (pin.address !== task), 'Exactly six other heads must be in the target');
    }
    const head = prior.delivery.head, file = path.join(tmp, 'fix.bundle'), bytes = plain(bundle);
    fs.writeFileSync(file, bytes, {flag: 'wx', mode: 0o600});
    git('bundle', 'verify', file);
    const ref = git('bundle', 'unbundle', file);
    const parents = commit => git('show', '-s', '--format=%P', commit);
    need(!ref.includes('\n') && ref.startsWith(fix + ' refs/heads/') && parents(fix) === (first ? first + ' ' + base : head),
      'Expected one correction directly on the remaining branch');
    const before = git('merge-tree', '--write-tree', base, head);
    const merged = git('merge-tree', '--write-tree', base, fix);
    need(merged === expectedTree && merged !== before && merged !== git('rev-parse', base + '^{tree}') &&
      hash(plain(bundle)) === hash(bytes), 'The correction or reviewed tree changed');
    if (first) {
      git('check-ref-format', ref.slice(fix.length + 1));
      need(oid(first) && parents(first) === head && git('rev-parse', fix + '^{tree}') === merged &&
        git('merge-tree', '--write-tree', fix, base) === merged, 'Wrong conflict parents or resolution tree');
      const files = (a, b) => git('diff', '--no-renames', '--name-only', '-z', a, b).split('\0').filter(Boolean);
      const changed = files(head, first);
      need(changed.length && equal(changed, files(before, merged)) && changed.every(name => !/[\s\\\uFFFD]/.test(name) &&
        roots.some(root => root === '.' || root === name || name.startsWith(root + '/'))), 'Unexpected resolution paths');
      for (const pair of [[base, first], [first, base]]) {
        let conflict;
        try { git('merge-tree', '--write-tree', '--name-only', '-z', ...pair); }
        catch (error) { if (error.status !== 1 || error.signal || error.stderr) throw error; conflict = error.stdout; }
        need(conflict, 'Expected a real merge conflict');
        const [tree, ...paths] = conflict.split('\0\0')[0].split('\0');
        need(oid(tree) && paths.length && paths.every(name => changed.includes(name)) &&
          equal(paths.sort(), files(tree, merged).sort()), 'Resolution changed a non-conflicting file');
      }
      git('diff', '--check', head, first);
      git('diff', '--check', before, merged);
    }
    git('diff', '--check', base, merged);
    return {...(first ? {first} : {}), fix, bundleHash: hash(bytes), tree: git('rev-parse', fix + '^{tree}'), before, merged};
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
}

function released(config, node, launch, repair, repo) {
  const dir = path.dirname(launch), raw = read(launch, 0o077), run = JSON.parse(raw);
  const packet = read(path.join(dir, 'initial-timeout.json'), 0o077);
  const {plan, task, id, request, launch: original} = JSON.parse(packet);
  const result = run.result, claim = run.claim.tasks[0], held = JSON.parse(original);
  need(path.basename(launch) === 'launch.json' && path.dirname(dir) === path.join(config.stateDir, 'runs') &&
    config.laneRuntime === 'host' && run.config.worktreeRoot === config.worktreeRoot &&
    run.workspace === config.workspace && run.config.joppa.url === config.joppa.url &&
    run.repository.path === repo.path && run.repository.targetBranch === repair.target &&
    run.task === node.address && run.recoveryBase === repair.group.base && equal(run.repairDelivery, repair) &&
    run.releaseConfirmed && result.released && result.repairPending && result.infrastructureFailure &&
    !result.held && !result.infrastructureHeld && result.reasonCode === 'OVER_TIME' &&
    equal(result.tasks, [{address: node.address, revision: node.current_revision, status: 'pending'}]),
  'Expected the original confirmed infrastructure release');
  need(id === digest(plan) && id === run.initialTimeout.digest && plan.group === repair.group.digest &&
    plan.task === node.address && plan.run === path.basename(dir) && plan.revision === claim.revision &&
    plan.revision + 1 === node.current_revision && contractDigest(node) === claim.digest &&
    plan.contract === claim.digest && plan.taskData === digest(task.document.data) &&
    request.request_id === 'initial-timeout-' + id && equal(request, run.repairFailureRequest) &&
    equal(request.operations[0].command, plan.command) && hash(original) === plan.proof.launch,
  'The initial timeout proof changed');
  checkRelease(task, node, plan.command);
  need(['worker', 'hostStartup', 'claim', 'hostCheckout', 'discardCheckout', 'launchPgid', 'repairDelivery']
    .every(key => equal(run[key], held[key])), 'The original worker or checkout changed');
  for (const [name, expected] of Object.entries(plan.proof.native))
    need(hash(read(path.join(dir, name))) === expected, 'Native evidence changed');
  for (const other of liveRunDirectories(config.stateDir)) {
    if (other === dir) continue;
    const candidate = path.join(other, 'launch.json');
    if (!fs.existsSync(candidate)) continue;
    const entry = JSON.parse(plain(candidate));
    if (entry.task === node.address || entry.tasks?.some(t => t.address === node.address))
      need(entry.result?.finishedAt && !entry.result.held && !fs.existsSync(path.join(other, 'worker.lock')), 'Competing launch');
  }
  const {checkout} = inspectInitialCheckout(held, dir);
  need(inventory(checkout) === plan.proof.inventory && read(launch, 0o077).equals(raw), 'Checkout or launch changed');
  return {launch: hash(raw), packet: hash(packet), request: request.request_id};
}

async function inspect(file, launch, task, revision, previousDigest, base, fix, bundle, tree, review) {
  const settings = returnSettings(file), {config, policy, worker, lander} = settings;
  const query = (tool, args = {}) => api(config, worker, tool, {...args, workspace: config.workspace});
  for (const tool of ['joppa_tree', 'joppa_help']) await query(tool);
  const node = await query('joppa_objects', {address: task, fields: PARENT_DETAIL_FIELDS});
  const data = node.document.data, previous = data.delivery?.group_return, excluded = taskQuery(config).data_none?.ac_contract_hash;
  need(node.address === task && node.kind === 'task' && node.current_revision === revision &&
    node.document.present && node.historical === false && !nodeAssignee(node) && previous?.digest === previousDigest &&
    data.delivery.state === 'pending' && typeof data.ac_contract_hash === 'string' && data.ac_contract_hash &&
    Array.isArray(excluded) && excluded.includes(data.ac_contract_hash), 'Exclude the exact unassigned Task first');
  const repo = taskRepositoryChoice(config, data, {required: true});
  const folder = groupFolder(config, previous.receipt, false);
  const bytes = plain(path.join(folder, 'plan.json')), prior = JSON.parse(bytes);
  need(hash(bytes) === previous.digest, 'The previous plan changed');
  const {pins, target} = prior;
  if (review) {
    const {rejectionProof} = await import('./review-return.mjs');
    const {repair, saved, rejection, packet, roots} = rejectionProof(settings, launch, node, prior, repo, review.report);
    const old = prior.last.correction;
    need([base, fix, tree, review.tree].every(oid) && base === prior.base && fix !== old.fix &&
      tree !== old.merged && review.tree !== old.tree && review.bundle !== old.bundleHash &&
      lander.repositories.some(r => r.id === repo.id && r.path === repo.path && r.targetBranch === target),
    'Require a new correction and reviewed trees on the same target');
    await confirmLast(config, saved, repair.group, query);
    const revised = correction(repo, prior, task, base, fix, bundle, tree, review.first, roots);
    need(revised.bundleHash === review.bundle && revised.tree === review.tree, 'Replacement bundle or fix tree changed');
    const last = {...prior.last, rejection, correction: revised, dispatcher: dispatcher(config, lander.repair_budget)};
    delete last.attempt;
    const receipt = JSON.stringify({last, task, target, base, pins, packet}), log = plain(path.join(folder, 'gate.log'));
    const projected = structuredClone(node);
    delete projected.document.data[policy.attemptField];
    projected.document.data.tags = prior.changes.tags;
    const info = await prepareReturn(settings, {members: [projected], task, run: prior.run, repo, receipt, log,
      proof: {receiptHash: hash(receipt), logHash: hash(log)}, pins, base, target, last});
    need(info.parent.current_revision === last.parent[1] && contractDigest(info.parent) === rejection.parent &&
      hash(plain(path.resolve(file))) === settings.landerHash && hash(plain(lander.repair_budget)) === settings.configHash &&
      equal(last.dispatcher, dispatcher(config, lander.repair_budget)) && hash(plain(bundle)) === revised.bundleHash &&
      equal(rejection, rejectionProof(settings, launch, node, prior, repo, review.report).rejection),
    'The parent, policy or rejection changed');
    return info;
  }
  const repair = repairEvidence(config, node);
  need(!prior.last && !prior.admission && prior.revision + 3 === revision && pins.length === 7 &&
    prior.guards.length === 8 && new Set(prior.guards.map(([id]) => id)).size === 8 &&
    new Set(pins.map(p => p.head)).size === 7 && [base, fix, tree, prior.base, ...pins.map(p => p.head)].every(oid) &&
    prior.guards.some(([id, r]) => id === task && r === prior.revision) && target === repo.targetBranch &&
    lander.repositories.some(r => r.id === repo.id && r.path === repo.path && r.targetBranch === target) &&
    Object.entries(prior.changes).every(([key, value]) => equal(data[key], value)) &&
    data.infra_failures === 1 && repairAttempts(config, node) === 1, 'Expected exactly one repair and one infrastructure release');
  const parent = prior.guards.find(([id]) => id === node.document.parent);
  const archived = prior.guards.filter(([id]) => id !== task && id !== node.document.parent).map(([id, r]) => [id, r + 3]);
  const infra = plain(path.join(folder, 'infra-' + revision + '.json'));
  const timeout = released(config, node, launch, repair, repo);
  need(parent && JSON.parse(infra).request === timeout.request, 'Parent or infrastructure receipt changed');
  const last = {previous, revision, parent, archived, timeout,
    dispatcher: dispatcher(config, lander.repair_budget), release: hash(infra), infra: data.infra_failures,
    attempt: data[policy.attemptField], limit: policy.maxAttempts};
  await confirmLast(config, node, {last, pins, target, base}, query);
  await verifyPins(config, repo, {pins, target, base});
  last.correction = correction(repo, prior, task, base, fix, bundle, tree);
  const receipt = JSON.stringify({last, task, target, base, pins}), log = plain(path.join(folder, 'gate.log'));
  const proof = {receiptHash: hash(receipt), logHash: hash(log)};
  const info = await prepareReturn(settings, {members: [node], task, run: prior.run, repo, proof,
    receipt, log, pins, base, target, last});
  need(hash(plain(path.resolve(file))) === settings.landerHash && hash(plain(lander.repair_budget)) === settings.configHash &&
    equal(last.dispatcher, dispatcher(config, lander.repair_budget)) && info.parent.current_revision === parent[1] &&
    equal(timeout, released(config, node, launch, repair, repo)),
    'The parent or stopped launch changed');
  return info;
}

export async function returnLast(args, expected) {
  const info = await inspect(...args);
  info.recheck = async () => need((await inspect(...args)).digest === info.digest, 'The last member proof changed');
  if (!expected) {
    await info.recheck();
    const next = structuredClone(info.node);
    Object.assign(next.document.data, returnChanges(info.plan, info.digest));
    // The tracker orders delivery keys on read. Predict the contract in that order.
    const delivery = next.document.data.delivery;
    delivery.group_return = {digest: info.digest, receipt: info.plan.proof.receiptHash};
    next.document.data.delivery = Object.fromEntries(Object.keys(delivery).sort().map(key => [key, delivery[key]]));
    return {...await applyReturn(info), nextRevision: next.current_revision + 1, nextContract: contractDigest(next)};
  }
  return applyReturn(info, expected);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [file, launch, task, revision, previous, base, fix, bundle, tree, ...tail] = process.argv.slice(2);
    let review;
    if (tail[0] === '--after-reject') {
      const [, report, bundle, tree] = tail.splice(0, 4);
      need([report, bundle].every(v => /^[a-f0-9]{64}$/.test(v)) && oid(tree), 'Supply REPORT_SHA256 BUNDLE_SHA256 FIX_TREE');
      review = {report, bundle, tree};
      if (tail[0] === '--conflict-parent') {
        [, review.first] = tail.splice(0, 2);
        need(oid(review.first), 'Supply the reviewed first parent');
      }
    }
    const [mode, expected, ...extra] = tail;
    need(tree && !extra.length && /^[a-f0-9]{64}$/.test(previous) &&
      (mode === '--dry-run' && expected === undefined || mode === '--apply' && /^[a-f0-9]{64}$/.test(expected ?? '')),
    'Use repair:last LANDER LAUNCH TASK REVISION PRIOR_DIGEST BASE FIX BUNDLE TREE [--after-reject REPORT_SHA256 BUNDLE_SHA256 FIX_TREE [--conflict-parent FIRST]] (--dry-run | --apply DIGEST)');
    const args = [file, path.resolve(launch), task, Number(revision), previous, base, fix, path.resolve(bundle), tree, review];
    console.log(JSON.stringify(await returnLast(args, expected), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 2; }
  finally { closeJoppaClients(); }
}
