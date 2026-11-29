// Parse publication evidence and resolve the repository of a Task.
import {taskRepositoryChoice} from './task-contract.mjs';

export const require = (condition, message) => {
  if (!condition) throw Object.assign(new Error(message), {code: 'CANDIDATE_INVALID'});
};
export const text = value => typeof value === 'string' && value.trim();
export const validAddress = value => Boolean(text(value)) && value === value.trim() && value.includes(':') &&
  !/[\0-\x1f\x7f\s]/.test(value) && value.split(':').every(Boolean);
const validBranch = value => Boolean(text(value)) && value === value.trim() && value !== 'HEAD' &&
  !value.startsWith('refs/') && !value.startsWith('-') && !value.startsWith('/') && !value.endsWith('/') &&
  !value.endsWith('.') && !value.endsWith('.lock') && !value.includes('..') && !value.includes('//') &&
  !value.includes('@{') && !/[\0-\x20\x7f~^:?*[\\]/.test(value) &&
  !value.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'));

export function parsePublication(evidence, commit) {
  require(typeof evidence === 'string' && evidence.trim(), 'Publication evidence is missing');
  const shaLines = [...evidence.matchAll(/^(Landed SHA|Verified existing SHA):(.*)$/gm)];
  const targetLines = [...evidence.matchAll(/^Target:(.*)$/gm)];
  require(shaLines.length === 1 && targetLines.length === 1, 'Publication evidence is missing or ambiguous');
  const [, label, rawSha] = shaLines[0];
  const [, rawTarget] = targetLines[0];
  const shaMatch = /^[ \t]+([0-9a-f]{40}|[0-9a-f]{64})$/.exec(rawSha);
  const targetMatch = /^[ \t]+(\S+)$/.exec(rawTarget);
  require(shaMatch && targetMatch && validBranch(targetMatch[1]), 'Publication evidence SHA or Target is invalid');
  require(commit === undefined || commit === null || commit === shaMatch[1],
    'Task commit differs from its publication evidence');
  return {
    sha: shaMatch[1],
    target: targetMatch[1],
    kind: label === 'Landed SHA' ? 'landed' : 'verified',
    verified: label === 'Verified existing SHA',
  };
}

// The same repository resolver as selection and claim. Another repository gives null when expected is set.
export function taskRepository(value, types, expected, config) {
  require(types[value.kind]?.role === 'task', `Object is not a Task: ${value.address}`);
  let repo;
  try { repo = taskRepositoryChoice(config, value.document.data); }
  catch (error) { throw new Error(`Task needs an unambiguous repository: ${value.address}: ${error.message}`); }
  if (expected && repo?.id !== expected) return null;
  require(repo, `Task needs an unambiguous repository: ${value.address}`);
  return repo.id;
}
