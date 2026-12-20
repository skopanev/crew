// Restore one missing local record after a confirmed infrastructure release stopped the parent.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {returnSettings} from './group-return.mjs';
import {groupFolder, groupReleaseRecord, hash, need, plain, recordGroupRelease} from './group-repair.mjs';
import {repairContract, repairEvidence} from './repair-delivery.mjs';
import {contractDigest} from './joppa-common.mjs';
import {CONTRACT_FIELDS} from './joppa-detail.mjs';
import {nodeAssignee} from './joppa-nodes.mjs';
import {closeJoppaClients, readJoppa} from './joppa-api.mjs';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const sha = /^[0-9a-f]{64}$/;
const addressOf = command => command.kind + ':' + command.id;

function recoveryReceipt(file, expected, workspaceId, request) {
  const name = path.resolve(file), bytes = plain(name);
  need(!(fs.statSync(name).mode & 0o077) && hash(bytes) === expected, 'Expected a private receipt with the approved SHA256');
  const receipt = JSON.parse(bytes), reply = receipt.result;
  need(receipt.batch === true && receipt.workspace === workspaceId && uuid.test(request.request_id) &&
    receipt.request_id === request.request_id && Number.isFinite(Date.parse(receipt.recorded_at)) &&
    !receipt.error && !reply?.error && reply?.replayed === false && Array.isArray(reply.results) &&
    reply.results.length === 3 && Array.isArray(request.operations) && request.operations.length === 3 &&
    equal(receipt.operations, request.operations), 'Receipt identity or operations differ from the saved batch');
  const start = reply.results[0].position;
  need(Number.isSafeInteger(start) && start > 0 && reply.results.every((row, i) => {
    const command = request.operations[i].command;
    return !row.error && row.position === start + i && row.command?.op === command.op && row.command.id === command.id;
  }), 'Expected three ordered results from the original batch');
  return reply;
}

function checkRelease(run, claim, task, revision, parent, tag, reply) {
  const [save, stop, note] = run.repairFailureRequest.operations.map(row => row.command);
  const [saved, stopped, comment] = reply.results;
  need(save.op === 'save_object' && addressOf(save) === task && save.revision === claim.revision &&
    equal(save.data, {assignee: null, stage: save.data.stage, infra_failures: 3}) &&
    saved.command.kind === 'task' && saved.command.revision === revision - 1 && saved.command.parent === parent &&
    saved.object?.address === task && saved.object.revision === revision, 'Task release does not match the claim');
  need(stop.op === 'save_object' && addressOf(stop) === parent && stop.revision === claim.parent.revision &&
    Number.isSafeInteger(stop.revision) && stop.revision > 0 && Array.isArray(stop.data.tags) &&
    stop.data.tags.includes(tag) && equal(stop.data, {tags: stop.data.tags}) && stopped.command.kind === 'ac' &&
    stopped.command.revision === stop.revision && equal(stopped.command.data.tags, stop.data.tags) &&
    stopped.object?.address === parent && stopped.object.revision === stop.revision + 1,
  'Expected the saved stop on the owning AC');
  need(note.op === 'note' && note.target === parent && note.id.startsWith('ac-stop-') &&
    note.text.includes(run.claim.runId) && comment.object === null && comment.command.target === parent &&
    comment.command.text === note.text, 'The stop note does not identify this run');
}

