import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {require, resolvePath} from './common.mjs';
import {readFileWithoutSymlinks} from './file-lock.mjs';
import {readAttachment as attachment} from './attachment-documents.mjs';

export const TOOL = {name: 'read_file', description: 'Read a granted UTF-8 file. Follow next_offset for the rest. No file writes.',
  annotations: {readOnlyHint: true, destructiveHint: false},
  inputSchema: {type: 'object', properties: {path: {type: 'string'}, offset: {type: 'integer', minimum: 0},
    length: {type: 'integer', minimum: 1, maximum: 100000}}, required: ['path'], additionalProperties: false}};
export const CONTEXT_TOOL = {name: 'read_context',
  description: "Find this role's instructions, contracts, frozen input and feedback files. Read these before evidence.",
  annotations: {readOnlyHint: true, destructiveHint: false}, inputSchema: {type: 'object', properties: {}, additionalProperties: false}};
export const ATTACHMENT_TOOL = {...TOOL, name: 'read_attachment',
  description: 'Read Source attachment text at source:<id>/<file name>. Follow next_offset. sha256 covers the original file bytes.'};

function argumentsFor(args, tool) {
  require(args && typeof args === 'object' && !Array.isArray(args) &&
    Object.keys(args).every(key => ['path', 'offset', 'length'].includes(key)) && typeof args.path === 'string',
  `Use path, offset and length for ${tool}`);
  const {offset = 0, length = 20000} = args;
  require(Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(length) && length >= 1 && length <= 100000,
    'Use offset >= 0 and length 1..100000');
  return {offset, length};
}

function page(value, offset, length) {
  const characters = Array.from(value.text), end = Math.min(offset + length, characters.length);
  return {...value, text: characters.slice(offset, end).join(''), offset,
    next_offset: end < characters.length ? end : null, total_chars: characters.length};
}

export async function readAttachment(api, workspace, args) {
  const {offset, length} = argumentsFor(args, 'read_attachment');
  return page(await attachment(api, {workspace}, args.path), offset, length);
}

export class Files {
  constructor(env = process.env) {
    const names = JSON.parse(env.CREW_READER_FILES ?? '[]'), roots = JSON.parse(env.CREW_READER_ROOTS ?? '[]');
    const absolute = values => Array.isArray(values) && values.every(value => typeof value === 'string' && path.isAbsolute(value));
    require(absolute(names), 'CREW_READER_FILES must list absolute file paths');
    require(absolute(roots), 'CREW_READER_ROOTS must list absolute directory paths');
    this.paths = new Set(names.map(resolvePath));
    this.roots = roots.map(root => fs.realpathSync(root));
    require(this.roots.every(root => fs.statSync(root).isDirectory()), 'Reader roots must be directories');
    this.profile = env.CREW_READER_PROFILE ?? '';
  }

  async read(args) {
    const {offset, length} = argumentsFor(args, 'read_file'), resolved = resolvePath(args.path);
    const inside = root => { const relative = path.relative(root, resolved); return relative !== '..' &&
      !relative.startsWith('../') && !path.isAbsolute(relative); };
    require(path.isAbsolute(args.path) && (this.paths.has(resolved) || this.roots.some(inside)),
      "The file is outside this agent's granted files");
    let raw;
    try { raw = await readFileWithoutSymlinks(resolved); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return {path: resolved, status: 'absent', text: '', offset, next_offset: null, total_chars: 0};
    }
    const text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(raw);
    return page({path: resolvePath(args.path), text, sha256: createHash('sha256').update(raw).digest('hex')}, offset, length);
  }

  context(args, workspace) {
    require(args && typeof args === 'object' && !Array.isArray(args) && !Object.keys(args).length, 'read_context takes an empty object');
    return {workspace, profile: this.profile, files: [...this.paths].filter(filename =>
      fs.statSync(filename, {throwIfNoEntry: false})?.isFile()).sort(), roots: this.roots};
  }
}
