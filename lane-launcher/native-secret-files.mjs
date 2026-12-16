import fs from 'node:fs';
import path from 'node:path';

const need = (ok, text) => { if (!ok) throw new Error('HOST_SECRET_FILES: ' + text); };
const inside = (root, file) => file === root || file.startsWith(root + path.sep);
export function secretFileMapping(host = {}) {
  const mapping = host.trustedSecretFiles ?? {};
  need(mapping && typeof mapping === 'object' && !Array.isArray(mapping), 'configure a file variable map');
  for (const [name, target] of Object.entries(mapping)) {
    need(/^[A-Z][A-Z0-9_]*_FILE$/.test(name) &&
      !/^(HOST_|MEDULLA_|LANE_|CODEX_|CLAUDE_|AGY_|BROKER_|GIT_|LD_|DYLD_|PYTHON|LAUNCH_|REQUIREMENT_|SOURCE_|TOOLING_)/.test(name),
    'file variables cannot replace engine or harness settings');
    need(typeof target === 'string' && path.posix.isAbsolute(target) && path.posix.normalize(target) === target &&
      !/[\0\r\n:]/.test(target), 'each mapping must name an absolute manifest target');
  }
  need(new Set(Object.values(mapping)).size === Object.keys(mapping).length, 'manifest targets must be distinct');
  return mapping;
}
// The existing manifest validator supplies mount arguments. Only mapped paths enter the trusted parent.
export function nativeSecretFiles(config, secrets, args) {
  const mapping = secretFileMapping(config.host);
  if (!args.length && !Object.keys(mapping).length) return {environment: {}, root: null};
  need(args.length % 2 === 0 && args.length === Object.keys(mapping).length * 2, 'every manifest row needs one configured mapping');
  need(typeof secrets?.dir === 'string' && path.isAbsolute(secrets.dir), 'a private secret directory is required');
  const root = fs.realpathSync(secrets.dir);
  const stat = fs.lstatSync(root);
  need(root === secrets.dir && stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0,
    'the secret directory must be private and owned');
  const environment = {};
  for (let index = 0; index < args.length; index += 2) {
    need(args[index] === '--mount-file', 'only validated file rows are supported');
    const parts = args[index + 1].split(':');
    need(parts.length === 2, 'invalid manifest path pair');
    const [file, target] = parts;
    const name = Object.keys(mapping).find(key => mapping[key] === target);
    need(name && !Object.hasOwn(environment, name) && inside(root, file) && fs.realpathSync(file) === file,
      'unmapped, repeated or external secret file');
    const item = fs.lstatSync(file);
    need(item.isFile() && !item.isSymbolicLink() && item.nlink === 1 && item.uid === process.getuid() &&
      (item.mode & 0o777) === 0o600, 'secret files must be owned plain files with mode 0600 and one name');
    environment[name] = file;
  }
  return {environment, root};
}
export function checkSecretRoots(secrets, roots) {
  if (!secrets?.root) return;
  for (const folder of roots) {
    const root = fs.realpathSync(folder);
    need(!inside(root, secrets.root) && !inside(secrets.root, root), 'secret directory overlaps an agent-readable root');
  }
}
