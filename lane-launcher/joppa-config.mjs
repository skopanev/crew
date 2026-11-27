import {urgentTag} from '../planning-joppa/urgent.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {command} from './runtime.mjs';
import {validateTestReport} from './test-results.mjs';
import {validateTaskFilter} from './task-filter.mjs';
import {validateTaskFields} from './task-contract.mjs';
import {validateClaimRetries} from './claim-retry.mjs';
import {validatePendingDelivery} from './pending-delivery.mjs';
import {repairSettings} from './repair-delivery.mjs';
import {selectionOrder} from './joppa-selection.mjs';
const require = (condition, message) => { if (!condition) throw new Error(message); };
const text = value => typeof value === 'string' && value.trim();
const here = path.dirname(fileURLToPath(import.meta.url));
const inside = (file, root) => file === root || file.startsWith(root + path.sep);

export function validateJoppa(config) {
  urgentTag(config);
  const joppa = config.joppa;
  require(joppa && text(joppa.url), 'Config needs joppa.url');
  validateTaskFilter(config);
  validateTaskFields(config);
  validateClaimRetries(config);
  validatePendingDelivery(config);
  repairSettings(config);
  selectionOrder(config);
  require(text(config.FAILED_TASK_STAGE) && config.FAILED_TASK_STAGE === config.FAILED_TASK_STAGE.trim() &&
    config.FAILED_TASK_STAGE !== 'done', 'Config needs FAILED_TASK_STAGE: a nonterminal native Task stage');
  const url = new URL(joppa.url);
  require((url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) &&
    !url.username && !url.password && !url.search && !url.hash, 'Joppa needs HTTPS or loopback HTTP without URL credentials');
  const sharedLogin = joppa.mcpCommand !== undefined;
  if (sharedLogin) require(Array.isArray(joppa.mcpCommand) && joppa.mcpCommand.length &&
    joppa.mcpCommand.every(arg => text(arg) && !arg.includes('\0')), 'Joppa mcpCommand needs an executable and arguments');
  require(Array.isArray(joppa.workers) && joppa.workers.length >= 1, 'Joppa needs an authenticated worker');
  if (sharedLogin) require(joppa.workers.length === 1, 'A shared Joppa login uses exactly one existing user actor');
  if (sharedLogin) require(config.delivery !== 'requirement',
    'Shared Joppa login currently supports target or branch delivery');
  const actors = new Set(), tokens = new Set();
  for (const worker of joppa.workers) {
    require(text(worker.actor) && !actors.has(worker.actor), 'Joppa worker actors must be distinct');
    if (sharedLogin) { actors.add(worker.actor); continue; }
    require(text(worker.tokenFile) && path.isAbsolute(worker.tokenFile), 'Joppa worker tokenFile must be absolute');
    const token = fs.realpathSync(worker.tokenFile);
    require(fs.statSync(token).isFile() && !tokens.has(token), 'Joppa worker token files must be distinct files');
    require((fs.statSync(token).mode & 0o077) === 0, 'Joppa token files must not grant group or other access');
    const mounted = [config.sourceRoot, path.resolve(here, '..'), config.stateDir,
      config.sshDir, ...(config.readOnlyRepos || []), ...(config.readWriteDirs || [])].filter(Boolean);
    require(!mounted.some(root => inside(token, fs.existsSync(root) ? fs.realpathSync(root) : root)),
      'Joppa token files must stay outside source, Crew, run, key and extra mount directories');
    actors.add(worker.actor); tokens.add(token);
  }
  require(joppa.coversReference == null || (text(joppa.coversReference) && joppa.coversReference === joppa.coversReference.trim() &&
    !['acceptance', 'acceptance_checks', 'test_bindings', 'projects', 'assignee', 'commit'].includes(joppa.coversReference)),
  'joppa.coversReference must name one Task reference field other than a reserved data field');
  require(!config.tags?.length && !config.preferTags?.length, 'Joppa selects configured repositories, not tags');
  require(Array.isArray(config.repositories) && config.repositories.length, 'Config needs repositories');
  require(text(config.sourceRoot) && path.isAbsolute(config.sourceRoot), 'Config needs absolute sourceRoot');
  const root = fs.realpathSync(config.sourceRoot), ids = new Set(), paths = new Set();
  for (const repo of config.repositories) {
    require(text(repo.id) && !ids.has(repo.id), 'Repository IDs must be distinct');
    require(text(repo.path) && path.isAbsolute(repo.path), 'Repository paths must be absolute');
    const folder = fs.realpathSync(repo.path);
    require(inside(folder, root) && !paths.has(folder) && fs.statSync(path.join(folder, '.git')).isDirectory(),
      'Each repository needs a distinct canonical Git directory inside sourceRoot');
    require(text(repo.targetBranch) && repo.targetBranch !== 'HEAD' && !repo.targetBranch.startsWith('-'), 'Repository needs targetBranch');
    command('git', ['check-ref-format', `refs/heads/${repo.targetBranch}`]);
    require(text(repo.cbmProject), 'Repository needs cbmProject');
    require(!Object.hasOwn(repo, 'modules'), 'Replace modules[].paths with repositories[].paths');
    repo.paths ??= ['.'];
    require(Array.isArray(repo.paths) && repo.paths.length, 'Repository paths must be a nonempty list');
    for (const scope of repo.paths) {
      require(text(scope) && !path.isAbsolute(scope) && !scope.split(/[\\/]/).includes('..') &&
        inside(path.resolve(folder, scope), folder), 'Writable paths must stay inside their repository');
      require(inside(fs.realpathSync(path.resolve(folder, scope)), folder), 'Writable symlinks must stay inside their repository');
    }
    require(Array.isArray(repo.gateCommands) && repo.gateCommands.length && repo.gateCommands.every(text), 'Repository needs gateCommands');
    require(repo.reviewCommands == null || Array.isArray(repo.reviewCommands) && repo.reviewCommands.length && repo.reviewCommands.every(text),
      'Repository reviewCommands must be a nonempty array of check commands');
    if (['branch', 'requirement'].includes(config.delivery)) {
      const review = repo.reviewCommands ?? config.reviewCommands;
      require(Array.isArray(review) && review.length && review.every(text),
        'Branch and Requirement delivery need explicit reviewCommands for lint and focused tests');
    }
    require(repo.gateTimeoutSeconds == null || (Number.isSafeInteger(repo.gateTimeoutSeconds) && repo.gateTimeoutSeconds > 0),
      'Repository gateTimeoutSeconds must be a positive integer');
    require(repo.coderTimeoutSeconds == null || (Number.isSafeInteger(repo.coderTimeoutSeconds) && repo.coderTimeoutSeconds > 0),
      'Repository coderTimeoutSeconds must be a positive integer');
    require(Array.isArray(repo.testCommand) && repo.testCommand.length && repo.testCommand.every(text), 'Repository needs testCommand');
    require(repo.repairBaseline == null || typeof repo.repairBaseline === 'boolean', 'repairBaseline must be a boolean');
    require(repo.preflight === null || (text(repo.preflight) && !path.isAbsolute(repo.preflight) &&
      inside(path.resolve(folder, repo.preflight), folder)), 'Repository needs preflight: relative executable path or null');
    if (repo.afterLand != null) {
      require(text(repo.afterLand) && (path.isAbsolute(repo.afterLand) ||
        inside(path.resolve(folder, repo.afterLand), folder)), 'afterLand must be an absolute or repository-relative executable');
      const hook = fs.realpathSync(path.resolve(folder, repo.afterLand));
      require((path.isAbsolute(repo.afterLand) || inside(hook, folder)) && fs.statSync(hook).isFile(),
        'A relative afterLand must stay inside its repository');
      fs.accessSync(hook, fs.constants.X_OK);
    }
    if (repo.testReport != null) validateTestReport(repo.testReport);
    ids.add(repo.id); paths.add(folder);
  }
  require(['branch', 'target', 'requirement'].includes(config.delivery), 'delivery must be branch, target or requirement');
  if (config.delivery === 'requirement' && !sharedLogin) {
    const reader = joppa.readerTokenFile;
    require(text(reader) && path.isAbsolute(reader) && fs.statSync(reader).isFile() &&
      (fs.statSync(reader).mode & 0o077) === 0, 'Requirement delivery needs a private read-only joppa.readerTokenFile');
    require(!tokens.has(fs.realpathSync(reader)), 'The Joppa reader must not use a worker mutation token');
  }
  require(text(config.worktreeRoot) && path.isAbsolute(config.worktreeRoot) &&
    inside(path.resolve(config.worktreeRoot), root) && path.resolve(config.worktreeRoot) !== root,
    'worktreeRoot must be a directory inside sourceRoot');
  require(!paths.has(path.resolve(config.worktreeRoot)), 'worktreeRoot must not replace a canonical repository');
  if (fs.existsSync(config.worktreeRoot)) require(fs.realpathSync(config.worktreeRoot) === path.resolve(config.worktreeRoot), 'worktreeRoot must not be a symlink');
}
