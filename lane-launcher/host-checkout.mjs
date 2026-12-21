import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {repositoryGit} from './publication-guard.mjs';
import {checkoutPath, laneGit} from './retained-checkout.mjs';

const need = (ok, text) => { if (!ok) throw new Error('HOST_CHECKOUT: ' + text); };
const hash = data => createHash('sha256').update(data).digest('hex');
const metadata = file => {
  const stat = fs.lstatSync(file);
  need(stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync(file) === file, 'directory identity is invalid');
  return {dev: stat.dev, ino: stat.ino};
};
export async function prepareHostCheckout(run, directory, {reuseHead, ownedCheckout} = {}) {
  need(!run.pressureContinuation, 'Archived claims cannot prepare a checkout');
  need(run.config.laneRuntime === 'host' && run.claim?.claimed === true && run.claim.status === 'in_progress',
    'a confirmed host claim is required');
  const checkout = checkoutPath(run), root = fs.realpathSync(run.config.worktreeRoot);
  need(path.dirname(checkout) === root, 'checkout leaves its configured root');
  if (!fs.existsSync(checkout)) fs.mkdirSync(checkout, {mode: 0o700});
  else need(ownedCheckout || reuseHead, 'preexisting checkout has no current ownership proof');
  const identity = metadata(checkout);
  if (ownedCheckout) need(ownedCheckout === identity.dev + ':' + identity.ino, 'checkout ownership changed');
  if (fs.readdirSync(checkout).length) {
    need(reuseHead && laneGit(checkout)('rev-parse', 'HEAD') === reuseHead, 'preexisting checkout needs verified reuse');
    return null;
  }
  const source = fs.realpathSync(run.repository.path);
  need(source !== checkout, 'source and checkout must differ');
  const origin = await repositoryGit(run.config, run.repository, ['remote', 'get-url', 'origin']);
  await repositoryGit(run.config, run.repository,
    ['-c', 'core.hooksPath=/dev/null', 'clone', '--no-local', '--no-checkout', '--', source, checkout]);
  const repository = {...run.repository, path: checkout};
  await repositoryGit(run.config, repository, ['remote', 'set-url', 'origin', origin]);
  const dotGit = path.join(checkout, '.git'), git = laneGit(checkout);
  const proof = {schema: 1, executionId: run.executionId, checkout, source, ...identity,
    git: metadata(dotGit), head: git('rev-parse', 'HEAD'), origin: hash(origin),
    config: hash(fs.readFileSync(path.join(dotGit, 'config')))};
  const file = path.join(fs.realpathSync(directory), 'host-checkout.json');
  fs.writeFileSync(file, JSON.stringify(proof), {flag: 'wx', mode: 0o600});
  run.hostCheckout = {file, sha256: hash(fs.readFileSync(file)), checkout, dev: identity.dev, ino: identity.ino};
  return file;
}
export function verifyHostCheckout(file, checkout, executionId) {
  need(path.isAbsolute(file) && fs.realpathSync(file) === file && fs.lstatSync(file).isFile() &&
    (fs.statSync(file).mode & 0o077) === 0 && !file.startsWith(checkout + path.sep), 'proof must be trusted and private');
  const proof = JSON.parse(fs.readFileSync(file, 'utf8'));
  need(proof.schema === 1 && proof.checkout === checkout && proof.executionId === executionId,
    'proof belongs to another execution');
  const current = metadata(checkout), dotGit = path.join(checkout, '.git'), gitIdentity = metadata(dotGit);
  need(current.dev === proof.dev && current.ino === proof.ino && gitIdentity.dev === proof.git.dev &&
    gitIdentity.ino === proof.git.ino, 'clone identity changed');
  const git = laneGit(checkout);
  need(git('rev-parse', 'HEAD') === proof.head && hash(git('remote', 'get-url', 'origin')) === proof.origin &&
    hash(fs.readFileSync(path.join(dotGit, 'config'))) === proof.config, 'clone changed before workflow setup');
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 5) throw new Error('Use host:checkout PROOF CHECKOUT EXECUTION_ID');
    verifyHostCheckout(...process.argv.slice(2));
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}
