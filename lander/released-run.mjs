// Bind the original claim, confirmed release, and new held revision before a late refusal.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {marker} from '../planning-joppa/planning-claims.mjs';
import {hash, plain} from '../lane-launcher/group-repair.mjs';
import {require as need} from '../planning-joppa/common.mjs';
import {repairSettings, checkRepairAttempt, terminalTester, repairContract} from '../lane-launcher/repair-delivery.mjs';
import {repairBudget} from './repair-budget.mjs';
import {branchReturn} from './branch-return.mjs';

export function releasedRun(config, run, address) {
  need(/^\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d-[a-f0-9]{8}$/.test(run) &&
    /^task:[A-Za-z0-9_-]+$/.test(address) && path.isAbsolute(config.runs_folder), 'Expected a native run and Task address');
  const folder = path.join(config.runs_folder, run), root = path.join(folder, 'artifacts');
  const sums = {};
  const bytes = file => {
    need(file.startsWith(folder + '/') && file === path.resolve(file), 'A path leaves the original run');
    const data = plain(file), key = path.relative(folder, file), sha = hash(data);
    need(!Object.hasOwn(sums, key) || sums[key] === sha, 'Evidence changed while reading');
    sums[key] = sha;
    return data;
  };
  const read = name => JSON.parse(bytes(path.join(root, name + '.json')));
  const state = read('lander'), input = read('input'), claim = read('claim'), result = read('result');
  const output = read('operations'), publication = read('publication');
  const outcome = JSON.parse(bytes(path.join(folder, 'outcome.json')));
  const journal = bytes(path.join(folder, 'journal.jsonl')).toString().trim().split('\n').map(JSON.parse);
  const reason = 'GATE_INCOMPLETE';
  need(outcome.outcome === 'failed' && outcome.run_id === run.slice(-8) && outcome.error?.node === 'clean_failure' &&
    outcome.error.signal === 'CLEANED' && same(journal.map(row => [row.node, row.signal, row.next]), [
      ['prepare','PREPARED','build'], ['build','REPORT','publish'], ['publish','BLOCKED','complete_ac'],
      ['complete_ac','BLOCKED','clean_failure'], ['clean_failure','CLEANED','__exit_fail__']]) &&
    journal[1].message === reason && output.outcome.status === 'blocked' && output.outcome.reason_code === reason &&
    result.status === 'blocked' && result.reason_code === reason && result.claim_released === true &&
    result.acceptance_verified === false && result.needs_recovery === false && result.release_pending === false &&
    state.pending === reason && !state.landed && !state.landed_at && !state.hookProof && state.rebuilds === 0 &&
    same(state.accepted, []) && same(state.deferred, []) && !Object.hasOwn(state.failed, address) &&
    !fs.existsSync(state.checkout) && ![folder, root].some(dir => fs.readdirSync(dir).some(name =>
      /^(push-|landing\.|release\.|verification\.|exchange\.)/.test(name))),
  'Expected a completed, released incomplete gate without a landing');
  const repo = config.repositories.find(r => r.id === state.repository);
  need(repo && repo.targetBranch === state.target && input.workspace === config.workspace &&
    [claim, publication].every(r => r.server === config.url && r.tool === 'joppa_batch' && r.status === 'confirmed' &&
      !r.error && !r.retain_claim && r.arguments.workspace === config.workspace && r.arguments.request_id &&
      r.result.results.length === r.arguments.operations.length) &&
    claim.arguments.request_id !== publication.arguments.request_id, 'Unconfirmed claim or release');
  const one = rows => { need(rows.length === 1, 'Expected exactly one matching record'); return rows[0]; };
  const item = one(input.items.filter(row => row.address === address));
  const pin = one(state.pins.filter(row => row.address === address));
  const {head, branch} = pin, data = item.document.data;
  need(item.kind === 'task' && item.document.present && data.assignee === marker(root) &&
    state.pins.filter(row => row.head === head || row.branch === branch).length === 1 &&
    data.repository === repo.id && data.delivery?.state === 'pending' && data.delivery.head === head &&
    data.delivery.branch === branch && data.delivery.target === state.target && data.commit === head &&
    data.stage === config.selection.data.stage && !data.tags?.includes('hold'), 'Original Task or branch mismatch');
  const claimed = input.claim_revisions[address], released = result.item_revisions[address];
  const saved = (record, revision, patch) => {
    const {command, reply} = one(record.arguments.operations.map(({command}, i) =>
      ({command, reply: record.result.results[i]})).filter(({command: c}) => c.kind === 'task' && 'task:' + c.id === address));
    need(command.op === 'save_object' && command.revision === revision - 1 && same(command.data, patch) &&
      reply.command.op === command.op && reply.object.address === address && reply.object.revision === revision &&
      Number.isSafeInteger(reply.position), 'The receipt does not prove a change of assignee alone');
    return reply.position;
  };
  const id = 'lander-' + run.slice(-8) + '-' + hash(address).slice(0, 12);
  const note = one(output.operations.filter(row => row.command.target === address)).command;
  need(Number.isSafeInteger(claimed) && claimed === item.current_revision && released === claimed + 1 &&
    saved(claim, claimed, {assignee: data.assignee}) < saved(publication, released, {assignee: null}) &&
    note.op === 'note' && note.id === id && note.text.startsWith(reason + '.') &&
    publication.arguments.operations.some(({command}, i) => same(command, note) &&
      same(publication.result.results[i].command, {op: 'note', id, target: address})),
  'The published refusal or revision chain is missing');
  return {folder, root, state, run, bytes, sums, pin, repo, item, released};
}

export function heldReturn(config, source, live, revision, dispatcher) {
  const {item, released, pin} = source, old = item.document.data, data = live.document.data;
  const policy = repairSettings(dispatcher), budget = repairBudget(config);
  const failed = config.vars.FAILED_DATA;
  need(policy && budget && budget.field === policy.attemptField && budget.max_attempts === policy.maxAttempts &&
    config.retain_failed_delivery === true && policy.runsFolder === config.runs_folder &&
    policy.evidenceFolders.includes(config.retained_runs_folder) && config.exclude_tags.includes(policy.redTag) &&
    dispatcher.joppa.excludeTags.includes('hold') && config.exclude_tags.includes('hold') &&
    policy.redTag !== 'hold' && (same(failed, {stage: policy.parentStage}) ||
      same(failed, {...policy.redData, tags: [policy.redTag], stage: policy.parentStage})) &&
    Object.keys(policy.redData).every(key => key === 'hold') && failed.stage !== old.stage,
  'The shared failure patch or budget is not safe for a held repair');
  need(live.address === pin.address && live.kind === 'task' && live.historical === false &&
    live.document.present === true && !live.archived && Number.isSafeInteger(revision) &&
    revision === released + 1 && live.current_revision === revision && live.document.revision === revision &&
    data.assignee == null && !data.hold && data.tags?.includes('hold') && !data.tags.includes(policy.redTag) &&
    !data.tags.includes(policy.exhaustedTag) && (!data.tester || terminalTester(data.tester)) &&
    same({...data, assignee: old.assignee, tags: old.tags}, old) &&
    same(data.tags, [...(old.tags || []), 'hold']) && repairContract(live, policy) === repairContract(item, policy),
  'Expected the next unassigned revision with only a hold added');
  checkRepairAttempt(dispatcher, live);
  return branchReturn(live, revision, 'BRANCH_GATE_FAIL', config, failed);
}