async function releasePlan(args) {
  const [lander, id, task, number, workspaceId, receipt, receiptHash, mode, approval] = args;
  const revision = Number(number), apply = mode === '--apply';
  need(uuid.test(id) && /^task:[A-Za-z0-9_-]+$/.test(task) && /^[1-9][0-9]*$/.test(number) &&
    Number.isSafeInteger(revision) && revision >= 8 && uuid.test(workspaceId) && sha.test(receiptHash) &&
    (args.length === 8 && mode === '--dry-run' || args.length === 9 && apply && sha.test(approval)),
  'Use repair:release LANDER.json RUN TASK REVISION WORKSPACE_UUID RECEIPT.json RECEIPT_SHA256 --dry-run | --apply DIGEST');
  const {config, policy, worker} = returnSettings(lander);
  const run = JSON.parse(plain(path.join(config.stateDir, 'runs', id, 'launch.json')));
  const request = run.repairFailureRequest, claim = run.claim?.tasks?.[0], parent = claim?.parent?.address;
  const field = policy.attemptField, tag = run.config.infrastructureHoldTag;
  need(run.task === task && run.workspace === config.workspace && request?.workspace === config.workspace &&
    run.config.workspace === config.workspace && run.config.joppa.url === config.joppa.url &&
    run.config.repairDelivery.attemptField === field && run.claim?.runId === id && run.claim.claimed === true &&
    run.claim.tasks?.length === 1 && claim.address === task && claim.revision === revision - 1 &&
    /^ac:[A-Za-z0-9_-]+$/.test(parent) && typeof tag === 'string' && tag.length > 0 && typeof run.claim.assignee === 'string' && run.claim.assignee.length > 0 &&
    run.repairFailureInfrastructure === true && run.releaseConfirmed === true && run.result?.released === true &&
    run.result.infrastructureHeld === true && run.result.infrastructureFailure === true &&
    equal(run.result.tasks, [{address: task, revision, status: 'infra_hold'}]) &&
    run.acStopRequired === true && run.acStopTags?.[parent] === tag && config.joppa.excludeTags.includes(tag),
  'Expected one confirmed repair release with an infrastructure stop');
  const reply = recoveryReceipt(receipt, receiptHash, workspaceId, request);
  checkRelease(run, claim, task, revision, parent, tag, reply);
  const read = (address, at) => readJoppa(config.joppa.url, worker.tokenFile, 'joppa_objects', {
    workspace: config.workspace, address, fields: [...CONTRACT_FIELDS, 'computed'], ...(at ? {revision: at} : {})
  }, {mcpCommand: config.joppa.mcpCommand});
  const prior = await read(task, revision - 2), held = await read(task, revision - 1), released = await read(task, revision);
  const ac = await read(parent), node = await read(task);
  const [saved, stopped] = reply.results, data = node.document.data;
  need(ac.address === parent && ac.historical === false && ac.document.present && !nodeAssignee(ac) &&
    ac.current_revision === stopped.object.revision && equal(ac.document.data, stopped.command.data),
  'The parent changed after the recorded stop');
  need(node.historical === false && node.current_revision === revision && !nodeAssignee(node) &&
    prior.document.revision === revision - 2 && held.document.revision === revision - 1 &&
    released.document.revision === revision && node.document.revision === revision &&
    [prior, held, released, node].every(row => row.address === task && row.document.present &&
      row.document.parent === parent &&
      contractDigest(row) === claim.digest && !Object.hasOwn(row.document.data, field)),
  'Task revision, parent, contract or repair attempt changed');
  const before = held.document.data;
  const {assignee, ...unassigned} = before;
  need(assignee === run.claim.assignee && before.infra_failures === 2 && equal(prior.document.data, unassigned) &&
    equal(data, {...unassigned, infra_failures: 3}) && equal(released.document.data, data) &&
    equal(saved.command.data, data) && request.operations[0].command.data.stage === data.stage,
  'Only the assignee and infrastructure count may change');
  const {admission_return: marker, ...delivery} = data.delivery;
  const folder = groupFolder(config, marker?.receipt, true);
  need(!Object.hasOwn(data.delivery, 'group_return') && marker.receipt === run.repairDelivery.group.receipt &&
    marker.digest === run.repairDelivery.group.digest && folder === groupFolder(run.config, marker.receipt, true) &&
    fs.realpathSync(folder) === folder && delivery.head === run.repairDelivery.head &&
    delivery.branch === run.repairDelivery.branch, 'The original admission evidence changed');
  const planBytes = plain(path.join(folder, 'plan.json')), plan = JSON.parse(planBytes);
  need(hash(planBytes) === marker.digest && plan.admission && !plan.last && plan.revision === revision - 7 &&
    plan.repairContract === repairContract(node, policy) && equal(delivery, plan.delivery) &&
    Object.entries(plan.changes).every(([key, value]) => equal(data[key], value)),
  'Expected the third infrastructure release for the original admission plan');
  // Check the existing chain at the previous open revision, before the last claim.
  for (const n of [revision - 4, revision - 2]) {
    const entry = JSON.parse(plain(path.join(folder, 'infra-' + n + '.json')));
    need(typeof entry.request === 'string' && entry.request.trim() && !Object.hasOwn(entry, 'attempt'),
      'Expected an infrastructure release without a repair attempt');
  }
  const previous = {...prior, current_revision: prior.document.revision};
  need(repairEvidence(config, previous).group.digest === marker.digest, 'The previous release chain is incomplete');
  const {file, bytes} = groupReleaseRecord(run, claim, node, reply);
  const digest = hash(bytes), alreadyRecorded = Boolean(fs.lstatSync(file, {throwIfNoEntry: false}));
  if (alreadyRecorded) need(plain(file).equals(Buffer.from(bytes)), 'A different record exists');
  if (apply) {
    need(approval === digest, 'The release digest differs from the preview');
    recordGroupRelease(run, claim, node, reply);
    need(hash(plain(file)) === digest, 'The recorded bytes differ from the preview');
  }
  if (apply || alreadyRecorded) repairEvidence(config, node);
  return {dryRun: !apply, task, revision, parent, parentRevision: ac.current_revision, stop: tag,
    request: request.request_id, receiptHash, positions: reply.results.map(row => row.position),
    file, bytes: Buffer.byteLength(bytes), digest, alreadyRecorded};
}

try { console.log(JSON.stringify(await releasePlan(process.argv.slice(2)), null, 2)); }
catch (error) { console.error(error.message); process.exitCode = 2; }
finally { closeJoppaClients(); }
