// Confirm a single infrastructure outcome. The dispatcher must still exclude the Task.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual as equal} from 'node:util';
import {configFrom, dolberIdentity} from './launcher-config.mjs';
import {api, batchRequest, contractDigest, mutateTasks} from './joppa-common.mjs';
import {closeJoppaClients} from './joppa-api.mjs';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';
import {heldBy, released} from './claim-guard.mjs';
import {infrastructureSave, infrastructureStop} from './failure-exit.mjs';
import {repairCandidate, repairEvidence} from './repair-delivery.mjs';
import {recordGroupRelease} from './group-repair.mjs';
import {taskQuery} from './task-filter.mjs';
import {command, save} from './runtime.mjs';
import {laneAssignee} from './claim-files.mjs';
import {evidence, read, hash, need} from './initial-evidence.mjs';

const digest = value => hash(JSON.stringify(value));
const current = run => api(run.config, run.joppaWorker, 'joppa_objects',
  {workspace: run.workspace, address: run.task, fields: CONTRACT_FIELDS});

export function dispatcher(config, file) {
  const mutex = path.join(config.stateDir, 'dispatcher.lock', 'mutex');
  const pid = command('lsof', ['-nP', '-t', mutex]);
  need(/^[1-9][0-9]*$/.test(pid), 'Expected one dispatcher mutex owner');
  const args = command('ps', ['-ww', '-p', pid, '-o', 'command=']);
  need(args.endsWith('lane-launcher/launcher.mjs --source joppa ' + file), 'Select the active dispatcher configuration');
  return {pid, started: command('ps', ['-p', pid, '-o', 'lstart='])};
}

function checkTask(run, config, task, field) {
  const claim = run.claim.tasks[0], data = task.document.data;
  need(task.kind === 'task' && task.address === run.task && task.current_revision === claim.revision &&
    heldBy(run, task) && run.claim.assignee === laneAssignee(run.claim.runId) && contractDigest(task) === claim.digest, 'Claim, revision or contract changed');
  const exclusions = taskQuery(config).data_none?.[field];
  need(/^[a-z][a-z0-9_]*$/.test(field) && field !== 'assignee' && Object.hasOwn(data, field) &&
    typeof data[field] === 'string' && data[field].trim() && Array.isArray(exclusions) &&
    exclusions.includes(data[field]), 'The live dispatcher must exclude a persistent Task field');
  if (run.repairDelivery) {
    const repair = repairEvidence(run.config, task);
    need(repair.group && !repair.group.admission && equal(repair, run.repairDelivery) &&
      equal(config.repairDelivery, run.config.repairDelivery), 'The group return or repair policy changed');
  } else need(!data.delivery && !repairCandidate(config, task), 'Unexpected delivery on an ordinary Task');
}

export function checkRelease(task, confirmed, command) {
  const expected = {...task.document.data, ...command.data};
  const found = {...confirmed.document.data};
  delete expected.assignee;
  delete found.assignee;
  need(confirmed.address === task.address && released(confirmed) &&
    confirmed.current_revision === task.current_revision + 1 && equal(expected, found) &&
    contractDigest(confirmed) === contractDigest(task), 'The exact infrastructure release is unconfirmed');
}

function proposal(run, proof, task, field, configFile, configBytes) {
  const command = infrastructureSave(task, 'OVER_TIME',
    'The host timed out during initial checkout. Keep the dispatcher exclusion and the checkout.', run.config.infrastructureHoldTag);
  need(!infrastructureStop(task, 'OVER_TIME', command.data.infra_failures) && command.data.assignee === null, 'A threshold hold needs separate review');
  const plan = {run: run.claim.runId, workspace: run.workspace, task: task.address, revision: task.current_revision,
    contract: contractDigest(task), taskData: digest(task.document.data), group: run.repairDelivery?.group.digest ?? null,
    proof, exclusion: field, configFile, configHash: hash(configBytes), command};
  const id = digest(plan), request = batchRequest(run, [command]);
  request.request_id = 'initial-timeout-' + id;
  return {plan, id, request};
}

