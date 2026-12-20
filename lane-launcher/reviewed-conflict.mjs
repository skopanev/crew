// Admit one verified conflict resolution to normal review while its parent is still stopped.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual as equal} from 'node:util';
import {bodyDecision} from './body-review.mjs';
import {bytes} from './host-pressure.mjs';
import {loopTree} from './review-loop.mjs';
import {refreshPins, cleanRefresh, inspectRefresh} from './target-refresh.mjs';
import {inspectTester} from './tester-review.mjs';
import {groupFolder, hash, need, plain, verifyPins} from './group-repair.mjs';
import {applyReturn, returnChanges, returnSettings} from './group-return.mjs';
import {api, contractDigest} from './joppa-common.mjs';
import {closeJoppaClients} from './joppa-api.mjs';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';
import {PARENT_DETAIL_FIELDS, requireCurrentParent} from './parent-state.mjs';
import {nodeAssignee, nodeStage} from './joppa-nodes.mjs';
import {repairAttempts, repairCandidate, repairContract, repairParentReady, terminalTester} from './repair-delivery.mjs';
import {manifest} from './review-return.mjs';
import {taskRepositoryChoice, withinTaskPaths} from './task-contract.mjs';

export function verifyResolution(repo, pins, bundle, rejected) {
  const {source_head: head, target_head: target, base, fix, fix_tree: tree, expected_tree: merged} = pins;
  const refresh = pins.kind === 'target_refresh';
  if (refresh) refreshPins(pins);
  else need([head, target, base, fix, tree, merged].every(id => typeof id === 'string' && /^[a-f0-9]{40}$/.test(id)) &&
    hash(bundle) === pins.bundle_sha256, 'Invalid review pins or bundle');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'review-conflict-'));
  const env = {PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0'};
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args],
      {cwd: tmp, env, timeout: 60000, encoding: 'utf8'});
    if (args[0] === 'merge-tree' && args.includes('-z')) {
      const [tree, ...paths] = result.stdout?.split('\0').filter(Boolean) ?? [];
      need(!result.error && !result.signal && !result.stderr && /^[a-f0-9]{40}$/.test(tree) &&
        (result.status === 1 && paths.length || rejected && result.status === 0 && !paths.length),
      'Expected a source merge tree and its exact conflict paths');
      return [tree, ...paths];
    }
    need(!result.error && result.status === 0, 'Unexpected Git result for ' + args[0]);
    return args.includes('-z') ? result.stdout.split('\0').filter(Boolean) : result.stdout.trim();
  };
  try {
    const objects = git('-C', repo.path, 'rev-parse', '--path-format=absolute', '--git-path', 'objects');
    need(!objects.includes(path.delimiter) && fs.realpathSync(objects) === objects &&
      git('-C', repo.path, 'rev-parse', '--is-shallow-repository') === 'false', 'Need a complete repository');
    git('init', '--bare', '--template=', '.');
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = objects;
    if (rejected) {
      const source = plain(path.join(rejected.tester.evidence, 'source.bundle'));
      need(hash(source) === rejected.tester.sourceHash, 'The private source changed');
      fs.writeFileSync(path.join(tmp, 'source.bundle'), source, {flag: 'wx', mode: 0o600});
      git('bundle', 'verify', 'source.bundle');
      need(git('bundle', 'unbundle', 'source.bundle') === head + ' HEAD' &&
        git('rev-parse', head + '^{tree}') === rejected.tester.sourceTree, 'Different private source');
    }
    if (refresh) return cleanRefresh(git, repo, pins, rejected.tester);
    fs.writeFileSync(path.join(tmp, 'fix.bundle'), bundle, {flag: 'wx', mode: 0o600});
    git('bundle', 'verify', 'fix.bundle');
    const ref = git('bundle', 'unbundle', 'fix.bundle');
    need(ref.startsWith(fix + ' refs/heads/') && !ref.includes('\n') &&
      (rejected || git('show', '-s', '--format=%P', fix) === head + ' ' + base) && git('rev-parse', fix + '^{tree}') === tree,
    'Wrong conflict resolution or parents');
    git('check-ref-format', ref.slice(fix.length + 1));
    git('merge-base', '--is-ancestor', base, target);
    const files = (a, b) => git('diff', '--name-only', '--no-renames', '-z', a, b);
    const correction = {base, fix, tree, merged, bundleHash: pins.bundle_sha256};
    if (rejected) {
      for (const ref of [head, target]) git('merge-base', '--is-ancestor', ref, fix);
      const allowed = name => !/[\s\\\uFFFD]/.test(name) &&
        withinTaskPaths(name, rejected.roots) && withinTaskPaths(name, repo.paths);
      const loop = rejected.tester.kind === 'review_loop';
      let reviewed, reviewConflicts = [];
      if (loop) {
        [reviewed, ...reviewConflicts] = loopTree(git, tmp, rejected, target, old => files(old, fix).some(allowed));
      } else {
        // Rebuild the rejected import before checking the new correction against the current target.
        const {record, bytes} = rejected.previousKit, previous = record.fix;
        need([previous, record.target].every(id => /^[a-f0-9]{40}$/.test(id)) &&
          hash(bytes) === rejected.tester.bundleHash, 'Different rejected kit');
        fs.writeFileSync(path.join(tmp, 'previous.bundle'), bytes, {flag: 'wx', mode: 0o600});
        git('bundle', 'verify', 'previous.bundle');
        const old = git('bundle', 'unbundle', 'previous.bundle');
        const merge = (a, b) => git('merge-tree', '--write-tree', '--no-messages', a, b);
        need(old.startsWith(previous + ' ') && !old.includes('\n') &&
          git('rev-parse', previous + '^{tree}') === record.fix_tree &&
          merge(previous, record.target) === record.expected_tree, 'The rejected import changed');
        git('merge-base', '--is-ancestor', head, previous);
        git('merge-base', '--is-ancestor', record.target, target);
        reviewed = merge(previous, target);
      }
      // Target updates alone must not qualify as a correction. Outside both scopes only the clean merge may survive.
      const [source, ...conflicts] = git('merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', head, target);
      const sourceDelta = files(source, fix);
      const reviewDelta = files(reviewed, fix);
      // A rejected loop can contain unrelated edits. Only the original source merge defines the tree outside scope.
      need(files(target, fix).length && sourceDelta.length && sourceDelta.every(allowed) &&
        reviewDelta.some(allowed) && (loop || reviewDelta.every(allowed)), 'The correction is empty or outside the Task');
      need(conflicts.every(name => allowed(name) && sourceDelta.includes(name)), 'Unresolved or out-of-scope source conflict');
      if (loop) reviewConflicts = reviewConflicts.filter(allowed);
      need(reviewConflicts.every(name => reviewDelta.includes(name)), 'Invalid rejected tree conflict');
      const resolved = new Set([...conflicts, ...reviewConflicts]);
      if (resolved.size) git('--literal-pathspecs', 'diff', '--check', target, fix, '--', ...resolved);
      return {...correction, tester: rejected.tester};
    }
    const [, ...conflicts] = git('merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', head, base);
    const changed = files(head, fix);
    need(git('merge-tree', '--write-tree', '--no-messages', fix, target) === merged &&
      changed.length && equal(changed, files(target, merged)) && changed.every(name => conflicts.includes(name) &&
        !/[\s\\\uFFFD]/.test(name) && repo.paths.some(root => name === root || name.startsWith(root + '/'))),
    'The merged tree or conflict scope changed');
    return correction;
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
}

