// A repair after a size refusal needs a new reviewed candidate and a confirmed transfer.
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {hash, plain} from './group-repair.mjs';

const need = (ok, text) => { if (!ok) throw Error(text); };
const read = file => JSON.parse(plain(file));
const oid = value => typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
const fresh = repair => repair?.group?.sizeRefusal || Boolean(repair?.group?.reviewed);
export const sizeRepair = run => fresh(run.repairDelivery) || fresh(run.claim?.ticket?.integrationRepair);

function refreshCandidate(repair, candidate) {
  const {reviewed, base} = repair.group;
  if (reviewed?.whole) {
    const scope = candidate.selection;
    need(candidate.base === base && candidate.tree === reviewed.merged && candidate.key !== reviewed.whole.previousKey &&
      candidate.gate?.verify_only === false && typeof scope?.profile === 'string' && scope.profile.trim() &&
      !scope.localUnits && !scope.appFocused &&
      (!scope.backendPlan || scope.backendPlan.scope === 'full') && (!scope.scope || scope.scope === 'full'),
    'A whole Task return requires a fresh full Tester candidate');
  }
  if (reviewed?.tester?.kind === 'target_refresh') need(candidate.base === base && candidate.key !== reviewed.tester.key,
    'A target refresh needs a different Tester key on the pinned target');
}

export function sizeOffer(run, file) {
  const repair = run.repairDelivery, pointer = read(file);
  const nonce = pointer.nonce, folder = pointer.folder;
  need(fresh(repair) && equal(repair, run.claim?.ticket?.integrationRepair) &&
    pointer.schema === 1 && /^[a-f0-9-]{36}$/.test(nonce) &&
    folder === path.join(path.dirname(file), 'tester-offers', nonce), 'Missing or inconsistent size repair offer');
  const request = read(path.join(folder, 'request.json'));
  need(request.schema === 1 && request.nonce === nonce && request.repository === run.repository.id &&
    oid(request.commit) && request.commit !== repair.head && oid(request.tree) &&
    (!repair.group.reviewed || request.tree === repair.group.reviewed.merged) &&
    request.gate?.verify_only === false, 'A size repair requires a fresh candidate for Tester');
  if (repair.group.reviewed?.whole) need(request.branch === repair.branch && request.base === repair.group.base &&
    request.commit !== request.base, 'The whole Task offer needs the reviewed branch and target');
  if (repair.group.reviewed?.tester?.kind === 'target_refresh') {
    const prepared = read(path.join(path.dirname(file), 'integration-repair-prepared.json'));
    need(request.branch === repair.branch && request.base === repair.group.base && request.commit !== request.base &&
      equal(prepared, {...repair, targetHead: request.base, conflicts: [], mergeHead: request.commit}),
    'The offer does not contain the prepared target merge');
  }
  return {folder, nonce, commit: request.commit, tree: request.tree};
}

export function confirmSizeTransfer(run, file, offer, receipt) {
  need(equal(sizeOffer(run, file), offer), 'The repair offer changed during transfer');
  const decision = read(path.join(offer.folder, 'decision.json'));
  const {key} = decision;
  need(decision.state === 'accepted' && decision.nonce === offer.nonce && decision.receipt === receipt &&
    /^[a-f0-9]{64}$/.test(key) && path.basename(receipt) === 'accept.json' &&
    path.basename(path.dirname(receipt)) === key, 'Tester did not accept the current offer');
  const metadata = plain(path.join(path.dirname(receipt), 'candidate.json')), candidate = JSON.parse(metadata);
  refreshCandidate(run.repairDelivery, candidate);
  const saved = plain(receipt), transfer = JSON.parse(saved);
  const original = JSON.parse(JSON.stringify(run.claim));
  const [claim] = original.tasks ?? [original];
  const operations = transfer.arguments?.operations, results = transfer.result?.results;
  const command = operations?.[0]?.command, object = results?.[0]?.object, tester = command?.data?.tester;
  need(candidate.key === key && candidate.commit === offer.commit && candidate.tree === offer.tree &&
    candidate.branch === run.repairDelivery.branch && candidate.repository === run.repository.id &&
    candidate.tasks?.length === 1 && candidate.tasks[0].address === claim.address &&
    Object.keys(original).every(name => equal(candidate.claim?.[name], original[name])),
  'The Tester candidate differs from the repair claim or commit');
  need(transfer.status === 'confirmed' && operations?.length === 1 && results?.length === 1 &&
    command.op === 'save_object' && command.kind + ':' + command.id === claim.address &&
    Number.isSafeInteger(claim.revision) && command.revision === claim.revision &&
    command.data.stage === 'to_test' && command.data.assignee === null && tester?.key === key &&
    ['queued', 'stuck'].includes(tester.state) && tester.manifest_sha256 === hash(metadata) &&
    object?.address === claim.address && Number.isSafeInteger(object.revision) && object.revision > claim.revision,
  'The receipt does not confirm a new Tester job for this claim');
  return {commit: offer.commit, tree: offer.tree, key, receiptSha256: hash(saved)};
}

