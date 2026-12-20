// Admit one verified conflict resolution to normal review while its parent is still stopped.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual as equal} from 'node:util';
import {priorityEdit} from './acceptance-identity.mjs';
import {bodyDecision} from './body-review.mjs';
import {bytes} from './host-pressure.mjs';
import {loopTree} from './review-loop.mjs';
import {reviewGit, unpackResolution} from './review-source.mjs';
import {wholeTaskPreview, previewInput} from './whole-task-preview.mjs';
import {refreshPins, inspectConflict, inspectRefresh} from './target-refresh.mjs';
import {replacedReturn, sameTester} from './return-replacement.mjs';
import {inspectTester} from './tester-review.mjs';
import {groupFolder, hash, need, verifyPins} from './group-repair.mjs';
import {applyReturn, returnChanges, returnSettings} from './group-return.mjs';
import {api, contractDigest} from './joppa-common.mjs';
import {closeJoppaClients} from './joppa-api.mjs';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';
import {PARENT_DETAIL_FIELDS, requireCurrentParent} from './parent-state.mjs';
import {nodeAssignee, nodeStage} from './joppa-nodes.mjs';
import {repairAttempts, repairCandidate, repairContract, repairParentReady, terminalTester} from './repair-delivery.mjs';
import {manifest} from './review-return.mjs';
import {taskRepositoryChoice, withinTaskPaths} from './task-contract.mjs';

// Pin exactly the edits outside the conflict set. Read each side of the merge once.
function checkExtraEdits(git, files, pins, source, conflicts, delta) {
  const paths = delta.filter(name => !conflicts.includes(name)).sort();
  if (!paths.length && !Object.hasOwn(pins, 'extra_paths')) return;
  need(paths.length && equal(paths, pins.extra_paths), 'Unexpected or missing edits outside the conflict');
  const {source_head: head, target_head: target, fix} = pins;
  const ancestor = git('merge-base', '--all', head, target);
  need(/^[a-f0-9]{40}$/.test(ancestor), 'Expected one merge base');
  for (const side of [head, target]) {
    const changed = new Set(files(ancestor, side));
    need(paths.every(name => changed.has(name)), 'An extra path must change on both sides');
  }
  const patch = git('--literal-pathspecs', 'diff', '--binary', '--no-renames', '--full-index', source, fix, '--', ...paths);
  need(hash(patch) === pins.extra_sha256, 'Different edits outside the conflict');
}

