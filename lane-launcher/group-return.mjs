// Operator choice after a verified group refusal. No branch receives a personal failure.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual as equal} from 'node:util';
import {recordedPrepushProof} from '../lander/prepush-failure.mjs';
import {fileRefusals} from '../lander/file-refusals.mjs';
import {cachedPrepush} from '../lander/candidate-policy.mjs';
import {api, batchRequest, contractDigest, mutateTasks} from './joppa-common.mjs';
import {closeJoppaClients} from './joppa-api.mjs';
import {nodeAssignee, nodeStage, saveNode, excludedNodeTag} from './joppa-nodes.mjs';
import {PARENT_DETAIL_FIELDS, requireCurrentParent} from './parent-state.mjs';
import {terminalTester, repairSettings, repairAttempts, repairContract, repairEvidence, repairParentReady} from './repair-delivery.mjs';
import {taskRepositoryChoice} from './task-contract.mjs';
import {configFrom} from './launcher-config.mjs';
import {groupFolder, hash, need, plain, verifyPins} from './group-repair.mjs';

// Validate the full merge chain and original gate evidence after checkout cleanup.
export function verifyPrepush(root, state, repo, pins) {
  const check = state.checked, proof = check.prepushFailure;
  let head = state.base;
  const merged = new Set();
  for (const step of state.mergeOrder) {
    need(step.before === head && pins.some(pin => pin.branch === step.branch && pin.head === step.head) &&
      !merged.has(step.head), 'Invalid merge history');
    merged.add(step.head);
    head = step.after;
  }
  need(merged.size === pins.length && head === check.commit, 'Incomplete group merge history');
  const receiptFile = path.resolve(check.receipt), folder = path.dirname(receiptFile);
  need(folder.startsWith(path.join(root, 'checks') + path.sep) && path.basename(receiptFile) === 'receipt.json' &&
    path.dirname(proof.log) === folder, 'The receipt or log leaves the original gate');
  const receipt = plain(receiptFile), log = plain(proof.log);
  const candidate = {commit: check.commit, tree: check.tree, heads: pins};
  need(check.attempt.startsWith(path.join(root, 'checks') + path.sep) &&
    hash(receipt) === proof.receiptHash && hash(log) === proof.logHash &&
    equal(recordedPrepushProof(state, repo, candidate, check.attempt, receiptFile, JSON.parse(receipt)), proof),
  'The prepush receipt or log does not match the retained proof');
  return {receipt, log};
}

async function groupProof(lander, run, task) {
  need(/^[A-Za-z0-9_-]+$/.test(run), 'Use the full run folder name');
  const root = path.join(lander.runs_folder, run, 'artifacts');
  const read = name => JSON.parse(plain(path.join(root, name + '.json')));
  const state = read('lander'), input = read('input'), result = read('result'), publication = read('publication');
  const repo = lander.repositories.find(item => item.id === state.repository);
  const check = state.checked, proof = check?.prepushFailure;
  need(input.workspace === lander.workspace && repo?.targetBranch === state.target &&
    result.status === 'blocked' && result.reason_code === 'PREPUSH_FAILED' && result.claim_released === true &&
    result.needs_recovery === false && !result.release_pending && publication.status === 'confirmed' &&
    state.pending === 'PREPUSH_FAILED' && !state.landed && !state.accepted?.length && check?.passed === false &&
    !check.skipped && proof && proof.commit === check.commit && proof.tree === check.tree,
  'Expected a released group refusal with a complete original check');
  const pins = state.pins.filter(pin => !state.failed[pin.address] && !state.deferred?.some(d => d.address === pin.address));
  const selected = pins.find(pin => pin.address === task);
  const heads = pins.map(pin => pin.head);
  need(selected && new Set(heads).size === pins.length &&
    new Set(pins.map(pin => pin.address)).size === pins.length &&
    equal(cachedPrepush(repo, state.base, heads), proof), 'The selected group lacks a matching cached refusal');
  const {receipt, log} = verifyPrepush(root, state, repo, pins);
  let sizeRefusal;
  // Determine participation from the entire original merge, before narrowing any live revision guards.
  if (proof.early === true && repo.prepushFailure.early?.phase === 'early-max-lines') {
    need(proof.base === state.base && state.pins.filter(pin => pin.branch === selected.branch || pin.address === task || pin.head === selected.head).length === 1,
      'Expected one distinct delivery in a verified early size check');
    const matches = await fileRefusals(repo, [proof], undefined, {requireAll: true})(state.base, heads);
    need(matches.length && matches.every(row => equal(row.contributors, [selected.head])),
      'No verified size refusal for this delivery alone');
    sizeRefusal = matches;
  }
  need(pins.length > 1 || sizeRefusal, 'No verified size refusal for this delivery');
  return {state, input, result, publication, pins, selected, repo, proof, receipt, log, sizeRefusal};
}