function archive(file, data) {
  const bytes = JSON.stringify(data);
  if (!fs.lstatSync(file, {throwIfNoEntry: false})) {
    fs.writeFileSync(file, bytes, {flag: 'wx', mode: 0o600, flush: true});
    const fd = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  need(read(file, 0o077).toString() === bytes, 'A different prior outcome already exists');
}

function record(file, run, task, confirmed, request, reply, id) {
  const repair = Boolean(run.repairDelivery);
  const object = reply.results[0].object;
  need(object.address === task.address && object.revision === confirmed.current_revision, 'Invalid release receipt');
  if (repair) {
    run.repairFailureRequest = request;
    run.repairFailureInfrastructure = true;
    recordGroupRelease(run, run.claim.tasks[0], confirmed, reply);
  } else {
    run.blockRequest = request;
    run.failureInfrastructure = true;
  }
  run.initialTimeout = {digest: id, priorResult: run.result, request: request.request_id};
  run.releaseConfirmed = true;
  run.result = {status: 'failed', code: run.result.code, finishedAt: run.result.finishedAt, reasonCode: 'OVER_TIME',
    held: false, blocked: false, released: true, infrastructureFailure: true, infrastructureHeld: false,
    ...(repair ? {repairPending: true} : {requeued: true}),
    tasks: [{address: task.address, revision: confirmed.current_revision, status: repair ? 'pending' : 'requeued'}]};
  save(file, run);
}

async function inspect(file, configFile, field, expected, lock) {
  const {run, bytes, proof} = evidence(file, lock);
  const configBytes = read(configFile);
  const config = configFrom(configFile, process.env, {dryRun: true, bytes: configBytes});
  need(equal(dolberIdentity(config), dolberIdentity(run.config)) && config.workspace === run.workspace &&
    config.laneRuntime === 'host' && config.worktreeRoot === run.config.worktreeRoot &&
    config.repositories.some(r => r.id === run.repositoryId && r.path === run.repository.path &&
      r.targetBranch === run.repository.targetBranch), 'Dispatcher identity, repository or target changed');
  proof.dispatcher = dispatcher(config, configFile);
  const receipt = path.join(path.dirname(file), 'initial-timeout.json');
  const saved = fs.lstatSync(receipt, {throwIfNoEntry: false}) && JSON.parse(read(receipt, 0o077));
  await api(run.config, run.joppaWorker, 'joppa_tree', {workspace: run.workspace});
  await api(run.config, run.joppaWorker, 'joppa_help', {workspace: run.workspace});
  const live = await current(run), task = saved ? saved.task : live;
  checkTask(run, config, task, field);
  const {plan, id, request} = proposal(run, proof, task, field, configFile, configBytes);
  const packet = {id, plan, task, request, launch: bytes.toString()};
  if (saved) need(equal(saved, packet), 'Saved timeout evidence changed');
  const unchanged = () => {
    const next = evidence(file, lock).proof;
    next.dispatcher = dispatcher(config, configFile);
    need(equal(next, proof) && read(configFile).equals(configBytes), 'Evidence, dispatcher or exclusion changed');
  };
  const verify = node => {
    if (node.current_revision !== task.current_revision) {
      need(saved, 'The Task changed before the request was saved');
      checkRelease(task, node, plan.command);
    } else {
      checkTask(run, config, node, field);
      need(equal(task.document.data, node.document.data), 'Task data changed');
    }
    unchanged();
  };
  verify(live);
  if (!expected) return {dryRun: true, digest: id, pending: Boolean(saved), plan};
  need(id === expected, 'Preview the current outcome and confirm its digest');
  archive(receipt, packet);
  verify(await current(run));
  const reply = await mutateTasks(run, request);
  const confirmed = await current(run);
  checkRelease(task, confirmed, plan.command);
  unchanged();
  record(file, run, task, confirmed, request, reply, id);
  return {confirmed: true, task: task.address, revision: confirmed.current_revision, digest: id, request: request.request_id};
}

export async function initialTimeout(file, config, field, expected) {
  file = path.resolve(file);
  config = path.resolve(config);
  if (expected === undefined) return inspect(file, config, field);
  need(/^[a-f0-9]{64}$/.test(expected), 'Use the full preview digest');
  const preview = await inspect(file, config, field);
  need(preview.digest === expected, 'Preview digest changed');
  const lock = path.join(path.dirname(file), 'worker.lock');
  fs.mkdirSync(lock, {mode: 0o700});
  const owner = fs.lstatSync(lock);
  try { return await inspect(file, config, field, expected, owner); }
  finally {
    const now = fs.lstatSync(lock);
    if (now.dev === owner.dev && now.ino === owner.ino) fs.rmdirSync(lock);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [file, config, field, mode, id, ...extra] = process.argv.slice(2);
    need(field && !extra.length && (mode === '--dry-run' && id === undefined ||
      mode === '--apply' && /^[a-f0-9]{64}$/.test(id ?? '')),
    'Use outcome:initial LAUNCH.json CONFIG.json FIELD (--dry-run | --apply DIGEST)');
    console.log(JSON.stringify(await initialTimeout(file, config, field, id), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 2; }
  finally { closeJoppaClients(); }
}
