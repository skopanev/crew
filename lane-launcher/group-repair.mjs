import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {repositoryGit} from './publication-guard.mjs';

export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const need = (condition, message) => {
  if (!condition) throw Object.assign(new Error('GROUP_RETURN: ' + message), {code: 'CANDIDATE_INVALID'});
};
export const plain = file => {
  need(fs.realpathSync(file) === file && fs.lstatSync(file).isFile(), 'Expected a regular evidence file');
  return fs.readFileSync(file);
};

export async function verifyPins(config, repo, group) {
  const names = [group.target, ...group.pins.map(pin => pin.branch)];
  need(new Set(names).size === names.length && names.every(name => typeof name === 'string' &&
    name.length && !/[\s*?\[\]\\]/.test(name)), 'Ambiguous or shared delivery branch');
  const refs = names.map(name => 'refs/heads/' + name);
  const output = await repositoryGit(config, repo, ['ls-remote', '--refs', 'origin', ...refs]);
  const expected = [group.base, ...group.pins.map(pin => pin.head)];
  need(isDeepStrictEqual(output.split('\n').sort(), refs.map((ref, i) => expected[i] + '\t' + ref).sort()),
    'Target or participating branch changed');
}
