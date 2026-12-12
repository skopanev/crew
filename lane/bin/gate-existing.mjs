import fs from 'node:fs';
import path from 'node:path';
import {atomic, checkPath, equal, file, git, object, repr, require, within} from './gate-files.mjs';
import {ticket} from './test-bindings.mjs';

export const shellJoin = args => args.map(arg =>
  /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\"'\"'") + "'").join(' ');

// Read POSIX quoting without executing the recorded command.
function split(command) {
  const args = [];
  let quote = '', word = '', started = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (!quote && /[ \t\r\n]/.test(c)) {
      if (started) args.push(word);
      started = false;
      word = '';
      continue;
    }
    started = true;
    if (c === quote) quote = '';
    else if (!quote && (c === '"' || c === "'")) quote = c;
    else if (c === '\\' && quote !== "'") {
      require(++i < command.length, 'No escaped character');
      if (quote && !['\\', '"'].includes(command[i])) word += '\\';
      word += command[i];
    } else word += c;
  }
  require(!quote, 'No closing quotation');
  if (started) args.push(word);
  return args;
}

export function acceptanceCheck(check) {
  require(object(check) && Object.keys(check).every(k => ['ac', 'argv', 'stdout'].includes(k)) &&
    typeof check.ac === 'string' && check.ac.trim(), 'acceptance check requires ac, argv and optional stdout');
  const {argv} = check;
  require(Array.isArray(argv) && argv.length && argv.every(arg => typeof arg === 'string' && !arg.includes('\0')) &&
    (!('stdout' in check) || typeof check.stdout === 'string'), 'invalid acceptance check arguments or stdout');
  const starts = (...args) => args.every((value, i) => argv[i] === value);
  let paths = [], outputRequired = false;
  if (argv.length >= 5 && starts('git', 'check-attr') && /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(argv[2]) && argv[3] === '--') {
    paths = argv.slice(4);
    outputRequired = true;
  } else if (starts('git', 'ls-files', '--')) {
    paths = argv.slice(3);
    outputRequired = true;
  } else if (starts('git', 'ls-files', '--error-unmatch', '--')) paths = argv.slice(4);
  else if (argv.length === 5 && starts('grep', '-Fq', '--') && argv[3] && !/[\n\r]/.test(argv[3])) paths = argv.slice(4);
  else if (argv.length === 3 && starts('test') && ['-e', '-f', '-d', '-s'].includes(argv[1])) paths = argv.slice(2);
  const detail = repr(check.ac) + ': ' + shellJoin(argv);
  require(paths.length, 'unsupported acceptance check for ' + detail);
  require(!outputRequired || 'stdout' in check, 'missing exact stdout for acceptance check ' + detail);
  const root = fs.realpathSync('.');
  for (const value of paths) {
    require(value && !path.isAbsolute(value) && within(root, checkPath(root, value)),
      'check path must stay inside this checkout: ' + value);
  }
  return check;
}

function reporterParts(test, task) {
  const {repository, reporter_name: reporter, body = ''} = test;
  let reporters = [...body.matchAll(/Reporter name:[ \t]*([^\r\n]+)/g)].map(match => match[1]);
  if (repository != null || reporter != null) {
    require(typeof repository === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(repository) &&
      typeof reporter === 'string' && reporter && [...reporter].length <= 400 && !/[\r\n]/.test(reporter),
    'invalid Test repository or reporter_name fields');
    const repos = [...body.matchAll(/^Repository: ([A-Za-z0-9][A-Za-z0-9._-]*)\. Reporter name:/gm)].map(match => match[1]);
    require((!reporters.length || equal(reporters, [reporter])) && (!repos.length || equal(repos, [repository])) &&
      (!task.repository || task.repository === repository), 'Test Reporter fields conflict with its body or repository');
    reporters = [reporter];
  }
  require(!reporters.length || (reporters.length === 1 && reporters[0].includes(' > ')),
    'existing-code verification needs one unambiguous Reporter name');
  return reporters.length ? reporters[0].split(' > ') : [];
}

function recordedFile(test, task) {
  require(object(test) && typeof test.command === 'string' && typeof test.title === 'string' && test.title.trim(),
    'existing-code verification needs a Test command and title');
  const parts = reporterParts(test, task), root = fs.realpathSync('.');
  let argv = split(test.command), cwd = root;
  if (argv[0] === 'cd') {
    require(argv.length >= 4 && argv[2] === '&&' && !path.isAbsolute(argv[1]),
      'existing-code verification supports only cd <directory> && <command>');
    cwd = checkPath(root, argv[1]);
    require(fs.statSync(cwd, {throwIfNoEntry: false})?.isDirectory() && within(root, cwd),
      'the Test command directory must stay inside this checkout');
    argv = argv.slice(3);
  }
  let raw = parts.length ? parts[0].trim() : argv.at(-1) || '';
  if (!parts.length && raw.startsWith(root + '/')) {
    raw = raw.slice(root.length + 1);
    cwd = root;
  }
  const name = [parts.length ? '' : path.relative(root, cwd), raw].join('/').split('/')
    .filter(part => part && part !== '.').join('/');
  const title = parts.length ? parts.at(-1).trim() : test.title;
  const target = checkPath(root, name);
  require(!path.isAbsolute(raw) && file(name) && within(root, target),
    'the Test command must end with a file inside this checkout');
  if (parts.length) require(argv.some(arg => checkPath(path.isAbsolute(arg) ? '/' : cwd, arg) === target),
    'Reporter file differs from the Test command');
  git('--literal-pathspecs', 'ls-files', '--error-unmatch', '--', name);
  require(title && git('show', 'HEAD:' + name).includes(title), 'recorded Test name is absent at HEAD: ' + title);
  return name;
}

export function existing(gates) {
  const artifacts = path.dirname(gates), input = ticket(artifacts), paths = new Set();
  for (const task of input.tasks?.length ? input.tasks : [input]) {
    require(Array.isArray(task.acceptanceTests) && task.acceptanceTests.length,
      'every Task needs recorded acceptanceTests for existing-code verification');
    for (const test of task.acceptanceTests) paths.add(recordedFile(test, task));
  }
  require(paths.size, 'existing-code verification needs Task test files');
  atomic(path.join(artifacts, 'ticket-checks.json'), [...paths], true);
  console.log('Verify existing code with ' + paths.size + ' recorded Task test file(s).');
}
