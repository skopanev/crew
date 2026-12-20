import {currentContext} from './acceptance-identity.mjs';
import {sizeRepair} from './size-handoff.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {isDeepStrictEqual} from 'node:util';
import {quote, save} from './runtime.mjs';
import {api, batchRequest, claimTasks, sameContract, verifyRemoteDependencies, hasRecoveryCheckpoint} from './joppa-common.mjs';
import {parsePublication} from './requirement-state.mjs';
import {failTask} from './joppa-failure.mjs';
import {heldBy, released, contextLive} from './joppa-claims.mjs';
import {HOLDER_FIELDS} from './joppa-detail.mjs';
import {claimReads} from './dependencies.mjs';
import {saveNode, doneTaskStage, excludedNodeTag} from './joppa-nodes.mjs';
import {frozenBindings, packageBudget, coveredBy} from './test-bindings.mjs';
import {missingTestNodes} from './test-nodes.mjs';
import {recordPendingDelivery} from './pending-delivery.mjs';
import {finishRepairFailure} from './repair-outcome.mjs';
import {finishSourceGap} from './source-gap-outcome.mjs';
import {readBudgetStop, requeueOvertime} from './overtime-outcome.mjs';
import {overtimeTerminalFields} from './overtime-policy.mjs';
import {requeueRecoveryConflict} from './recovery-conflict.mjs';
import {confirmedOutcome, writeOutcome} from './outcome-write.mjs';
import {requireHostCurrent} from './requirement-current.mjs';
const require = (condition, message) => { if (!condition) throw new Error(message); };

