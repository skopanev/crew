// A target change before the first claim makes an approved reviewed return stale. A new review can replace it once.
// The old plan, receipt and log stay in place. The Task must show only the old return write: no claim, no release
// of a claim and no imported kit. The parent may show one stop release, or one release and one new stop.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {groupFolder, hash, need, plain} from './group-repair.mjs';
import {contractDigest} from './joppa-common.mjs';
import {nodeAssignee} from './joppa-nodes.mjs';
import {repairContract} from './repair-delivery.mjs';

const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const tags = row => row.document.data.tags ?? [];
const untagged = row => ({...row.document.data, tags: null});
const SOURCE = ['evidence', 'sourceRun', 'sourceHash', 'sourceTree', 'receiptHash', 'inputHash', 'stateHash', 'parentTags', 'reason'];

// A manual route replays the same rejection proof. A refresh route keeps the same Tester source and key.
export function sameTester(prior, next) {
  if (!prior || !next) return false;
  if (!['target_refresh', 'refresh_conflict'].includes(next.kind)) return equal(prior, next);
  return prior.kind === 'target_refresh' && prior.key === next.key && SOURCE.every(key => equal(prior[key], next[key]));
}

// The stored evidence of a reviewed return, checked by the digests in its marker.
export function previousPlan(config, marker) {
  need(marker && equal(Object.keys(marker).sort(), ['digest', 'receipt', 'reviewed']) && marker.reviewed === true &&
    digest(marker.digest) && digest(marker.receipt), 'Invalid previous return marker');
  const folder = groupFolder(config, marker.receipt, false);
  const bytes = plain(path.join(folder, 'plan.json')), receipt = plain(path.join(folder, 'receipt.json')), plan = JSON.parse(bytes);
  need(fs.realpathSync(folder) === folder && hash(bytes) === marker.digest && hash(receipt) === marker.receipt &&
    plan.proof?.receiptHash === marker.receipt && hash(plain(path.join(folder, 'gate.log'))) === plan.proof.logHash &&
    plan.reviewed && typeof plan.reviewed === 'object' && !Array.isArray(plan.reviewed) && plan.guards?.length === 2,
  'The previous return evidence changed');
  return {plan, pins: JSON.parse(receipt)};
}