export function verifyResolution(repo, pins, bundle, rejected) {
  const {source_head: head, target_head: target, base, fix, fix_tree: tree, expected_tree: merged} = pins;
  need(pins.kind !== 'target_refresh' && pins.kind !== 'historical_refusal' && (!rejected || rejected.tester) &&
    [head, target, base, fix, tree, merged].every(id => typeof id === 'string' && /^[a-f0-9]{40}$/.test(id)) &&
    hash(bundle) === pins.bundle_sha256, 'Invalid review pins or bundle');
  const keys = Object.keys(pins).filter(key => key.startsWith('extra_')).sort();
  need(!keys.length || (pins.kind === 'refresh_conflict' && rejected?.tester?.kind === pins.kind &&
    equal(keys, ['extra_paths', 'extra_sha256'])), 'Only a conflict refresh names extra paths');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'review-conflict-'));
  try {
    const git = reviewGit(tmp, repo, head, rejected?.tester);
    unpackResolution(git, tmp, bundle, fix, tree);
    need(rejected && rejected.tester.kind !== 'refresh_conflict' || git('show', '-s', '--format=%P', fix) === head + ' ' + base,
      'Wrong conflict resolution or parents');
    git('merge-base', '--is-ancestor', base, target);
    const files = (a, b) => git('diff', '--name-only', '--no-renames', '-z', a, b);
    const correction = {base, fix, tree, merged, bundleHash: pins.bundle_sha256};
    if (rejected) {
      for (const ref of [head, target]) git('merge-base', '--is-ancestor', ref, fix);
      const [source, ...conflicts] = git('merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', head, target);
      const only = rejected.tester.kind === 'refresh_conflict';
      const allowed = name => !/[\s\\\uFFFD]/.test(name) &&
        withinTaskPaths(name, rejected.roots) && withinTaskPaths(name, repo.paths);
      const loop = rejected.tester.kind === 'review_loop';
      let reviewed, reviewConflicts = [];
      if (only) need(conflicts.length, 'Expected a real conflict on the current target');
      else if (loop) {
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
      const sourceDelta = files(source, fix);
      if (only) checkExtraEdits(git, files, pins, source, conflicts, sourceDelta);
      const reviewDelta = only ? [] : files(reviewed, fix);
      // A rejected loop can contain unrelated edits. Only the original source merge defines the tree outside scope.
      need(files(target, fix).length && sourceDelta.length && sourceDelta.every(allowed) &&
        (only || reviewDelta.some(allowed) && (loop || reviewDelta.every(allowed))), 'The correction is empty or outside the Task');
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

// A first conflict transfer can precede one priority edit. Never search for an older matching stop.
export async function firstConflictStop(parent, tag, at) {
  const {address, current_revision: revision} = parent;
  const held = await at(address, revision - 1);
  const tags = [tag];
  const edited = equal(held.document.data.tags, tags);
  const stopped = edited ? held : parent;
  const before = edited ? await at(address, revision - 2) : held;
  need(!nodeAssignee(before) && !nodeAssignee(stopped) && !nodeAssignee(parent) &&
    equal(before.document.data.tags ?? [], []) && equal(stopped.document.data, {...before.document.data, tags}) &&
    equal(before.relations, stopped.relations) && contractDigest(before) === contractDigest(stopped),
  'Expected the original conflict stop transfer');
  if (!edited) return;
  return {stopRevision: revision - 1, ...priorityEdit(held, parent)};
}

export async function inspectReviewed(file, run, ac, review, allowPreview = false, testReview, replay) {
  const receipt = replay?.receipt ?? bytes(path.resolve(review)), pins = JSON.parse(receipt);
  const preview = previewInput(pins, allowPreview, testReview);
  need(!replay || preview, 'Only a whole Task preview can replay a snapshot');
  const {config, worker, policy, configHash, landerHash, failed} = returnSettings(file);
  const refresh = pins.kind === 'target_refresh', conflict = pins.kind === 'refresh_conflict';
  const replace = Object.hasOwn(pins, 'previous_return');
  if (refresh) refreshPins(pins);
  const {task, task_revision: revision, ac_revision: parentRevision, source_head: head, branch, target, target_head: base} = pins;
  need(/^[\w-]+$/.test(run) && /^task:[\w-]+$/.test(task) && /^ac:[\w-]+$/.test(ac) &&
    pins.status === 'review_only' && (refresh || preview || pins.bundle === task.replace(':', '-') + '.bundle') && (!conflict || replace) &&
    [revision, parentRevision].every(n => Number.isSafeInteger(n) && n > 1), 'Expected a pinned review and two revisions');
  const decision = bodyDecision(review, pins);
  const read = (address, at) => api(config, worker, 'joppa_objects', {workspace: config.workspace, address,
    ...(at ? {revision: at, fields: [...CONTRACT_FIELDS, 'contract_hash', 'current_revision']} : {fields: PARENT_DETAIL_FIELDS})});
  const current = address => replay?.snapshots.get(address) ?? read(address);
  const node = await current(task), parent = await current(ac);
  for (const [current, id, rev] of [[node, task, revision], [parent, ac, parentRevision]]) {
    requireCurrentParent(current);
    need(current.address === id && current.historical === false && (replace && current === parent || current.current_revision === rev) &&
      current.document.present && !nodeAssignee(current), 'The current revision or owner changed');
  }
  const at = async (address, number) => {
    const row = await read(address, number);
    need(row.address === address && row.document.present && row.document.revision === number, 'Missing return history');
    return {...row, current_revision: number, historical: false};
  };
  // A replacement repeats the original checks on the reviewed Task and its stopped parent.
  // A refresh route also needs the live parent stopped at the new guard.
  const old = replace ? await replacedReturn(config, at, node, parent, pins) : null;
  const subject = old ? old.node : node, stopped = old && !refresh && !conflict ? old.parent : parent;
  const data = subject.document.data, {delivery} = data, attempt = data[policy.attemptField];
  const repo = taskRepositoryChoice(config, data, {required: true});
  need(node.document.parent === ac && parent.kind === 'ac' && repairParentReady(config, stopped) &&
    equal(data.tags, [policy.redTag]) && (!old || (refresh || conflict) === (old.prior.reviewed.tester?.kind === 'target_refresh')) &&
    repairCandidate(config, subject) && nodeStage(subject) === failed.stage && repairAttempts(config, subject) === policy.maxAttempts &&
    (refresh || conflict ? attempt.head === head : attempt.branch === branch) && /^[a-f0-9]{40}$/.test(attempt.head) && terminalTester(data.tester) &&
    repo.id === pins.repository && repo.targetBranch === target && delivery.target === target &&
    !Object.hasOwn(delivery, 'group_return') && !Object.hasOwn(delivery, 'admission_return') &&
    delivery.head === head && delivery.branch === branch && data.commit === head &&
    config.laneRuntime === 'host' && config.deferredOutcome?.module && config.deferredOutcome.artifact === 'tester-offer.json',
  'Expected the original exhausted delivery and the exact transfer of its stop to the parent');
  let log, rejected, reviewed, firstPriorityEdit;
  if (refresh) {
    ({reviewed, log} = await inspectRefresh(config, subject, stopped, pins, run));
  } else if (conflict) {
    const tested = await inspectConflict(config, subject, parent, pins, run, old,
      bytes(path.resolve(path.dirname(review), pins.bundle)));
    rejected = {tester: tested.tester, roots: repo.paths ?? ['.']};
    log = tested.log;
  } else if (['rejection_sha256', 'review_loop_sha256', 'gate_sha256'].some(key => Object.hasOwn(pins, key))) {
    const query = (method, args) => api(config, worker, method, {workspace: config.workspace, ...args});
    rejected = await inspectTester(config, subject, stopped, repo, pins, run, query, decision, old?.prior.reviewed.tester?.name);
    log = rejected.log;
  } else {
    need(!replace, 'Only a Tester return can be replaced');
    log = bytes(path.join(policy.historyFolder || policy.runsFolder + '-history', run + '.json'));
    const history = JSON.parse(log);
    need(history.schema === 1 && history.source === 'lander' && history.run_id === run &&
      history.workspace === config.workspace && history.server === config.joppa.url && history.repository === pins.repository &&
      history.target === target && history.publication_confirmed === true && history.tasks.includes(task) &&
      history.item_revisions[task] === revision - 1 && history.failed_tasks[task] === 'MERGE_CONFLICT' &&
      !history.landed_tasks.includes(task) && history.merge_order.some(entry => entry.head === pins.base),
    'No matching archived conflict');
    const original = await at(task, revision - 1);
    firstPriorityEdit = await firstConflictStop(parent, policy.exhaustedTag, at);
    need(!nodeAssignee(original) && contractDigest(original) === contractDigest(node) &&
      equal(original.document.data, {...data, tags: [policy.redTag, policy.exhaustedTag]}) &&
      data.tester?.state === 'passed' && delivery.state === 'pending', 'Expected the original conflict stop transfer');
  }
  if (preview) return {node, parent, repo, receipt, preview: await wholeTaskPreview({
    config, configHash, landerHash, node, parent, repo, pins, read: current, run,
    review, receipt, log, firstPriorityEdit, attempt, worker, testReview, replay})};
  if (!refresh) reviewed = verifyResolution(repo, pins, bytes(path.resolve(path.dirname(review), pins.bundle)), rejected);
  need(!old || sameTester(old.prior.reviewed.tester, reviewed.tester) && Boolean(decision) === Boolean(old.prior.proof.bodyReview),
    'A replacement keeps the route, the source evidence and a fresh body review');
  const proof = {receiptHash: hash(receipt), logHash: hash(log)};
  if (firstPriorityEdit) proof.firstPriorityEdit = firstPriorityEdit;
  if (old?.priorityEdit) proof.priorityEdit = old.priorityEdit;
  if (decision) proof.bodyReview = decision;
  const plan = {schema: 1, workspace: config.workspace, server: config.joppa.url, run, task, revision,
    delivery, repairContract: repairContract(node, policy), target, base, pins: [{address: task, head, branch}], proof,
    guards: [[task, revision], [ac, parentRevision]], changes: {}, configHash, landerHash, reviewed, attempt,
    parentDigest: contractDigest(parent), stage: data.stage, ...(old ? {previous: old.previous} : {})};
  const raw = JSON.stringify(plan), digest = hash(raw), folder = groupFolder(config, proof.receiptHash, false);
  await verifyPins(config, repo, plan);
  const recheck = async () => need((await inspectReviewed(file, run, ac, review)).digest === digest, 'The review changed');
  return {config, worker, repo, plan, digest, folder, receipt, log, bytes: raw, node, members: [node], parent, recheck};
}

export async function reviewConflict(file, run, ac, review, expected, testReview) {
  const kind = JSON.parse(bytes(path.resolve(review))).kind;
  need(testReview === undefined || kind === 'whole_task_preview' && expected === undefined, 'Unexpected test review');
  if (kind === 'whole_task_decision') {
    const {wholeTaskDecision} = await import('./whole-task-decision.mjs');
    return wholeTaskDecision(file, run, ac, review, expected);
  }
  if (kind === 'historical_refusal') {
    const {historicalReview} = await import('./historical-review.mjs');
    return historicalReview(file, run, ac, review, expected);
  }
  const info = await inspectReviewed(file, run, ac, review, expected === undefined, testReview);
  if (info.preview) return info.preview;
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
    const separate = mode === '--dry-run' && digest === '--test-review' && rest.length === 1 && /^[0-9a-f]{64}$/.test(rest[0]);
    need(separate || !rest.length && (mode === '--dry-run' && digest === undefined || mode === '--apply' && /^[0-9a-f]{64}$/.test(digest)),
      'Use LANDER.json RUN AC REVIEW.json --dry-run or --apply DIGEST');
    console.log(JSON.stringify(await reviewConflict(file, run, ac, review, separate ? undefined : digest, rest[0]), null, 2));
  } finally { closeJoppaClients(); }
}
