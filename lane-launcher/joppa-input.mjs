import fs from 'node:fs';
import path from 'node:path';
import {contractDigest, executionId} from './joppa-common.mjs';
import {liveRunDirectories} from './runtime.mjs';
import {taskContract, taskBody, taskRepositoryChoice} from './task-contract.mjs';
import {overtimeRecoveryInput} from './overtime-recovery.mjs';
import {interruptedRecoveryInput} from './interrupted-work.mjs';
import {readyBranchInput} from './ready-branches.mjs';
const require = (condition, message) => { if (!condition) throw new Error(message); };
const text = value => typeof value === 'string' && value.trim();

export function packageInput(run, inputs) {
  if (inputs.length === 1) return {...inputs[0].ticket, id: run.executionId};
  require(!inputs.some(input => input.ticket.readyBranch), 'READY_BRANCH_INVALID: a ready branch must run as one Task');
  require(!inputs.some(input => input.ticket.overtimeRecovery), 'Saved source recovery must run as one Task');
  const tasks = inputs.map(input => input.ticket);
  return {id: run.executionId, address: run.requirement, title: `${run.requirement}: ${inputs[0].repo.id}`,
    source: 'joppa', requirement: run.requirement, repository: inputs[0].repo.id,
    paths: [...new Set(tasks.flatMap(task => task.paths))],
    tasks, executionOrder: tasks.map(task => task.address),
    ...(tasks.every(task => task.repair) ? {repair: {tests: [...new Set(tasks.flatMap(task => task.repair.tests))]}} : {}),
    body: ['Execute these Tasks in the listed order in one checkout. Keep each Task within its own contract and writable roots.',
      'Run one workflow, required gates, independent review, and landing for the complete package.',
      'Report each Task address, result, and check evidence in coder-report.txt. Review every Task before landing.',
      ...tasks.map((task, index) => `Task ${index + 1}: ${task.address}\nWritable roots: ${JSON.stringify(task.paths)}\n${task.body}`)].join('\n\n'),
    acceptance: tasks.map(task => `${task.address}\n${task.acceptance}`).join('\n\n')};
}

export const formatContexts = contexts => (contexts || []).map(item => `${item.address}=${item.digest}`).join(',');

function repairInput(data) {
  if (data.repair === undefined) return {};
  const tests = data.repair?.tests;
  require(Array.isArray(tests) && tests.length > 0 && tests.every(file => text(file) &&
    !file.startsWith('/') && !file.startsWith('-') && !/[\\\0\r\n]/.test(file) &&
    !file.split('/').some(part => !part || part === '..' || part === '.')),
  'REPAIR_INVALID: data.repair.tests needs repository-relative test file paths');
  return {repair: {tests: [...new Set(tests)]}};
}

export function saveRecovery(stateDir, runId, checkpoint) {
  const dir = path.join(path.resolve(stateDir), 'runs', runId);
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  const file = path.join(dir, 'recovery-checkpoint.json'), temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({at: new Date().toISOString(), ...checkpoint}), {mode: 0o600});
  fs.renameSync(temp, file);
}

