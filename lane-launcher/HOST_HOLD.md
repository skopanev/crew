# Stop host attempts during pressure

This protocol applies only to a native workflow with one claimed Task.
Add the following line at the top level of the pinned workflow.

```yaml
# crew-host-hold: 1
```

The launcher records the claim in its private control directory.
The host supervisor must already use the configured shared lock directory.
The markers are `host-pressure` and `host-pressure.fd`.
This protocol does not create, clear or change either marker.

The worker checks the shared directory again after the claim and before checkout preparation.
If a marker is present, the worker verifies the Task holder and contract.
It clears only the assignee and checks that the Task is available again.
An uncertain marker or release requires inspection. Neither path increments a failure or repair counter.
After the native workflow starts, the hold rules below protect any work already in progress.

## Workflow integration

1. Call `node "$TOOLING_ROOT/lane/bin/host-hold.mjs"` from the trusted workflow.
   Keep the original run ID and directory from Medulla.
   Accept only exit code zero with the single output line `CONTINUE`. Otherwise take the hold route.
2. Keep the existing pre hooks. Check before starting a node and after each candidate command.
   Check again before classifying a failure, synthesizing a review or publishing.
3. Route `HOLD` to a terminal path that preserves the source and journal.
   A pool must stop its body and check the hold before the next decision.
   Never treat a skipped pool input as an approval.
4. Keep each real failure as separate evidence. A hold cannot erase an earlier rejection.
   Do not change attempt budgets or the host supervisor.

Medulla runs a pre hook once per node or pool input.
The host wrapper also checks every invocation, including retries.
It binds the invocation UUID to the claim revision, native run, step, node, input key and attempt before starting the body.
The unique step directory supplies the node name. An optional `CREW_WORKFLOW_NODE` must match.
A stopped wrapper refuses the next body even if the operator has since cleared the marker.
The scheduler can still record a refused wrapper invocation in its own attempt log.

## Evidence and operator boundary

The signal alone cannot prove a pressure stop.
The worker checks the invocation, exact receipt path, digest, guard result, episode, journal and writer state.
An episode includes the canonical marker path, file identity, timestamps and content digest.
The supervisor must record `invocation_uuid` and `pressure_marker` when it detects the marker, before waiting for the stop.
Use the UUID in the receipt filename. The marker must match the object from `marker()` in `host-pressure.mjs`.
Capture failure must never delay or prevent a stop. Omit the proof if its identity is uncertain.
The worker checks the same snapshot after the guard returns and again before recording the episode.
A missing or changed marker, a legacy receipt or an ambiguous fallback keeps the claim without confirming the episode.
For a pool, the worker also checks the input count, index, input key and attempt number against the journal and manifest.
The current journal has no exact phase totals for a fallback. The worker cannot confirm such a stop.
The worker records a confirmed stop once under `pressure-holds/<execution-id>/<episode>.json`.
A conflicting record keeps the original evidence. An identical record permits replay.
Neither outcome releases a claim, resets a counter or grants a retry.

## Preview a saved patch

`previewPressureImport` in `pressure-import.mjs` is a dry-run library for one previously released infrastructure hold.
Pass the original launch path, current Task, verified contexts, repository, configuration and reviewed pins.
The caller must check dependencies, the current target, repair evidence and competing launches before and after the preview.
The pins name the Task, revision, launch digest, patch digest, base, target and expected merged tree.
A repair also needs the repair head and bundle digest.

The library builds one temporary `ticket.overtimeRecovery` on a copy of the archived claim.
It validates the manifest with `savedRecoveryInput` and reconstructs the merge in a disposable Git index and object store.
The result is always `HOLD`. A mismatch stops the preview.
The library never writes an input for the dispatcher or changes an existing outcome.
A separate operator decision and a fresh claim are required before any live import.

## Stage a reviewed patch

Use this command for a single released infrastructure hold with a verified host pressure receipt.
Keep the hold on the owning AC until the operator approves release.
The preview checks the Task revision, the AC revision, the stop command and the recorded comment.
Only an earlier receipt can identify a hold on the Task. A delivery repair needs its own review.

For an earlier Task stop moved to the AC, use the current Task revision in the pins.
The preview checks the original claim file, the claimed Task and the release at the next revision.
One more Task revision must remove only the stop tag. One AC revision must add only that tag.
The plan records both changes in `hold.transfer`. A changed counter, stage or contract blocks recovery.
Keep the AC stopped if the patch conflicts or direct application differs from the merge.

1. Prepare a private JSON file with `task`, `revision`, `launch`, `sha256`, `base`, `target` and `tree`.
   Use the held revision and the SHA-256 digests of the original launch and patch.
   Use full Git IDs for the recovery base, current remote target and independently verified merged tree.
2. Run `bun run pressure:import LAUNCH CONFIG PINS --dry-run` with the three file paths.
   Check the plan. Both direct application and a three-way merge must produce the approved tree.
3. Run `bun run pressure:import LAUNCH CONFIG PINS --stage DIGEST` with the digest of that plan.
   This command saves a private copy under `pressure-import` in the dispatcher state directory.
   It leaves Joppa, the source files and the original run unchanged.
4. Verify that the dispatcher runs this engine. Check the address and revision in `plan.hold`.
   Remove only the hold tag from that AC in one authorized revision.
   Keep the Task revision unchanged until the new claim. Do not run `infra:recover` for a staged patch.
   For an earlier plan without `hold`, remove only the recorded Task tag in one authorized revision.
