// The coordinator calls this instead of retrying an ambiguous transfer. Never call it from a worker.
import fs from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {ownsFileLock} from '../planning-joppa/file-lock.mjs';
import {api, sameContract} from './joppa-common.mjs';
import {nodeAssignee, nodeStage} from './joppa-nodes.mjs';
import {releaseTasks, current} from './claim-guard.mjs';
import {ownedLaneClaims} from './terminal-claims.mjs';
import {PARENT_DETAIL_FIELDS} from './parent-state.mjs';
import {repairAttempts, repairCandidate, repairSettings, terminalTester} from './repair-delivery.mjs';
import {digest, key64, tokenId} from './tester-receipt.mjs';
import {bytes, directory} from './host-pressure.mjs';
import {save} from './runtime.mjs';
import {checkLaunch, refusalEvidence, need} from './refusal-evidence.mjs';

const active = new Set();
const reason = 'Release the stopped lane after a confirmed refusal. Keep the parent hold and the repair limit.';

async function readClaim(run, allowReleased) {
  const {claim, config, repairDelivery: repair} = run, [task] = claim.tasks;
  const read = (address, fields) => api(config, run.joppaWorker, 'joppa_objects',
    {workspace: run.workspace, address, fields});
  const node = await read(task.address, [...PARENT_DETAIL_FIELDS, 'parent_hash', 'parent_hash_current']);
  const parent = await read(task.parent.address, PARENT_DETAIL_FIELDS);
  const policy = repairSettings(config), data = node.document.data;
  const held = nodeAssignee(node) === claim.assignee && node.current_revision === task.revision;
  const released = nodeAssignee(node) == null && node.current_revision === task.revision + 1;
  need(current(node) && current(parent) && node.address === task.address && (held || allowReleased && released) &&
    node.document.parent === task.parent.address && parent.address === task.parent.address &&
    parent.address.startsWith('ac:') && task.parent.criterion === true && !nodeAssignee(parent) &&
    parent.current_revision >= task.parent.revision && task.parent.parent === parent.document.parent &&
    node.parent_changed === false && parent.parent_changed === false && key64(parent.contract_hash) &&
    task.parent.contract_hash === parent.contract_hash && node.parent_hash === parent.contract_hash &&
    node.parent_hash_current === parent.contract_hash && key64(node.contract_hash) && sameContract(node, task, claim),
  'Claim, revision or parent contract changed');
  const tag = config.infrastructureHoldTag ?? policy.exhaustedTag;
  need(config.joppa.excludeTags.includes(tag) && Array.isArray(parent.document.data.tags) &&
    parent.document.data.tags.includes(tag) && nodeStage(parent) === policy.parentStage &&
    [config.joppa.filter.data.stage].flat().includes(nodeStage(node)) &&
    (data.tester == null || terminalTester(data.tester)) &&
    data.repository === run.repository.id && data.delivery.branch === repair.branch &&
    data.delivery.head === repair.head && data.commit === repair.head && data.delivery.target === repair.target &&
    repairCandidate(config, node) && repairAttempts(config, node) === policy.maxAttempts &&
    data[policy.attemptField].head === repair.head, 'Missing the parent hold or exhausted repair');
  const owned = await ownedLaneClaims(run);
  need(held ? owned.length === 1 && owned[0].address === task.address && owned[0].current_revision === task.revision
    : !owned.length, 'Unexpected claim set');
  const pin = digest({parent: parent.document, task: {...data, assignee: null}, hash: node.contract_hash});
  return {node, parent, pin, released};
}

function verifyReceipt(run, receipt, parentRevision) {
  const [ac, task] = receipt.results;
  need(receipt.results.length === 2 && ac.command.op === 'save_object' && task.command.op === 'save_object' &&
    ac.object.address === run.claim.tasks[0].parent.address && ac.object.revision === parentRevision &&
    task.object.address === run.task && task.object.revision === run.claim.tasks[0].revision + 1,
  'Unconfirmed release receipt');
}