function noImport(config, task) {
  const dir = path.join(config.sourceRoot, '.medulla', 'manual-fixes'), key = task.replace(':', '-');
  let names;
  try { names = fs.readdirSync(dir); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  need(fs.realpathSync(dir) === dir && !names.some(name => name.startsWith(key + '.reserved-')),
    'A claim already reserved or imported a manual correction');
}

// at(address, revision) reads one exact historical revision. Returns the Task and parent rows of the old review.
export async function replacedReturn(config, at, node, parent, pins) {
  const policy = config.repairDelivery, hold = policy.exhaustedTag;
  const {group_return: marker, ...delivery} = node.document.data.delivery;
  need(marker?.digest === pins.previous_return && !Object.hasOwn(delivery, 'admission_return'),
    'Pin the current reviewed return');
  const previous = previousPlan(config, marker), prior = previous.plan;
  const [[task, revision], [ac, stop]] = prior.guards;
  need(prior.task === node.address && task === node.address && revision === prior.revision && ac === parent.address &&
    prior.workspace === config.workspace && prior.server === config.joppa?.url && prior.target === pins.target &&
    prior.base !== pins.target_head &&
    node.document.parent === ac && Number.isSafeInteger(revision) && Number.isSafeInteger(stop) &&
    node.current_revision === revision + 1 && pins.task_revision === node.current_revision && !nodeAssignee(node) &&
    equal(prior.delivery, delivery) && equal(prior.pins, [{address: task, head: delivery.head, branch: delivery.branch}]) &&
    prior.attempt?.count === policy.maxAttempts && equal(node.document.data[policy.attemptField], prior.attempt) &&
    repairContract(node, policy) === prior.repairContract,
  'The previous return was claimed, released or changed');
  noImport(config, task);
  const before = await at(task, revision), stopped = await at(ac, stop);
  need(!nodeAssignee(before) && before.document.parent === ac && repairContract(before, policy) === prior.repairContract &&
    equal(before.relations, node.relations) && equal(before.document.data.delivery, delivery) &&
    equal(node.document.data, {...before.document.data, delivery: {...delivery, group_return: marker}}),
  'The Task changed beyond the previous return');
  const parentTags = tags(stopped).filter(tag => tag !== hold);
  need(!nodeAssignee(stopped) && contractDigest(stopped) === prior.parentDigest &&
    tags(stopped).filter(tag => tag === hold).length === 1 &&
    equal(parentTags, prior.reviewed.tester?.parentTags ?? parentTags), 'Different stopped parent');
  // A conflict refresh can follow one priority edit on the stopped parent.
  const same = (row, expected) => !nodeAssignee(row) && contractDigest(row) === prior.parentDigest &&
    equal(row.relations, stopped.relations) && equal(untagged(row), untagged(stopped)) && equal(tags(row), expected);
  let guard = stop, priorityEdit;
  if (parent.current_revision === stop + 3 && pins.kind === 'refresh_conflict' && prior.reviewed.tester?.kind === 'target_refresh') {
    const released = await at(ac, stop + 1), held = await at(ac, stop + 2);
    const from = held.document.data.priority, to = parent.document.data.priority;
    const original = structuredClone(parent);
    original.document.data.priority = from;
    need([from, to].every(value => typeof value === 'string' && value.trim()) && from !== to &&
      same(released, parentTags) && same(held, tags(stopped)) && same(original, tags(stopped)) &&
      equal(parent.document.data, {...held.document.data, priority: to}) &&
      contractDigest(parent) !== prior.parentDigest, 'Expected one priority edit after the new stop');
    guard = stop + 3;
    priorityEdit = {from, to, previousDigest: prior.parentDigest, currentDigest: contractDigest(parent)};
  } else if (parent.current_revision === stop + 1) need(same(parent, parentTags), 'The parent changed beyond its stop release');
  else {
    need(parent.current_revision === stop + 2 && same(await at(ac, stop + 1), parentTags) && same(parent, tags(stopped)),
      'The parent changed beyond one release and one new stop');
    guard = parent.current_revision;
  }
  need(pins.ac_revision === guard, 'Pin the parent revision that the new return guards');
  return {previous: {digest: marker.digest, receipt: marker.receipt}, prior, priorPins: previous.pins,
    node: before, parent: stopped, guard, priorityEdit};
}

// Claim and import bind the new return to the unchanged old evidence on a moved target.
export function checkPrevious(config, plan) {
  const prior = previousPlan(config, {...plan.previous, reviewed: true}).plan;
  const [ac, stop] = prior.guards[1], kind = plan.reviewed?.tester?.kind;
  const edit = plan.proof.priorityEdit;
  if (edit) need(kind === 'refresh_conflict' && prior.reviewed.tester?.kind === 'target_refresh' &&
    [edit.from, edit.to].every(value => typeof value === 'string' && value.trim()) && edit.from !== edit.to &&
    prior.parentDigest === edit.previousDigest && plan.parentDigest === edit.currentDigest &&
    edit.previousDigest !== edit.currentDigest && plan.guards[1][1] === stop + 3, 'Different priority edit');
  else need(prior.parentDigest === plan.parentDigest && [stop, stop + 2].includes(plan.guards[1][1]),
    'Different parent guard');
  need(plan.reviewed && prior.task === plan.task && prior.revision + 1 === plan.revision &&
    prior.workspace === plan.workspace && prior.server === plan.server && prior.target === plan.target &&
    prior.base !== plan.base && sameTester(prior.reviewed.tester, plan.reviewed.tester) &&
    equal(prior.delivery, plan.delivery) && equal(prior.pins, plan.pins) && equal(prior.attempt, plan.attempt) &&
    prior.repairContract === plan.repairContract &&
    plan.guards[1][0] === ac &&
    (kind !== 'refresh_conflict' || prior.reviewed.tester?.kind === 'target_refresh'), 'The previous return changed');
}

// groupEvidence: the receipt kind and the replaced return agree with the plan. Returns true for a conflict refresh.
export function replacementRoute(config, plan, pins, tester) {
  const conflict = tester?.kind === 'refresh_conflict';
  need((tester?.kind === 'target_refresh') === (pins.kind === 'target_refresh') && conflict === (pins.kind === 'refresh_conflict') &&
    Object.hasOwn(plan, 'previous') === Object.hasOwn(pins, 'previous_return') && (!conflict || Boolean(plan.previous)),
  'Inconsistent target refresh marker');
  if (plan.previous) {
    need(pins.previous_return === plan.previous.digest && pins.task_revision === plan.revision, 'Different replaced return');
    checkPrevious(config, plan);
  }
  return conflict;
}

// The import reads the current plan again by its marker and checks the replaced return.
export function checkReplacedImport(config, node, group, parent) {
  const marker = node.document.data.delivery.group_return, {plan} = previousPlan(config, marker);
  need(marker.digest === group.digest && equal(plan.previous, group.previous), 'The replaced return changed');
  checkPrevious(config, plan);
  const edit = plan.proof.priorityEdit;
  if (edit) {
    const original = structuredClone(parent);
    original.document.data.priority = edit.from;
    need(parent.address === plan.guards[1][0] && parent.current_revision === plan.guards[1][1] + 1 &&
      parent.document.data.priority === edit.to && contractDigest(parent) === edit.currentDigest &&
      contractDigest(original) === edit.previousDigest, 'The released parent changed beyond priority');
  }
}