export async function finishTask(run, stateFile, result, artifacts) {
  if (run.releaseConfirmed === true) return;
  require(result.code !== 0 || !sizeRepair(run), 'Size repairs can succeed only through the Tester handoff');
  require(!run.releaseRequest, 'PACKAGE_RELEASE_UNCONFIRMED: Tasks remain held for inspection');
  require(!run.recoveryNoteRequest, 'RECOVERY_NOTE_UNCONFIRMED: Task remains held for inspection');
  require(!hasRecoveryCheckpoint(run.recovery), 'RECOVERY_HANDOFF_UNCONFIRMED: Task remains held for inspection');
  if (!run.claim) return;
  // Check publication before replaying a saved failure or preparing a new one.
  const cause = readBudgetStop(run, result, artifacts);
  require(!result.publicationUncertain, 'Publication results remain unconfirmed. Verify publication before releasing the claim.');
  const persist = () => save(stateFile, run);
  const claims = claimTasks(run);
  const unclaimed = released;
  const owned = object => heldBy(run, object);
  if (run.sourceGapRequest) return finishSourceGap(run, result, artifacts, [], persist);
  if (result.code !== 0 && run.blockRequest)
    return failTask(run, stateFile, result, artifacts, {claims, objects: [], owned, persist});
  const read = (tool, args) => api(run.config, run.joppaWorker, tool, {workspace: run.workspace, ...args});
  const currentTasks = async (validate = false, allowReleased = false) => {
    const objects = [];
    const {object: currentNode, dependencies} = claimReads(read, claims);
    for (const claim of claims) {
      const object = await currentNode(claim.address);
      require(object.address === claim.address, 'Joppa returned a different Task for completion');
      require(owned(object) || allowReleased && !run.completionRequest && !run.blockRequest &&
        (object.archived || unclaimed(object) || object.document?.present === false),
        'Task holder changed; package outcome not written');
      if (validate) {
        verifyRemoteDependencies(object);
        const dependency = await dependencies(claim.address);
        require(dependency.ready, `TASK_REVIEW_REQUIRED: Unmet dependency ${dependency.blocker}; landed package remains held`);
        require(sameContract(object, claim, run.claim), 'Task contract changed during execution; package completion refused');
      }
      objects.push(object);
    }
    return objects;
  };
  const verifySavedContexts = async () => {
    const resets = [];
    const parents = new Map(claims.filter(claim => claim.parent).map(claim => [claim.parent.address, claim.parent]));
    const {object, dependencies} = claimReads(read, [...parents.values(), ...(run.claim.contexts ?? [])]);
    for (const context of parents.values()) {
      const parent = await object(context.address);
      require(contextLive(parent) && !excludedNodeTag(parent, run.config.joppa.excludeTags),
        'Task parent or context is excluded from publication');
      verifyRemoteDependencies(parent);
      require(parent.address === context.address && (await dependencies(context.address)).ready,
        'Task parent context needs review; completion refused');
      require(await currentContext(parent, context, run.claim, read), 'Task parent context changed during execution; package completion refused');
      if ((context.criterion || parent.kind === 'ac') && parent.document.data.lane_no_commit > 0)
        resets.push(saveNode(parent, {lane_no_commit: 0}, 'The lane published a checked commit for this criterion.'));
      else if (parent.kind === 'ac' && run.config.joppa.excludeTags?.length)
        resets.push(saveNode(parent, {tags: parent.document.data.tags ?? null}, 'Check the owning AC revision before publication.'));
    }
    for (const context of run.claim.contexts || []) {
      const parent = await object(context.address);
      require(contextLive(parent) && !excludedNodeTag(parent, run.config.joppa.excludeTags),
        'Task parent or context is excluded from publication');
      verifyRemoteDependencies(parent);
      require(parent.address === context.address &&
        (await dependencies(context.address)).ready &&
        await currentContext(parent, context, run.claim, read),
        `Package acceptance context changed during execution: ${context.address}; completion refused`);
    }
    return resets;
  };
  const saved = result.code === 0 && (run.pendingDeliveryRequest || run.completionRequest);
  const objects = saved ? [] : await currentTasks(result.code === 0, result.code !== 0);
  if (await requeueRecoveryConflict(run, stateFile, result, artifacts, objects)) return;
  if (await requeueOvertime(run, stateFile, result, artifacts, objects, cause)) return;
  if (await finishSourceGap(run, result, artifacts, objects, persist)) return;
  if (result.code !== 0 && run.repairDelivery && objects.some(object => object.document?.present === true))
    return finishRepairFailure(run, stateFile, result, objects, artifacts);
  if (result.code === 0) {
    if (!saved) await requireHostCurrent(run);
    else if (run.config.laneRuntime === 'host' && run.hostSnapshot)
      (await import('./host-snapshot.mjs')).verifyHostSnapshot(run);
    const report = ['landing.txt', 'verification.txt'].map(name => path.join(artifacts || '', name)).find(file => fs.existsSync(file));
    require(report, 'Checked publication evidence is missing; Task remains held');
    const evidence = fs.readFileSync(report, 'utf8');
    const {sha, target} = parsePublication(evidence);
    const expected = report.endsWith('verification.txt') || run.config.delivery === 'target' ? run.repository.targetBranch : run.deliveryBranch || `ticket-${run.executionId}`;
    require(sha && target === expected, 'Publication evidence does not match the configured delivery');
    const env = {...process.env, GIT_SSH_COMMAND: `ssh -F /dev/null -i ${quote(path.join(run.config.sshDir, 'id_ed25519'))} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${quote(path.join(run.config.sshDir, 'known_hosts'))}`};
    const remote = await new Promise((resolve, reject) => execFile('git', ['-C', run.repository.path, 'ls-remote', 'origin', `refs/heads/${target}`],
      {env, encoding: 'utf8', timeout: 120_000}, (error, output) => error ? reject(new Error('Cannot confirm published SHA')) : resolve(output.trim().split(/\s/)[0])));
    if (remote !== sha && remote &&
        expected === run.repository.targetBranch) {
      const git = args => new Promise((resolve, reject) => execFile('git', ['-C', run.repository.path, ...args],
        {env, encoding: 'utf8', timeout: 120_000}, error => error ? reject(new Error('Remote branch does not contain the checked SHA; Task remains held')) : resolve()));
      await git(['fetch', '--no-write-fetch-head', 'origin', remote]);
      await git(['merge-base', '--is-ancestor', sha, remote]);
    } else require(remote === sha, 'Remote branch does not confirm the checked SHA; Task remains held');
    const followups = path.join(artifacts, 'followups.txt');
    const findings = fs.existsSync(followups) ? fs.readFileSync(followups, 'utf8').trim() : '';
    const runId = path.basename(path.dirname(stateFile));
    const branch = run.config.delivery === 'branch' && report.endsWith('landing.txt');
    if (saved && await confirmedOutcome(run, read, result, sha, target, runId, branch)) {
      persist();
      return;
    }
    if (saved) await requireHostCurrent(run);
    const resets = await verifySavedContexts();
    const current = await currentTasks(true);
    const refresh = async () => ({resets: await verifySavedContexts(), objects: await currentTasks(true)});
    if (branch) {
      await recordPendingDelivery({run, objects: current, sha, branch: target, runId, persist, result, refresh, resets});
      return;
    }
    // Recompute the frozen test bindings and the missing (AC, test) nodes, also for a saved request.
    const schema = (await read('joppa_tree', {})).schema;
    const stages = current.map(object => doneTaskStage(run.config, schema, object));
    require(!run.completionRequest?.operations.some(({command}) => command.op === 'save_object' &&
      claims.some(claim => claim.address === `${command.kind}:${command.id}`) &&
      !Object.hasOwn(command.data || {}, 'stage')),
    'LEGACY_COMPLETION_REQUEST: saved completion has no stage; inspect its receipt before recovery. Request unchanged.');
    const bindings = frozenBindings(run, artifacts, current, coveredBy(run.config, schema.types));
    const nodes = bindings.rows.length ? await missingTestNodes(read, schema, bindings.rows) : [];
    require(nodes.length === 0, 'TEST_NODES_MISSING: Writer must prepare the Test nodes; a lane writes only its own Tasks.');
    packageBudget(current.length, resets.length);
    run.testBindings = {status: bindings.status, gaps: bindings.gaps, nodes: nodes.length};
    const bound = object => bindings.rows.filter(row => row.task === object.address)
      .map(({ac, check, test}) => ({ac, check, test}));
    // One save records the commit and done stage, then removes the assignee. Archive uses its saved revision.
    if (!run.completionRequest) {
      run.completionRequest = batchRequest(run, [...current.flatMap((object, index) => [
        saveNode(object, {...overtimeTerminalFields(run, object), assignee: undefined, commit: sha, stage: stages[index], ...(bound(object).length ? {test_bindings: bound(object)} : {})},
          `${evidence.trim()}\nTask: ${object.address}\nPackage Tasks: ${claims.map(claim => claim.address).join(', ')}\nRequired gates and independent review passed. Run: ${runId}${findings ? '\nNonblocking findings:\n' + findings : ''}`),
        {op: 'archive_object', target: object.address, revision: {$ref: `done${index}/saved_revision`}, reason: `Crew lane landed ${sha}.`}]),
        ...resets]);
      current.forEach((_, index) => { run.completionRequest.operations[index * 2].ref = `done${index}`; });
    }
    const operations = run.completionRequest.operations;
    require(isDeepStrictEqual(operations.slice(claims.length * 2).map(row => row.command), resets) &&
      operations.length === claims.length * 2 + resets.length && claims.every((claim, index) => {
      const [{command: save, ref}, {command: archive}] = operations.slice(index * 2, index * 2 + 2);
      return save.op === 'save_object' && `${save.kind}:${save.id}` === claim.address && save.data?.commit === sha &&
        save.data.stage === stages[index] &&
        isDeepStrictEqual(save.data.test_bindings, bound(current[index]).length ? bound(current[index]) : undefined) &&
        !save.data.assignee && typeof ref === 'string' && archive.op === 'archive_object' &&
        archive.target === claim.address && isDeepStrictEqual(archive.revision, {$ref: `${ref}/saved_revision`});
    }), 'Saved completion request does not name the checked SHA; inspect it before retrying');
    persist();
    // Save receipts carry the saved object. Archive receipts carry the command with the resolved revision.
    const receipt = await writeOutcome(run, 'completionRequest', persist, refresh);
    const sent = run.completionRequest.operations;
    require(Array.isArray(receipt?.results) && receipt.results.length === sent.length,
      'Joppa batch response is incomplete; Tasks remain held for inspection');
    claims.forEach((claim, index) => {
      const [saved, archived] = receipt.results.slice(index * 2, index * 2 + 2);
      const revision = saved.object?.revision;
      require(saved.command?.op === 'save_object' && saved.object?.address === claim.address && Number.isSafeInteger(revision) &&
        revision >= sent[index * 2].command.revision && archived.command?.op === 'archive_object' && !archived.object &&
        archived.command.target === claim.address && archived.command.revision === revision,
      'Joppa batch response does not map to the requested Task; inspect the saved request');
    });
    // An archived node keeps the commit and the stage sent in its saved request.
    result.tasks = [];
    for (const [index, claim] of claims.entries()) {
      const confirmed = await read('joppa_objects', {address: claim.address, fields: HOLDER_FIELDS});
      require(confirmed?.address === claim.address && (confirmed.archived || confirmed.document?.present === false),
        'Joppa did not confirm every Task completion at the checked SHA');
      result.tasks.push({address: claim.address, status: 'done', revision: confirmed.current_revision});
    }
    result.completed = true;
    if (run.testBindings) result.testBindings = run.testBindings;
  } else {
    await failTask(run, stateFile, result, artifacts,
      {claims, objects, currentTasks, verifySavedContexts, owned, unclaimed, persist});
  }
}
