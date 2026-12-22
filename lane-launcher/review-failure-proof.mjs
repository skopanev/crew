// A failed process alone does not establish an incomplete panel.
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {hash, plain} from './interrupted-proof.mjs';

export const need = (condition, message) => { if (!condition) throw new Error('REVIEW_RECOVERY: ' + message); };
const lines = bytes => bytes.toString().trim().split(/\r?\n/).map(line => JSON.parse(line));
const safeName = name => typeof name === 'string' && /^[a-zA-Z0-9_-]+$/.test(name);

function failedSeat(row, read) {
  need(row.ok === false && row.signal == null, 'ambiguous seat outcome');
  if (row.reason === 'timeout' && row.timed_out === true) return 'timeout';
  need(row.reason === 'rc' && row.rc === 2 && row.timed_out === false && safeName(row.harness) &&
    Number.isSafeInteger(row.attempts) && row.attempts > 0 && row.attempts <= 100 &&
    /^HOST_EXEC: broker selected another executable\r?$/m.test(row.message), 'unconfirmed host failure');
  const folder = 'input-' + String(row.index).padStart(4, '0');
  need(row.log === folder + '/', 'wrong seat log');
  for (let i = 1; i <= row.attempts; i++) {
    const bytes = read(folder + '/attempt-' + i + '-' + row.harness + '.txt');
    need(/^\[err\] HOST_EXEC: broker selected another executable\r?$/m.test(bytes.toString()),
      'missing host failure in seat attempt');
  }
  return 'host';
}

// Store digests and counts only. Never copy a prompt, verdict, credential or binding into the next claim.
export function reviewFailureProof(run, artifacts) {
  const root = path.dirname(artifacts), files = {};
  need(path.dirname(root) === run.runFolder && path.basename(artifacts) === 'artifacts', 'wrong artifact root');
  const read = name => {
    const bytes = plain(path.join(root, name));
    files[name] = hash(bytes);
    return bytes;
  };
  const origin = JSON.parse(read('artifacts/origin.json'));
  need(origin.node === 'expert_review_synthesis' && origin.signal === '__failed__' &&
    /\bREVIEW_INCOMPLETE:/.test(origin.message), 'missing review failure');
  const journal = lines(read('journal.jsonl'));
  if (journal.at(-1)?.node === 'notify_failure') journal.pop();
  const [implement, prepare, panel, synthesis] = journal.slice(-4);
  need(implement?.node === 'implement_code' && implement.signal === 'OK' && implement.rc === 0 &&
    prepare.node === 'prepare_review' && prepare.signal === 'SNAPSHOT' && prepare.rc === 0 &&
    panel.node === 'expert_review' && panel.signal === '__failed__' && Number.isSafeInteger(panel.step) &&
    synthesis.node === origin.node && synthesis.signal === origin.signal && synthesis.rc !== 0 &&
    Number.isSafeInteger(synthesis.rc) && synthesis.message === origin.message &&
    [implement, prepare, panel].every((row, i) => row.next === journal.at(i - 3).node && row.step === panel.step + i - 2) &&
    synthesis.step === panel.step + 1, 'incomplete review sequence');
  const dir = 'steps/' + String(panel.step).padStart(3, '0') + '-expert_review/';
  need(panel.log_dir === dir.slice(0, -1), 'wrong review step');
  const inputs = JSON.parse(read(dir + 'inputs.json')), rows = lines(read(dir + 'manifest.jsonl'));
  need(Array.isArray(inputs) && inputs.length > 0 && inputs.length === rows.length &&
    inputs.length === panel.inputs_total && panel.min_success === inputs.length &&
    new Set(rows.map(row => row.index)).size === rows.length &&
    new Set(inputs.map(input => input.slug)).size === inputs.length, 'incomplete reviewer list');
  const failures = [];
  for (const row of rows) {
    need(Number.isSafeInteger(row.index) && row.index > 0 && row.index <= inputs.length &&
      equal(row.input, inputs[row.index - 1]) && safeName(row.slug) && row.input.slug === row.slug,
    'seat identity changed');
    if (row.ok === true && row.rc === 0 && row.timed_out === false && row.reason === 'ok') continue;
    failures.push(failedSeat(row, name => read(dir + name)));
  }
  need(failures.length > 0 && panel.inputs_ok === rows.length - failures.length, 'no verified failed seat');
  const exchange = JSON.parse(read('artifacts/exchange.json')), {head, tree} = exchange.candidate;
  const [claim] = run.claim.tasks;
  need(exchange.implement_code?.signal === 'OK' &&
    equal(exchange.tasks, [{address: claim.address, revision: claim.revision}]) &&
    equal(read('artifacts/reviewed-tree.txt').toString().trim().split(/\s+/), [tree, head]),
  'reviewed snapshot changed');
  return {head, tree, panel: {seats: rows.length, failures, digest: hash(JSON.stringify(files))}};
}