export function returnSettings(file) {
  const landerBytes = plain(path.resolve(file)), lander = JSON.parse(landerBytes);
  const configBytes = plain(lander.repair_budget);
  const config = configFrom(lander.repair_budget, process.env, {dryRun: true, bytes: configBytes});
  const policy = repairSettings(config), worker = config.joppa.workers[0];
  const failed = lander.vars.FAILED_DATA;
  need(lander.retain_failed_delivery && config.workspace === lander.workspace && config.joppa.url === lander.url &&
    policy.runsFolder === lander.runs_folder && failed.tags.includes(policy.redTag) &&
    [config.joppa.filter.data.stage].flat().includes(failed.stage) && failed.stage !== config.pendingDeliveryData.stage &&
    Object.entries(policy.redData).every(([key, value]) => equal(failed[key], value)) &&
    Object.keys(failed).every(key => ['tags', 'stage', 'priority', ...Object.keys(policy.redData)].includes(key)),
  'The dispatcher and Lander must share the same repair policy');
  return {config, worker, policy, failed, lander, configHash: hash(configBytes), landerHash: hash(landerBytes)};
}

export async function inspectGroup(file, run, task) {
  const settings = returnSettings(file);
  const {config, worker, lander} = settings;
  const {state, input, result, publication, pins: checkedPins, selected, repo, proof, receipt, log, sizeRefusal} = await groupProof(lander, run, task);
  const read = address => api(config, worker, 'joppa_objects', {workspace: config.workspace, address, fields: PARENT_DETAIL_FIELDS});
  const pins = sizeRefusal ? [selected] : checkedPins;
  const members = [];
  for (const pin of pins) {
    const original = input.items.find(item => item.address === pin.address);
    const index = publication.arguments.operations.findIndex(({command: c}) => c.op === 'save_object' &&
      c.kind + ':' + c.id === pin.address);
    const release = publication.arguments.operations[index]?.command, saved = publication.result.results[index]?.object;
    const node = await read(pin.address), data = node.document.data;
    if (sizeRefusal) need(nodeAssignee(node) === null && Number.isSafeInteger(original?.current_revision) &&
      original.current_revision > 0 && saved?.revision === original.current_revision + 1 &&
      input.items.filter(item => item.address === pin.address).length === 1,
    'Expected the exact unassigned release revision for the size refusal');
    need(node.address === pin.address && node.historical === false && node.document.present && !nodeAssignee(node) &&
      original?.current_revision === release?.revision && equal(release.data, {assignee: null}) &&
      saved?.address === pin.address && saved.revision === result.item_revisions[pin.address] &&
      node.current_revision === saved.revision && original.document.parent === node.document.parent &&
      contractDigest(original) === contractDigest(node) && equal(original.document.data.delivery, data.delivery) &&
      nodeStage(node) === config.pendingDeliveryData.stage && data.delivery?.state === 'pending' &&
      !Object.hasOwn(data.delivery, 'group_return') && !Object.hasOwn(data.delivery, 'admission_return') && data.delivery.branch === pin.branch && data.delivery.target === state.target &&
      data.delivery.head === pin.head && data.commit === pin.head && original.document.data.commit === pin.head &&
      taskRepositoryChoice(config, data, {required: true})?.path === repo.path &&
      (data.tester == null || data.tester.state === 'passed' && terminalTester(data.tester)),
    'The release, contract, delivery or holder changed for ' + pin.address);
    members.push(node);
  }
  return prepareReturn(settings, {members, task, run, repo, proof, receipt, log, pins, checkedPins, sizeRefusal, base: state.base, target: state.target});
}

export async function prepareReturn(settings, evidence) {
  const {config, worker, policy, failed, configHash, landerHash} = settings;
  const {members, task, run, repo, proof, receipt, log, pins, base, target, admission, last, sizeRefresh} = evidence;
  const node = members.find(item => item.address === task), data = node.document.data;
  const refresh = Boolean(admission?.previous || last || sizeRefresh);
  const delivery = {...data.delivery};
  if (admission?.previous) {
    need(equal(delivery.admission_return, admission.previous), 'The prior admission marker changed');
    delete delivery.admission_return;
  }
  if (last || sizeRefresh) {
    const previous = sizeRefresh?.previous ?? last?.rejection?.previous ?? last?.previous;
    need(!admission && equal(delivery.group_return, previous), 'The group reference changed');
    delete delivery.group_return;
  }
  requireCurrentParent(node);
  const parent = await api(config, worker, 'joppa_objects', {workspace: config.workspace,
    address: node.document.parent, fields: PARENT_DETAIL_FIELDS});
  need(parent.address === node.document.parent && parent.historical === false && parent.document.present &&
    !nodeAssignee(parent) && repairParentReady(config, parent) && !excludedNodeTag(parent, config.joppa.excludeTags) &&
    !excludedNodeTag(node, config.joppa.excludeTags) && Boolean(data.tags?.includes(policy.redTag)) === refresh &&
    repairAttempts(config, node) < policy.maxAttempts, 'The selected Task or parent is held or the repair budget is exhausted');
  const changes = last ? {stage: data.stage, tags: data.tags} : {...failed, tags: [...new Set([...(data.tags ?? []), ...failed.tags])]};
  if (admission) delete changes.priority;
  const plan = {schema: 1, workspace: config.workspace, server: config.joppa.url, run, task, revision: node.current_revision,
    delivery, repairContract: repairContract(node, policy), target, base, pins, proof,
    guards: [...members, parent].map(item => [item.address, item.current_revision]), changes,
    configHash, landerHash, ...(last ? {last} : {}), ...(admission ? {admission} : {})};
  if (evidence.sizeRefusal) {
    need(config.deferredOutcome?.module && config.deferredOutcome.artifact === 'tester-offer.json',
      'A size repair requires the lane handoff to Tester');
    plan.sizeRefusal = evidence.sizeRefusal;
    plan.checkedPins = evidence.checkedPins;
    if (sizeRefresh) plan.sizeRefresh = sizeRefresh;
  }
  const bytes = JSON.stringify(plan), digest = hash(bytes), folder = groupFolder(config, proof.receiptHash, admission);
  await verifyPins(config, repo, plan);
  return {config, worker, repo, plan, digest, folder, receipt, log, bytes, node, members, parent};
}

