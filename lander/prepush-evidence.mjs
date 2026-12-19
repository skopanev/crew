// Verify the original gate and the terminal run before and after claim recovery.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {recordedPrepushProof} from './prepush-failure.mjs';
import {cachedPrepush} from './candidate-policy.mjs';
import {hash, need, plain} from '../lane-launcher/group-repair.mjs';
import {claimed, marker, saveCommand} from '../planning-joppa/planning-claims.mjs';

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

// Only a completed recovery can use release.json in place of a publication.
export function evidence(source, run, {released = false} = {}) {
  need(/^\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d-[a-f0-9]{8}$/.test(run), 'Use the full native run name');
  const sums = {};
  const bytes = filename => {
    const data = plain(filename);
    sums[filename] = hash(data);
    return data;
  };
  const config = released ? source : JSON.parse(bytes(source)), folder = path.join(config.runs_folder, run);
  const target = path.join(folder, 'artifacts');
  const read = name => JSON.parse(bytes(path.join(target, name + '.json')));
  const state = read('lander'), input = read('input'), hold = read('parent-hold');
  const result = read('result'), output = read('operations'), claim = read('claim');
  const outcome = JSON.parse(bytes(path.join(folder, 'outcome.json')));
  const journal = bytes(path.join(folder, 'journal.jsonl')).toString().trim().split('\n').map(JSON.parse);
  const [, build, publish] = journal;
  need(outcome.outcome === 'failed' && outcome.run_id === run.split('-').at(-1) &&
    outcome.error?.node === 'clean_failure' && outcome.error.signal === 'CLEANED' &&
    equal(journal.map(row => [row.node, row.signal, row.next]), [
      ['prepare', 'PREPARED', 'build'], ['build', 'REPORT', 'publish'], ['publish', 'BLOCKED', 'complete_ac'],
      ['complete_ac', 'BLOCKED', 'clean_failure'], ['clean_failure', 'CLEANED', '__exit_fail__']]) &&
    build.message === 'PREPUSH_FAILED' && publish.message === 'An owning AC is excluded from work' &&
    result.reason === publish.message && result.status === 'blocked' && result.claim_released === released &&
    result.needs_recovery === !released && !result.release_pending && hold.run === run &&
    output.outcome?.status === 'blocked' && output.outcome.reason_code === 'PREPUSH_FAILED' && equal(output.operations, []),
  'Expected a terminal prepush failure blocked by an owning AC');
  need(!fs.readdirSync(target).some(name => !(released && name === 'release.json') && /^(publication|release|push-|landing\.)/.test(name)) &&
    !fs.readdirSync(folder).some(name => name.startsWith('push-')), 'Publication or release may have started');
  const repo = config.repositories.find(item => item.id === state.repository);
  const {checked, pins, base} = state, proof = checked?.prepushFailure;
  need(repo && repo.targetBranch === state.target && state.pending === 'PREPUSH_FAILED' &&
    !state.landed && !state.hookProof && !state.landed_at && !state.rebuilds && !fs.existsSync(state.checkout) &&
    equal(state.accepted, []) && equal(state.deferred, []) && equal(state.failed, {}) &&
    state.fullCheckCount === 1 && equal(state.fullCheckHistory, [checked]) && checked.passed === false &&
    !checked.skipped && !checked.tolerated && proof && pins.length > 0 && pins.length <= 50 &&
    new Set(pins.map(pin => pin.head)).size === pins.length &&
    equal(cachedPrepush(repo, base, pins.map(pin => pin.head)), proof), 'Missing the original zero-landing refusal');
  const gate = verifyPrepush(target, state, repo, pins);
  need(input.workspace === config.workspace && claim.server === config.url && claim.tool === 'joppa_batch' &&
    claim.arguments.workspace === config.workspace && !claim.revisions &&
    claim.arguments.operations.length === pins.length && Object.keys(claimed(claim)).length === pins.length &&
    new Set(pins.map(pin => pin.address)).size === pins.length &&
    equal(hold.tasks, input.items.map(item => item.address)) && hold.tasks.length === pins.length,
  'The claim, assignment and parent hold differ');
  const owner = marker(target), revisions = {};
  const operations = claim.arguments.operations.map(({command}, index) => {
    const saved = claim.result.results[index].object, address = 'task:' + command.id;
    const item = input.items.find(row => row.address === address), data = item?.document.data;
    const pin = pins.find(row => row.address === address);
    need(command.kind === 'task' && equal(command.data, {assignee: owner}) && saved.address === address &&
      Number.isSafeInteger(saved.revision) && saved.revision > 1 && saved.revision === command.revision + 1 &&
      item?.kind === 'task' && item.current_revision === saved.revision && data.assignee === owner &&
      data.repository === repo.id && pin && data.delivery?.state === 'pending' &&
      data.delivery.branch === pin.branch && data.delivery.head === pin.head && data.commit === pin.head &&
      data.delivery.target === state.target, 'Invalid original claim or delivery: ' + address);
    revisions[address] = saved.revision;
    return {command: saveCommand({address, kind: 'task', current_revision: saved.revision}, null,
      'Release this stopped batch after a verified prepush refusal.')};
  });
  need(equal(revisions, input.claim_revisions), 'The assignment revisions differ from the claim');
  if (released) {
    const release = read('release'), request = release.arguments?.request_id;
    const rows = release.result?.results;
    need(/^[a-f0-9]{64}$/.test(result.prepush_recovery) && result.release_pending === false &&
      result.acceptance_verified === false && !Object.hasOwn(result, 'reason_code') &&
      release.status === 'confirmed' && !release.retain_claim && !release.error && release.tool === 'joppa_batch' && release.server === config.url &&
      /^crew-planning-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(request) &&
      request !== claim.arguments.request_id && equal(release.arguments, {workspace: config.workspace, operations, request_id: request}) &&
      Array.isArray(rows) && rows.length === operations.length && rows.every(({command, object, position}, i) =>
        command?.op === 'save_object' && object?.address === 'task:' + operations[i].command.id &&
        object.revision === operations[i].command.revision + 1 && Number.isSafeInteger(position) &&
        position > claim.result.results[i].position && (!i || position > rows[i - 1].position)) &&
      equal(result.item_revisions, Object.fromEntries(rows.map(({object}) => [object.address, object.revision]))),
    'Expected the confirmed assignee-only release for the original prepush batch');
    return {state, input, result, gate, release, recovery: {request, digest: result.prepush_recovery, evidenceHash: hash(JSON.stringify(sums))}};
  }
  return {config, target, repo, state, claim, result, operations, owner, revisions,
    digest: hash(JSON.stringify({sums, operations}))};
}
