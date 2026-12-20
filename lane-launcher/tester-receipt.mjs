// Validate a Task save at its recorded revision.
import {isDeepStrictEqual as equal} from 'node:util';
import {need, sha} from './host-pressure.mjs';

export const key64 = key => /^[a-f0-9]{64}$/.test(key);
export const tokenId = token => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(token);
export const canonical = v => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;

export function saved(receipt, workspace, address, index = 0) {
  const cmd = receipt.arguments.operations[index].command, row = receipt.result.results[index].object;
  need(receipt.result.results[index].command.op === 'save_object' && receipt.status === 'confirmed' && receipt.arguments.workspace === workspace &&
    receipt.arguments.operations.length === receipt.result.results.length && cmd.op === 'save_object' &&
    cmd.kind + ':' + cmd.id === address && row.address === address && Number.isSafeInteger(cmd.revision) &&
    cmd.revision > 0 && row.revision === cmd.revision + 1, 'different Tester receipt');
  return cmd;
}

export const digest = value => sha(JSON.stringify(canonical(value)));

export function confirmed(row, workspace, address, count, index = 0) {
  const cmd = saved(row, workspace, address, index);
  const {request_id, ...args} = row.arguments;
  need(request_id === 'tester-' + digest(args) && args.operations.length === count,
    'Different Tester request or operation count');
  return cmd;
}

export function checkedNote(row, index, target, id) {
  const note = row.arguments.operations[index].command, expected = {op: 'note', id, target};
  need(equal(row.result.results[index].command, expected) && typeof note.text === 'string' &&
    equal(note, {...expected, text: note.text}), 'Different Tester note');
  return note.text;
}