export async function inspectReviewed(file, run, ac, review) {
  const {config, worker, policy, configHash, landerHash, failed} = returnSettings(file);
  const receipt = bytes(path.resolve(review)), pins = JSON.parse(receipt);
  const refresh = pins.kind === 'target_refresh';
  if (refresh) refreshPins(pins);
  const {task, task_revision: revision, ac_revision: parentRevision, source_head: head, branch, target, target_head: base} = pins;
  need(/^[\w-]+$/.test(run) && /^task:[\w-]+$/.test(task) && /^ac:[\w-]+$/.test(ac) &&
    pins.status === 'review_only' && (refresh || pins.bundle === task.replace(':', '-') + '.bundle') &&
    [revision, parentRevision].every(n => Number.isSafeInteger(n) && n > 1), 'Expected a pinned review and two revisions');
  const decision = bodyDecision(review, pins);
  const read = (address, at) => api(config, worker, 'joppa_objects', {workspace: config.workspace, address,
    ...(at ? {revision: at, fields: [...CONTRACT_FIELDS, 'current_revision']} : {fields: PARENT_DETAIL_FIELDS})});
  const node = await read(task), parent = await read(ac);
  for (const [current, id, rev] of [[node, task, revision], [parent, ac, parentRevision]]) {
    requireCurrentParent(current);
    need(current.address === id && current.historical === false && current.current_revision === rev &&
      current.document.present && !nodeAssignee(current), 'The current revision or owner changed');
  }
  const data = node.document.data, {delivery} = data, attempt = data[policy.attemptField];
  const repo = taskRepositoryChoice(config, data, {required: true});
  need(node.document.parent === ac && parent.kind === 'ac' && repairParentReady(config, parent) &&
    equal(data.tags, [policy.redTag]) &&
    repairCandidate(config, node) && nodeStage(node) === failed.stage && repairAttempts(config, node) === policy.maxAttempts &&
    (refresh ? attempt.head === head : attempt.branch === branch) && /^[a-f0-9]{40}$/.test(attempt.head) && terminalTester(data.tester) &&
    repo.id === pins.repository && repo.targetBranch === target && delivery.target === target &&
    !Object.hasOwn(delivery, 'group_return') && !Object.hasOwn(delivery, 'admission_return') &&
    delivery.head === head && delivery.branch === branch && data.commit === head &&
    config.laneRuntime === 'host' && config.deferredOutcome?.module && config.deferredOutcome.artifact === 'tester-offer.json',
  'Expected the original exhausted delivery and the exact transfer of its stop to the parent');
  let log, rejected;
  if (refresh) {
    rejected = await inspectRefresh(config, node, parent, pins, run);
    log = rejected.log;
  } else if (['rejection_sha256', 'review_loop_sha256', 'gate_sha256'].some(key => Object.hasOwn(pins, key))) {
    const query = (method, args) => api(config, worker, method, {workspace: config.workspace, ...args});
    rejected = await inspectTester(config, node, parent, repo, pins, run, query, decision);
    log = rejected.log;
  } else {
    log = bytes(path.join(policy.historyFolder || policy.runsFolder + '-history', run + '.json'));
    const history = JSON.parse(log);
    need(history.schema === 1 && history.source === 'lander' && history.run_id === run &&
      history.workspace === config.workspace && history.server === config.joppa.url && history.repository === pins.repository &&
      history.target === target && history.publication_confirmed === true && history.tasks.includes(task) &&
      history.item_revisions[task] === revision - 1 && history.failed_tasks[task] === 'MERGE_CONFLICT' &&
      !history.landed_tasks.includes(task) && history.merge_order.some(entry => entry.head === pins.base),
    'No matching archived conflict');
    const original = await read(task, revision - 1), prior = await read(ac, parentRevision - 1);
    for (const [current, old, id, rev] of [[node, original, task, revision], [parent, prior, ac, parentRevision]]) {
      need(old.address === id && old.document.revision === rev - 1 && old.document.present &&
        !nodeAssignee(old) && contractDigest(current) === contractDigest(old),
      'The archived or current revision changed');
    }
    need(equal(prior.document.data.tags ?? [], []) && equal(parent.document.data, {...prior.document.data, tags: [policy.exhaustedTag]}) &&
      equal(original.document.data, {...data, tags: [policy.redTag, policy.exhaustedTag]}) &&
      data.tester?.state === 'passed' && delivery.state === 'pending', 'Expected the original conflict stop transfer');
  }
  const reviewed = verifyResolution(repo, pins, refresh ? undefined : bytes(path.resolve(path.dirname(review), pins.bundle)), rejected);
  const proof = {receiptHash: hash(receipt), logHash: hash(log)};
  if (decision) proof.bodyReview = decision;
  const plan = {schema: 1, workspace: config.workspace, server: config.joppa.url, run, task, revision,
    delivery, repairContract: repairContract(node, policy), target, base, pins: [{address: task, head, branch}], proof,
    guards: [[task, revision], [ac, parentRevision]], changes: {}, configHash, landerHash, reviewed, attempt,
    parentDigest: contractDigest(parent), stage: data.stage};
  const raw = JSON.stringify(plan), digest = hash(raw), folder = groupFolder(config, proof.receiptHash, false);
  await verifyPins(config, repo, plan);
  const recheck = async () => need((await inspectReviewed(file, run, ac, review)).digest === digest, 'The review changed');
  return {config, worker, repo, plan, digest, folder, receipt, log, bytes: raw, node, members: [node], parent, recheck};
}

export async function reviewConflict(file, run, ac, review, expected) {
  const info = await inspectReviewed(file, run, ac, review);
  if (info.plan.reviewed.tester?.kind === 'target_refresh') return applyReturn(info, expected);
  const {node, config, plan, digest} = info, next = structuredClone(node);
  const {delivery} = returnChanges(plan, digest);
  next.document.data.delivery = Object.fromEntries(Object.entries(delivery).sort(([a], [b]) => a.localeCompare(b)));
  const kit = manifest(config, next, plan.revision + 2, plan.reviewed.base, plan.reviewed);
  return {...await applyReturn(info, expected), manifest: kit};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [file, run, ac, review, mode, digest, ...rest] = process.argv.slice(2);
  try {
    need(!rest.length && (mode === '--dry-run' && !digest || mode === '--apply' && /^[0-9a-f]{64}$/.test(digest)),
      'Use LANDER.json RUN AC REVIEW.json --dry-run or --apply DIGEST');
    console.log(JSON.stringify(await reviewConflict(file, run, ac, review, digest), null, 2));
  } finally { closeJoppaClients(); }
}