// Only the Tester coordinator can publish a checked repair. It uses the original lane record.
export function requireSizePublication(run, objects, sha, branch) {
  if (!sizeRepair(run)) return;
  const repair = run.repairDelivery, node = objects[0], data = node?.document?.data;
  need(objects.length === 1 && fresh(repair) && equal(repair, run.claim?.ticket?.integrationRepair) &&
    repair.group.pins.length === 1 && repair.group.pins[0].address === node.address &&
    oid(sha) && sha !== repair.head && branch === repair.branch &&
    data.delivery?.head === repair.head && data.delivery.branch === branch &&
    data.delivery.group_return?.digest === repair.group.digest, 'The size repair delivery changed');
  const {job, candidate} = requireTesterPass(run, node, sha, branch);
  refreshCandidate(repair, candidate);
  const current = data.tester, key = current.key;
  const accept = read(path.join(job, 'accept.json')), command = accept.arguments?.operations?.[0]?.command;
  const saved = accept.result?.results?.[0]?.object;
  need((!repair.group.reviewed || candidate.tree === repair.group.reviewed.merged) &&
    accept.status === 'confirmed' && accept.arguments.operations.length === 1 && command.op === 'save_object' &&
    command.kind + ':' + command.id === node.address && command.data.stage === 'to_test' &&
    command.data.assignee === null && command.data.tester?.state === 'queued' &&
    command.data.tester?.key === key && command.data.tester.manifest_sha256 === current.manifest_sha256 &&
    saved?.address === node.address && saved.revision > command.revision && node.current_revision > saved.revision,
  'Missing the size repair admission');
}

export function requireTesterPass(run, node, sha, branch) {
  const repair = run.repairDelivery, proposed = run.config.pendingDeliveryData?.tester;
  const data = node.document.data, current = data.tester;
  const key = current?.key, token = current?.lease?.token;
  need(oid(sha) && data.stage === 'to_test' &&
    current?.state === 'awaiting_verification' && /^[a-f0-9]{64}$/.test(key) && /^[a-f0-9-]{36}$/.test(token) &&
    data.assignee === 'crew-tester:' + key.slice(0, 16) + ':' + token && run.claim.assignee === data.assignee,
  'Only the current Tester job can publish a repair');
  const expected = {...current, state: 'passed'};
  delete expected.local_retry;
  need(equal(proposed, expected), 'The proposed Tester pass differs from its active attempt');
  const root = read(run.config.testerConfigFile).state_dir;
  need(path.isAbsolute(root), 'Expected the Tester state directory');
  const job = path.join(root, 'jobs', key);
  const bytes = plain(path.join(job, 'candidate.json')), candidate = JSON.parse(bytes);
  const result = plain(path.join(job, 'agent-result-' + token + '.json')), proof = JSON.parse(result);
  need(hash(bytes) === current.manifest_sha256 && candidate.key === key && candidate.commit === sha &&
    candidate.branch === branch && candidate.repository === run.repository.id &&
    candidate.claim?.id === run.executionId && equal(candidate.claim.ticket?.integrationRepair, repair) &&
    candidate.tasks?.length === 1 && candidate.tasks[0].address === node.address &&
    hash(result) === current.result_sha256 && proof.key === key && proof.token === token &&
    proof.manifest_sha256 === current.manifest_sha256 && proof.attempt === current.attempt &&
    proof.status === 'completed' && proof.passed === true, 'Missing a matching Tester pass for this repair commit');
  return {job, candidate};
}