export async function returnGroup(file, run, task, expected) {
  return applyReturn(await inspectGroup(file, run, task), expected);
}

export function returnChanges(plan, digest) {
  const {admission} = plan;
  const key = admission ? 'admission_return' : 'group_return';
  const reset = plan.last?.rejection;
  const changes = reset ? {tags: plan.changes.tags, [reset.field]: undefined} : admission?.previous || plan.last || plan.sizeRefresh ? {} : plan.changes;
  return {...changes, delivery: {...plan.delivery, [key]: {receipt: plan.proof.receiptHash, digest}}};
}

export async function applyReturn(info, expected) {
  const {config, worker, repo, plan, digest, folder, node, members, parent} = info;
  const {task, run, admission} = plan;
  const engine = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const pinned = path.isAbsolute(config.engine || '') && fs.realpathSync(config.engine) === engine;
  if (!expected) return {dryRun: true, digest, pinned, plan};
  need(pinned && digest === expected, 'Run the reviewed dispatcher version and confirm the current plan digest');
  const directory = path.dirname(folder);
  fs.mkdirSync(directory, {recursive: true, mode: 0o700});
  need(fs.realpathSync(directory) === directory, 'Invalid group evidence directory');
  try { fs.mkdirSync(folder, {mode: 0o700}); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  need(fs.realpathSync(folder) === folder, 'Invalid proof directory');
  // One receipt permits a single selection. A replay may only finish the same immutable plan.
  for (const [name, content] of [['plan.json', info.bytes], [admission ? 'decision.json' : 'gate.log', info.log], ['receipt.json', info.receipt]]) {
    const file = path.join(folder, name);
    try { fs.writeFileSync(file, content, {mode: 0o600, flag: 'wx'}); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    need(plain(file).equals(Buffer.from(content)), 'The stored selection or evidence differs');
  }
  const changes = returnChanges(plan, digest);
  const next = structuredClone(node);
  Object.assign(next.document.data, changes);
  next.current_revision++;
  repairEvidence(config, next);
  const reason = plan.last?.rejection ? 'Replace a rejected manual correction and reset its repair count. Plan ' + digest :
    plan.sizeRefresh ? 'Refresh the size refusal on the current target. Require a fresh Tester run. Plan ' + digest :
    plan.sizeRefusal ? 'Return the delivery for repair and a fresh Tester run after size refusal ' + run + '. Plan ' + digest :
    admission ? 'Return one delivery for review after admission refusal ' + admission.code + '. Plan ' + digest :
    'Return one group member for compatibility review after prepush refusal ' + run + '. Plan ' + digest;
  const commands = [...members.filter(item => item.address !== task), parent].map(item => ({
    op: 'save_object', kind: item.kind, id: item.address.slice(item.address.indexOf(':') + 1),
    revision: item.current_revision, reason: 'Check the unchanged group revision for ' + run}));
  commands.push(saveNode(node, changes, reason));
  const request = batchRequest(config, commands);
  request.request_id = (admission ? 'admission-return-' : 'group-return-') + digest;
  if (admission || plan.last || plan.sizeRefresh) await info.recheck();
  await verifyPins(config, repo, plan);
  if (plan.sizeRefresh) repairEvidence(config, next);
  const reply = await mutateTasks({config, joppaWorker: worker}, request);
  const revision = reply.results.at(-1).object.revision;
  need(revision === next.current_revision && reply.results.slice(0, -1).every((item, index) =>
    item.object.revision === commands[index].revision), 'Inspect the batch receipt before any further action');
  return {task, revision, digest, request: request.request_id, evidence: folder};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [file, run, task, mode, digest, ...extra] = process.argv.slice(2);
    need(file && run && task && !extra.length && ((!mode || mode === '--dry-run') && !digest ||
      mode === '--apply' && /^[a-f0-9]{64}$/.test(digest ?? '')),
    'Use repair:group LANDER.json RUN TASK [--dry-run | --apply DIGEST]');
    console.log(JSON.stringify(await returnGroup(file, run, task, digest), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 2; }
  finally { closeJoppaClients(); }
}