export async function reconcileDeclined({stateFile, stateDir, serviceRoot, serviceLock, readRefusal}) {
  const dir = directory(path.dirname(stateFile));
  need(path.basename(stateFile) === 'launch.json' && path.dirname(dir) === path.join(directory(stateDir), 'runs') &&
    !(fs.statSync(dir).mode & 0o077) && !active.has(stateFile), 'Missing exclusive launch ownership');
  active.add(stateFile);
  try {
    let snapshot = bytes(stateFile);
    const run = JSON.parse(snapshot);
    const exclusive = () => {
      need(ownsFileLock(serviceLock, path.join(directory(serviceRoot), 'service.lock')) &&
        bytes(stateFile).equals(snapshot), 'Coordinator lock or launch changed');
    };
    exclusive();
    need(run.config.stateDir === stateDir, 'Wrong dispatcher');
    const evidence = refusalEvidence(run, dir, readRefusal);
    const verify = () => {
      need(equal(evidence, refusalEvidence(run, dir, readRefusal)), 'Refusal evidence changed');
      exclusive();
    };
    const persist = () => {
      verify();
      save(stateFile, run);
      for (const file of [stateFile, dir]) {
        const fd = fs.openSync(file, 'r');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      }
      snapshot = Buffer.from(JSON.stringify(run, null, 2) + '\n');
      exclusive();
    };
    const {refusal: saved, releaseRequest, ...input} = run;
    if (saved?.state === 'confirmed') {
      need(equal(saved.evidence, evidence) && saved.request === digest(run.releaseRequest) &&
        run.releaseConfirmed === true && run.deferredOutcome?.state === 'declined' &&
        run.result?.handoffPending === false && run.result.released === true && run.result.requeued === false &&
        saved.outcome === digest(run.result), 'Invalid terminal record');
      verifyReceipt(run, saved.receipt, saved.parentRevision);
      verify();
      return run.result;
    }
    checkLaunch(run, dir);
    need(saved ? saved.state === 'pending' && equal(saved.evidence, evidence) &&
      saved.launch === digest(input) && tokenId(releaseRequest?.request_id) && saved.request === digest(releaseRequest)
      : !run.releaseRequest, 'Unrelated release request');
    const before = await readClaim(run, Boolean(saved));
    const {parent, pin} = before;
    need(!saved || saved.pin === pin && saved.parentRevision === parent.current_revision, 'Release input changed');
    // Reconstruct only the original CAS revision. A free Task alone cannot prove our write.
    const expected = {...before.node, current_revision: run.claim.tasks[0].revision};
    const receipt = await releaseTasks(run, () => {
      // Do not publish a terminal state until receipt and full readback agree.
      if (run.releaseConfirmed) return;
      if (saved) return verify();
      run.refusal = {state: 'pending', evidence, pin, launch: digest(input), parentRevision: parent.current_revision,
        request: digest(run.releaseRequest)};
      persist();
    }, [expected], reason, 'HANDOFF_PENDING', {parent, retry: run.releaseRequest});
    verifyReceipt(run, receipt, parent.current_revision);
    const after = await readClaim(run, true);
    need(after.released && after.pin === pin && after.parent.current_revision === parent.current_revision,
      'The released Task or its parent changed');
    run.releaseResults = [{address: run.task, status: 'released', revision: after.node.current_revision}];
    run.deferredOutcome = {state: 'declined', id: evidence.id};
    run.result = {...run.result, status: 'failed', code: 2, reasonCode: 'HANDOFF_DECLINED',
      error: reason, released: true, held: false, requeued: false, completed: false, pendingDelivery: false,
      handedOff: false, handoffPending: false, tasks: run.releaseResults};
    run.refusal = {...run.refusal, state: 'confirmed', receipt, outcome: digest(run.result)};
    persist();
    return run.result;
  } finally { active.delete(stateFile); }
}