export function latestRecovery(config, object, digest = contractDigest(object), contexts = object.contexts) {
  if (!config?.stateDir || object.document?.parent && (!Array.isArray(contexts) || !contexts.length)) return null;
  const expectedContexts = Array.isArray(contexts) ? formatContexts(contexts) : '';
  const candidates = [];
  for (const dir of liveRunDirectories(config.stateDir)) {
    const file = path.join(dir, 'recovery-checkpoint.json');
    if (!fs.lstatSync(file, {throwIfNoEntry: false})?.isFile()) continue;
    let fields;
    try { fields = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (fields.task !== object.address || fields.digest !== digest || (fields.node ?? 'implement_code') !== 'implement_code') continue;
    if (!/^refs\/heads\/recovery\/[A-Za-z0-9._-]+$/.test(fields.ref || '') ||
        fields.ref.includes('..') || fields.ref.endsWith('.lock') || fields.ref.endsWith('/')) continue;
    if (!/^[0-9a-f]{40,64}$/.test(fields.sha || '') || !/^[0-9a-f]{40,64}$/.test(fields.tree || '') ||
        !/^[0-9a-f]{40,64}$/.test(fields.base || '') || fields.sha === fields.base) continue;
    candidates.push({...fields, node: 'implement_code', run: fields.runId ?? fields.run ?? path.basename(dir), at: fields.at || ''});
  }
  candidates.sort((a, b) => String(a.at).localeCompare(String(b.at)) || String(a.run).localeCompare(String(b.run)));
  const recovery = candidates.at(-1) || null;
  require(!recovery || !expectedContexts || recovery.contexts === expectedContexts,
    'RECOVERY_CONTEXT_CHANGED: Checkpoint acceptance context changed; Task remains held');
  return recovery;
}

// Rendered check lines of one Task: structured data.checks, or the Checks section of an inline contract.
export function taskChecks(data) {
  if (Array.isArray(data?.checks)) return data.checks.filter(text);
  const body = taskBody(data);
  const inline = typeof body === 'string' ? body.split(/\r?\nChecks:\r?\n/)[1] : undefined;
  if (inline !== undefined) return inline.split(/\r?\n/).filter(text);
  if (data?.checks == null && Array.isArray(data?.acceptance_checks)) {
    return data.acceptance_checks.map(row => row?.check).filter(text);
  }
  return [];
}

// Criterion checks that the lane must bind to verified tests: [{ac, check}]. A bare AC ID reads as the parent type.
// Each row must name the Task parent or a covered criterion, and one of the Task checks. Otherwise a row could
// create a test node under an unrelated criterion that no claim guards.
export function testAcceptance(object, covers = []) {
  // Joppa reserves data.acceptance for process commands. The planner writes data.acceptance_checks.
  const rows = object.document?.data?.acceptance_checks;
  if (rows === undefined || rows === null) return null;
  const parent = String(object.document.parent || ''), kind = parent.slice(0, parent.indexOf(':'));
  require(Array.isArray(rows) && rows.every(row => row && text(row.ac) && text(row.check)),
    `BINDING_INVALID: ${object.address} data.acceptance_checks needs [{ac, check}]`);
  const checks = new Set(taskChecks(object.document.data)), scope = new Set([parent, ...covers]);
  const result = [];
  for (const row of rows) {
    const item = {ac: row.ac.includes(':') ? row.ac : `${kind}:${row.ac}`, check: row.check};
    require(scope.has(item.ac), `BINDING_INVALID: ${object.address} acceptance names ${item.ac}, ` +
      'which is neither its parent nor a covered criterion');
    require(checks.has(item.check), `BINDING_INVALID: ${object.address} acceptance check is not a Task check: ${item.check}`);
    if (!result.some(other => other.ac === item.ac && other.check === item.check)) result.push(item);
  }
  return result;
}

export function taskInput(config, object, contexts = object.contexts, covers = []) {
  require(object.document?.present === true && object.historical === false, 'Joppa Task is absent or historical');
  const data = object.document.data;
  const contract = taskContract(data);
  // Selection, claim and delivery share this resolver. An unknown or several possible repositories stop here.
  const repo = taskRepositoryChoice(config, data);
  require(repo, 'Task repository is not configured or not unique');
  const readyBranch = readyBranchInput(config, object.address, repo);
  const repair = repairInput(data);
  const paths = repo.paths || ['.'];
  const recovery = readyBranch || config.discardFailedWorktree === true ? null : latestRecovery(config, object, contractDigest(object), contexts);
  const interrupted = interruptedRecoveryInput(config, object, contexts, repo);
  require(!readyBranch || !interrupted?.admission, 'A ready branch conflicts with reserved work');
  const overtimeRecovery = readyBranch ? null : interrupted ||
    overtimeRecoveryInput(config, object, contexts, repo);
  return {repo, ticket: {id: executionId(object.address), address: object.address, item_id: object.item_id, title: data.title,
    body: contract, paths,
    repository: repo.id, revision: object.current_revision, source: 'joppa',
    parent: object.document.parent, links: object.document.links, annotations: object.annotations || {}, acceptance: contract,
    ...(Array.isArray(data.implements) ? {implements: data.implements} : {}),
    ...(Array.isArray(data.critic_advice) ? {critic_advice: data.critic_advice} : {}),
    ...(repo.repairBaseline === true ? repair : {}),
    ...(testAcceptance(object, covers) ? {testAcceptance: testAcceptance(object, covers)} : {}),
    ...(object.remote_links?.length ? {remote_links: object.remote_links} : {}),
    ...(readyBranch ? {readyBranch} : {}),
    ...(overtimeRecovery ? {overtimeRecovery} : {}),
    ...(recovery ? {recovery: {...recovery,
      instruction: `Resume from checkpoint ${recovery.sha} on ${recovery.ref} (base ${recovery.base}). The checkout already contains this checkpoint. Do not reapply an older recovery patch. Check existing changes against the Task contract. Keep changes within writable roots ${JSON.stringify(paths)}. Complete only the remaining work.`}} : {})}};
}