5. Check `adopted.json` for the new claim and `restored.json` for the verified tree.
   The restore requires a clean checkout at the pinned target and records one attempt before applying.
   If a check fails, keep the patch and receipts for inspection. Do not retry a recorded attempt.
   A successful restore still requires new checks and review.
   A later claim requires confirmed delivery from the run that used the patch.
   If a gate fails after restore, keep the input on hold for operator review.

## Inspect a stopped import

If the target changed before the claim, the dispatcher skips this Task and continues selection.
Restore the hold tag on the owning AC through an authorized edit. Keep the reservation and the original source for review.
Keep the old plan only as evidence. A restored hold or a new target requires a new review and plan.
If the claim or restore fails after assignment, inspect the current holder and launch before any release.
`PRESSURE_IMPORT_HELD` retains the claim. It does not attempt another write.
An adoption without a restore receipt can also mean the worker stopped before it saved the claim.
Keep all receipts. Do not remove the reservation to force an automatic retry.

## Continue a confirmed host hold

Only an operator can approve one continuation of a headless, single Task branch run.
Use the original assignment and its exact revision. Keep the original workflow and review every gate again.
The command accepts a first pressure stop during implementation or review preparation.
It refuses a prior rejection, repair, uncertain stop, possible publication or source outside the writable paths.

1. Prepare private JSON pins from independently checked evidence. Use absolute paths for all arguments.
   Set `task`, `revision`, `run` (original UUID), `launch` (SHA-256 of launch.json) and `sha256` (patch SHA-256).
   Set full Git IDs for `target` (unchanged remote base), `head` (held checkout commit) and `tree` (approved source tree).
   An empty patch requires the exact target commit and tree.
2. Run `bun run pressure:continue LAUNCH CONFIG PINS --dry-run` from the reviewed engine.
   Inspect the HOLD plan. The preview grants no retry. Keep the original pinned workflow available.
3. Pause the dispatcher for admission. Run `bun run pressure:continue LAUNCH CONFIG PINS --continue DIGEST` in a dedicated terminal.
   The command checks the gate, capacity, original evidence and live authority under the dispatcher lock.
   It reserves one attempt and moves the original checkout into the private launch directory on the same filesystem.
   It saves the original launch bytes in `pressure-continuation/original.json` before updating the active launch.
4. Keep the foreground worker running. Resume dispatch when the worker occupies its slot.
   The worker checks the archived source, live holder and remote refs again before starting a new native workflow.
   It uses the original claim and delivery branch. It restores the pinned tree in a fresh clone.
   Only the normal successful workflow can proceed to delivery.
5. On refusal or interruption, inspect the launch, original journal and `pressure-continuation` directory.
   Keep the reservation, archived checkout and all receipts. Do not retry or remove the assignment.

## Return a confirmed pressure stop to the queue

Use this command only for one confirmed HOST_PRESSURE stop before publication.
It does not continue the old workflow or approve its output.
The next dispatcher claim uses current selection, dependencies, hooks and delivery checks.
A missing patch or an unconfirmed stop cannot use this path.

1. Prepare private JSON pins from independently verified evidence.
   Include `task`, `revision`, `run`, `launch` and `sha256` as for continuation.
   Set `base` to the saved base commit and `head` to the held checkout commit.
   Set `held` to its tree and `target` to the current remote commit.
   For an empty patch, require `head` equal to `base`. Set `tree` to the target tree.
   For a nonempty patch, set `tree` to the independently reviewed merge tree.
   Direct patch application must produce that same tree.
   After one rejected panel review, inspect the correction and set `rejectedJournal` to the original journal SHA-256.
   The rejected tree cannot serve as the correction.
2. Run `bun run pressure:requeue LAUNCH CONFIG PINS --dry-run` with absolute paths from the reviewed engine.
   Check the source, target, configuration and action in the HOLD plan. The preview grants no release.
3. For an approved release, pause dispatcher admission and run `bun run pressure:requeue LAUNCH CONFIG PINS --requeue DIGEST`.
   The command requires the dispatcher mutex and the worker lock. It archives the launch, checkout and patch in `pressure-continuation`.
   For a nonempty patch, it reserves one standard pressure import before clearing the exact Task assignee.
   An empty patch needs no import. The command keeps the Task stage, counters and evidence.
4. Verify the REQUEUED receipt and the unassigned Task before normal dispatch resumes.
   A changed target or a competing input prevents adoption. Review all restored work again.
   On an incomplete reservation or uncertain release, preserve all files and inspect the saved request.
   Never remove a reservation to force another attempt.

## Requeue one stopped delivery repair

Use the existing pressure requeue command. Keep the original checkout and patch.
A group repair, a missing checkout, a conflict or an ambiguous review keeps the hold.
The command accepts a clean preparation followed by a stop during implementation or review preparation.
It also accepts one completed panel rejection followed by a changed tree and a stop during review preparation.

1. Add `repairBranch`, `repairHead` and `attempts` to the normal pins. Use the existing repair count.
2. Pin `bundle` to the SHA-256 of the source bundle for an unpublished branch.
   A failed Tester delivery requires both original links to the same file and the digest from the pinned candidate manifest.
   Keep both links intact. The preview and the next claim check a private copy against the expected head.
   Other repairs without a bundle require the exact remote branch head.
3. Set `repairTree` to the clean merge tree of the repair head and the current target.
   Set `tree` to the corrected tree. The full patch on the target must match the merged correction.
4. Preview the plan. Preserve the original claim, branch, counter and patch during the separate release.
5. The next matching claim restores only the verified difference on the prepared repair.
   It must run all current checks and independent review. An incomplete restore keeps the hold.
