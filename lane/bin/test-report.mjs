// Read the exact JUnit bytes that the gate receipt identifies.
import fs from 'node:fs';
import path from 'node:path';
import {SaxesParser} from 'saxes';
import {file, hash, object, repr, require, resolvePath, within} from './gate-files.mjs';

export const ENV = 'CREW_TEST_REPORT_DIR';
const placeholder = /\{((?:suite\.)?[A-Za-z_][A-Za-z0-9_-]*)\}/g;

export function config() {
  const text = process.env.test_report?.trim();
  if (!text) return null;
  const value = JSON.parse(text);
  require(object(value) && Object.keys(value).sort().join() === 'format,identity,path',
    'testReport needs exactly path, format and identity');
  require(typeof value.path === 'string' && !value.path.includes('\\') &&
    value.path.split('/').every(part => part && part !== '.' && part !== '..'),
  'testReport.path must be a relative path inside the report folder');
  require(value.format === 'junit', 'testReport.format must be junit');
  require(typeof value.identity === 'string' && value.identity.search(placeholder) >= 0 &&
    !/[{}]/.test(value.identity.replace(placeholder, '')),
  'testReport.identity needs {attribute} or {suite.attribute} placeholders only');
  return value;
}

export function begin(folder) {
  let settings;
  try { settings = config(); } catch (error) { return {error: error.message}; }
  if (!settings) return null;
  const directory = path.join(folder, 'test-report');
  fs.mkdirSync(directory);
  process.env[ENV] = directory;
  return {settings, directory};
}

export function finish(state, started) {
  if (!state) return null;
  if (state.error) return {error: 'invalid testReport config: ' + state.error};
  return collect(state.settings, state.directory, started);
}

// Retain only direct test cases, their nearest suite and the first direct failure.
function cases(bytes) {
  const parser = new SaxesParser({xmlns: true}), stack = [], rows = [];
  let root;
  parser.on('opentag', tag => {
    const {uri, local} = tag;
    const name = uri ? '{' + uri + '}' + local : tag.name;
    const attributes = Object.fromEntries(Object.values(tag.attributes).filter(attr => !attr.uri)
      .map(attr => [attr.name, attr.value]));
    const parent = stack.at(-1), node = {name};
    if (!parent) root = name;
    if (name === 'testsuite' && (!parent || parent.container)) {
      node.container = true;
      node.suite = attributes;
    } else if (!parent && name === 'testsuites') node.container = true;
    else if (parent?.container && name === 'testcase') {
      node.row = {attributes, suite: parent.suite};
      rows.push(node.row);
    } else if (parent?.row) {
      if (name === 'skipped') parent.row.skipped = true;
      if ((name === 'failure' || name === 'error') && !parent.row.failure) {
        node.failure = {name, message: attributes.message || '', text: ''};
        parent.row.failure = node.failure;
      }
    }
    if (parent?.failure) parent.nested = true;
    stack.push(node);
  });
  const text = value => {
    const node = stack.at(-1);
    if (node?.failure && !node.nested) node.failure.text += value;
  };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', () => stack.pop());
  try {
    const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le'
      : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf-8';
    parser.write(new TextDecoder(encoding, {fatal: true}).decode(bytes)).close();
  } catch (error) { throw new Error('report is not valid XML: ' + error.message); }
  require(['testsuite', 'testsuites'].includes(root), 'report root is ' + repr(root) + ', not testsuites or testsuite');
  require(rows.length, 'report has no testcase');
  return rows;
}

function result({attributes, failure, skipped}, name) {
  if (failure) {
    const message = [failure.message.trim(), failure.text.trim()].filter(Boolean).join('\n');
    return {outcome: 'fail', message: message || failure.name};
  }
  for (const [key, values] of [['status', ['run', 'notrun']], ['result', ['completed', 'skipped', 'suppressed']]]) {
    const value = attributes[key];
    if (value == null) continue;
    require(values.includes(value), 'testcase ' + repr(name) + ' has unsupported ' + key + '=' + repr(value));
    if (value !== values[0]) skipped = true;
  }
  return {outcome: skipped ? 'skip' : 'pass'};
}

export function parse(bytes, identity) {
  const seen = new Set();
  return cases(bytes).map(row => {
    const {attributes, suite} = row;
    const name = identity.replace(placeholder, (_, key) => {
      const source = key.startsWith('suite.') ? suite : attributes, attr = key.split('.').at(-1);
      const value = source && Object.hasOwn(source, attr) && source[attr].trim();
      require(value, 'testcase ' + repr(attributes.name) + ' has no ' + key + ' attribute for identity ' + repr(identity));
      return value;
    });
    require(!seen.has(name), 'ambiguous report: two testcases map to ' + repr(name));
    seen.add(name);
    const item = {test: name, ...result(row, name)};
    const filename = attributes.file || suite?.file;
    if (filename) item.file = filename;
    if (attributes.time != null) {
      const time = attributes.time.trim().replace(/(?<=\d)_(?=\d)/g, '');
      require(/^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|inf(?:inity)?|nan)$/i.test(time),
        'testcase ' + repr(name) + ' has invalid time ' + repr(attributes.time));
      if (Number.isFinite(Number(time)) && Number(time) >= 0) item.time = Number(time);
    }
    return item;
  });
}

export function collect(settings, directory, started) {
  const entry = {path: settings.path, format: settings.format, identity: settings.identity};
  const report = path.join(directory, settings.path);
  try {
    require(within(resolvePath(directory), resolvePath(report)), 'report path leaves the report folder');
    require(file(report), 'report is missing: ' + settings.path);
    const bytes = fs.readFileSync(report);
    require(bytes.some(c => c !== 32 && (c < 9 || c > 13)), 'report is empty');
    require(fs.statSync(report).mtimeMs >= Math.trunc(started) * 1000, 'report is stale: it is older than this gate run');
    entry.sha256 = hash(bytes);
    entry.results = parse(bytes, settings.identity);
  } catch (error) { entry.error = error.message; }
  return entry;
}
