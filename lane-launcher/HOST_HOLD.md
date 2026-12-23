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

## Preserve held work

Keep the original claim, checkout, journal and saved patch for inspection.
The worker refuses archived continuations. A staged pressure import blocks a new claim for that Task.
A workflow deadline can restore its own verified patch through the normal workflow.

## Operator release

Use this procedure only for one verified stop before publication.
For a confirmed pressure stop, keep the original pressure receipt.
An empty patch requires an unchanged branch at the original base, a clean index and no untracked or ignored files.
If the guard confirmed the stop without a marker, the command checks the exact first attempt.
It can verify an empty implementation or a stop during the first fast gate after a commit.
For a stopped check, the command verifies the plan, commit, candidate and each log against the corresponding guard.
Each earlier check must pass. The last check must exit with code 10 and show the same pressure stop.
A separate check covers a refused build reservation at the end of the fast gate.
The host checks for a stop before admission, every 250 ms during acquisition and after a grant.
A stopped acquisition must finish its release before the gate records a refusal.
The command checks the gate plan, logs, earlier guards, candidate and terminal route.
It refuses ambiguous holds. It never assigns a pressure episode.

Before release, verify that the next worker can read the RECOVERY field `stop_receipt_sha256`.
The preview shows the proposed record. Only the approved release writes `verified-stop.json` beside the launch.
The Task must still have its original assignment and revision.
The saved checkout must be clean and the patch must reproduce the saved tree.
The patch must also apply to the current target without conflicts.

1. Write a private text file outside the checkout. Describe the change and all unresolved review findings. Require fresh review and verification.
2. Run `bun run lane:recover LAUNCH.json --dry-run --note FILE`. Check the Task, revision, receipt, target, changed files and note.
3. Stop the dispatcher for this operation. Run `bun run lane:recover LAUNCH.json --apply DIGEST --note FILE` with the same files.
4. Check `pressure-released.json` in the launch directory. Check the note and assignment on the Task before you restart the dispatcher.

The command keeps the entire checkout in a private archive.
It saves the exact request in `pressure-release.json` before the move.
One atomic batch checks the acceptance revision, clears the assignment and records the note.
The note binds the instructions to the original launch and its receipt.
The command retains the held outcome, evidence, stage and counters.
A verified admission refusal or a verified first fast gate stop can reserve a patch for the next claim.
The reservation stays pending until the host confirms the release and the note.
One new claim can restore that patch on the exact target in the preview.
A changed target, missing receipt or second attempt requires inspection.
For an unchanged Tester repair, the command verifies the retained bundle and keeps the existing delivery.
It does not import that patch. Every restored change needs new checks and review.

If a request has no confirmed receipt, keep the dispatcher stopped.
Inspect the saved request, archive and current Task before any other action.
Do not issue a second release.
