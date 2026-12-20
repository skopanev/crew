// A release never executes the old workflow. Only the dispatcher can select a new claim.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {isDeepStrictEqual as equal} from 'node:util';
import {bytes, need, sha} from './host-pressure.mjs';
import {defaultHooks} from './hooks-config.mjs';
import {supportsOvertimeRecovery, workflowDigest} from './workflow-config.mjs';

const settings = 'lane/hooks/claude-settings.json';
export function trustedHooks(config, run) {
  const expected = bytes(defaultHooks);
  const old = run.config.hooks;
  need(old === path.join(run.engine.root, settings) && run.engine.root === run.config.engine &&
    config.hooks === defaultHooks && bytes(old).equals(expected), 'untrusted hook settings');
  for (const [root, commit] of [[run.engine.root, run.engine.commit], [config.engine, null]]) {
    need(path.isAbsolute(root) && fs.realpathSync(root) === root, 'invalid engine root');
    const git = (...args) => execFileSync('git', ['--no-optional-locks', '--no-replace-objects', '-C', root, ...args],
      {timeout: 30000, stdio: ['ignore', 'pipe', 'pipe']});
    const head = git('rev-parse', '--verify', 'HEAD^{commit}').toString().trim();
    need((commit === null || head === commit) && git('show', head + ':' + settings).equals(expected) &&
      bytes(path.join(root, settings)).equals(expected), 'engine hook settings changed');
  }
  return sha(expected);
}

// Only the new queue can use a changed workflow. No saved publication decision carries over.
export function requeuePolicy(config, run) {
  const prior = run.config;
  const repo = config.repositories.find(item => item.id === run.repositoryId);
  const fixed = ['workspace', 'id', 'stateDir', 'worktreeRoot', 'sourceRoot', 'sharedLockDir', 'sshDir',
    'infrastructureHoldTag', 'taskFields', 'dispatchGate', 'preLaunch', 'deferredOutcome', 'gateCommands'];
  need([config, prior].every(c => c.laneRuntime === 'host' && c.lanes === 'headless' && c.launchLanes === true &&
    c.delivery === 'branch' && c.discardFailedWorktree === true && c.joppa.workers.some(w => equal(w, run.joppaWorker))) &&
    fixed.every(key => equal(config[key], prior[key])) && prior.joppa.url === config.joppa.url &&
    equal(prior.joppa.mcpCommand, config.joppa.mcpCommand) &&
    config.workspace === run.workspace && config.workflow === run.workflow.source && supportsOvertimeRecovery(config.workflow) &&
    repo && equal(prior.repositories.find(item => item.id === run.repositoryId), run.repository) &&
    equal(repo.paths || ['.'], run.claim.ticket.paths), 'requeue authority or lane configuration changed');
  // Sync hints affect the next checkout only. Keep the delivery and gate policy exact.
  const comparable = ({syncDependencies, syncRefs, ...rest}) => rest;
  need(equal(comparable(repo), comparable(run.repository)), 'repository or delivery policy changed');
  return {hooks: trustedHooks(config, run), workflow: workflowDigest(config.workflow)};
}
