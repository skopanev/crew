// Recheck a recorded admission decision without creating a claim or a new receipt.
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {returnSettings} from './group-return.mjs';
import {hash, need, plain, verifyPins} from './group-repair.mjs';
import {admissionScope, confirmAdmission} from './admission-repair.mjs';
import {repairAttempts, repairEvidence, repairParentReady} from './repair-delivery.mjs';
import {taskRepositoryChoice} from './task-contract.mjs';
import {nodeAssignee, excludedNodeTag} from './joppa-nodes.mjs';
import {PARENT_DETAIL_FIELDS, requireCurrentParent} from './parent-state.mjs';
import {readJoppa, closeJoppaClients} from './joppa-api.mjs';

try {
  const args = process.argv.slice(2), mode = args.pop();
  const [file, task, revision, digest, snapshot] = args;
  need(mode === '--dry-run' && [4, 5].includes(args.length) && /^task:[A-Za-z0-9_-]+$/.test(task) &&
    /^[1-9][0-9]*$/.test(revision) && Number.isSafeInteger(Number(revision)) && /^[a-f0-9]{64}$/.test(digest),
  'Use repair:admission:check LANDER.json TASK REVISION DIGEST [ORIGINAL.json] --dry-run');
  const {config, lander, worker, landerHash, configHash, policy} = returnSettings(file);
  const read = (tool, query) => readJoppa(config.joppa.url, worker.tokenFile, tool,
    {...query, workspace: config.workspace}, {mcpCommand: config.joppa.mcpCommand});
  const lookup = address => read('joppa_objects', {address, fields: PARENT_DETAIL_FIELDS});
  const node = await lookup(task), data = node.document.data;
  need(node.address === task && node.kind === 'task' && node.historical === false && node.document.present &&
    node.current_revision === Number(revision) && !nodeAssignee(node) && data.delivery?.state === 'pending' &&
    data.delivery.admission_return?.digest === digest && !excludedNodeTag(node, config.joppa.excludeTags),
  'Expected the current unassigned admission return');
  requireCurrentParent(node);
  const {group} = repairEvidence(config, node);
  const parent = await lookup(node.document.parent);
  need(parent.address === node.document.parent && parent.historical === false && parent.document.present &&
    !nodeAssignee(parent) && repairParentReady(config, parent) && !excludedNodeTag(parent, config.joppa.excludeTags),
  'The acceptance parent is held or unavailable');
  const admission = group.admission, used = repairAttempts(config, node);
  need(admission.config === path.resolve(file) && used === admission.used && used < policy.maxAttempts,
    'The admission file or attempt budget changed');
  const original = snapshot === undefined ? undefined : plain(path.resolve(snapshot));
  const result = await confirmAdmission(config, node, group, read, original);
  const {plan} = result;
  need(result.landerHash === landerHash && Object.entries(plan.changes).every(([key, value]) => equal(data[key], value)),
    'The configuration or reviewed Task fields changed');
  const repo = taskRepositoryChoice(config, data, {required: true});
  need(lander.repositories.some(item => item.id === repo.id && item.path === repo.path && item.targetBranch === group.target),
    'The delivery repository or target changed');
  if (admission.sizeRejection || admission.reviewRejection) {
    const {requireAdmissionImport} = await import('./review-return.mjs');
    requireAdmissionImport(config, node, group);
  }
  await verifyPins(config, repo, group);
  need(hash(plain(admission.config)) === landerHash && hash(plain(lander.repair_budget)) === configHash,
    'The configuration changed during the check');
  console.log(JSON.stringify({dryRun: true, task, revision: node.current_revision, digest, receipt: group.receipt,
    originalLanderHash: plan.landerHash, landerHash, scopeHash: admissionScope(lander), configHash,
    moduleHash: admission.moduleHash, code: admission.code, head: data.delivery.head, base: group.base,
    replacement: admission.fix, used, limit: policy.maxAttempts, replay: 'matched'}, null, 2));
} catch (error) { console.error(error.message); process.exitCode = 2; }
finally { closeJoppaClients(); }
