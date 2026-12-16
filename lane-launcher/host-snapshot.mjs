import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {api} from './joppa-common.mjs';
import {requireHostCurrent} from './requirement-current.mjs';
import {workflowTreeDigest} from './workflow-config.mjs';

const need = (ok, text) => { if (!ok) throw new Error('HOST_SNAPSHOT: ' + text); };
const hash = data => createHash('sha256').update(data).digest('hex');
const inside = (root, file) => file.startsWith(root + path.sep);
function files(root) {
  return fs.readdirSync(root, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
    const file = path.join(root, entry.name);
    need(!entry.isSymbolicLink(), 'snapshot contains a symbolic link');
    if (entry.isDirectory()) return files(file);
    need(entry.isFile(), 'snapshot contains a special file');
    return [file];
  });
}
export async function captureHostSnapshots(run, {control, read}) {
  if (!run.config.host.snapshotModule) return null;
  const name = run.config.host.snapshotModule, workflow = run.workflow;
  need(typeof name === 'string' && !path.isAbsolute(name) && !name.split('/').some(part => ['', '.', '..'].includes(part)),
    'snapshotModule must be relative to the pinned workflow');
  const module = fs.realpathSync(path.join(workflow.root, name));
  need(inside(workflow.root, module) && workflowTreeDigest(workflow.root) === workflow.treeDigest,
    'snapshot producer leaves its pinned workflow');
  const reader = read ?? ((tool, args) => api(run.config, run.joppaWorker, tool, {workspace: run.workspace, ...args}));
  const safeRead = (tool, args) => {
    need(['joppa_objects', 'joppa_tree'].includes(tool), 'snapshot producer can only read');
    return reader(tool, args);
  };
  await requireHostCurrent(run, safeRead);
  const root = path.join(control, 'joppa-snapshot');
  fs.mkdirSync(root, {mode: 0o700});
  const producer = await import(pathToFileURL(module).href);
  need(typeof producer.captureHostSnapshot === 'function', 'snapshot producer export is missing');
  await producer.captureHostSnapshot({run: structuredClone(run), root, read: safeRead, promptRules: run.config.prompt_rules});
  const saved = files(root).map(file => ({path: path.relative(root, file), sha256: hash(fs.readFileSync(file))}));
  need(saved.length > 0, 'snapshot producer wrote no files');
  await requireHostCurrent(run, safeRead);
  need(workflowTreeDigest(workflow.root) === workflow.treeDigest, 'snapshot producer changed during capture');
  const manifest = path.join(control, 'joppa-snapshot.json');
  const record = {schema: 1, claim: hash(JSON.stringify(run.claim)), root, files: saved,
    tasks: run.claim.tasks, contexts: run.claim.contexts, module, workflow: workflow.treeDigest};
  fs.writeFileSync(manifest, JSON.stringify(record), {flag: 'wx', mode: 0o600});
  return {root, manifest, sha256: hash(fs.readFileSync(manifest)), claim: record.claim};
}
export function verifyHostSnapshot(run) {
  const snapshot = run.hostSnapshot;
  need(snapshot && hash(fs.readFileSync(snapshot.manifest)) === snapshot.sha256 &&
    snapshot.claim === hash(JSON.stringify(run.claim)), 'snapshot differs from its trusted claim');
  const record = JSON.parse(fs.readFileSync(snapshot.manifest, 'utf8'));
  need(record.root === snapshot.root && record.claim === snapshot.claim, 'snapshot manifest identity changed');
  need(fs.realpathSync(snapshot.root) === snapshot.root, 'snapshot root changed');
  const actual = files(snapshot.root).map(file => ({path: path.relative(snapshot.root, file), sha256: hash(fs.readFileSync(file))}));
  need(JSON.stringify(actual) === JSON.stringify(record.files), 'snapshot files changed');
}
