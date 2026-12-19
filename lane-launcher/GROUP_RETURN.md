# Return one branch for compatibility review

Use this procedure after a confirmed group prepush refusal. A group refusal does not establish an individual failure.
The operator selects one Task after reviewing the combined change and the proposed correction.
Keep the original run, refusal cache, receipt, log and branch heads.

## Prepare the return

1. Use a Lander configuration with `repair_budget` pointing to the matching dispatcher configuration.
2. Select a released run with original gate evidence. Use the full run folder name and one Task address.
3. Run `bun run repair:group LANDER.json RUN TASK --dry-run` from the proposed engine.
4. Check the target, participants, selected delivery, revisions, remaining repair budget and plan digest.
5. Prepare the separate correction for the selected branch through the configured review process.

The command reads the current tracker state and remote heads. A preview writes no evidence or tracker changes.
It rejects shared branches, changed inputs, active leases, exhausted repairs, held Tasks and unconfirmed releases.
The original gate receipt and log must match the cached refusal and the recorded merge order.
An unrelated merge conflict stays outside the group.

## Apply an approved plan

1. Confirm that the dispatcher uses this engine. Run the preview again after a configuration change.
2. Check that `pinned` is true. Review the new digest before use.
3. Run `bun run repair:group LANDER.json RUN TASK --apply DIGEST` only for the approved selection.
4. Verify the selected Task revision and the unchanged revisions of the other members.
5. Use the normal claim, review, test and landing process. A return grants no permission to push.

The command stores the plan, gate log and receipt under the private history directory in `group-returns`.
One receipt binds one selection. The original Lander result and its individual failures stay unchanged.
The atomic request checks the other members and the parent by revision. Only the selected Task receives data.
Its delivery keeps the branch and head. The `group_return` field identifies the approved plan.
The claim checks the current group heads again. The checkout requires the reviewed target.
An expired selection cannot authorize a new claim.

If the response is lost, inspect the selected Task and the request with ID `group-return-DIGEST` before any retry.
Preserve the proof folder. Never reset a repair count or change a prior verdict to repeat a return.

## Retry after an infrastructure failure

An infrastructure release keeps the selected branch and its repair budget.
The worker checks the release receipt and the current Task before it saves a private record beside the plan.
Each record covers one exact claim and release. A retry requires the complete sequence of records.
An infrastructure hold stops retries. Missing evidence or an unrelated edit also stops the claim.
Keep the original plan. Check any external correction against the new claim revision before retrying.

## Refresh the last of seven deliveries

Keep the persistent exclusion and the original empty checkout. Confirm that the dispatcher loaded the exclusion.
Run `bun run repair:last LANDER LAUNCH TASK REVISION PRIOR_DIGEST BASE FIX BUNDLE TREE --dry-run`.
Review the six archived revisions, the initial timeout receipt, both counters and the merged tree.
Only after separate approval and a pinned preview, replace `--dry-run` with `--apply DIGEST`.
Read back the Task and its new contract. Keep the exclusion until separate checkout and correction reviews.

## Replace a rejected correction once

Keep the persistent exclusion. Keep the rejected reservation, bundle, report and launch in place.
Use the first exhausted code rejection of the last member. Obtain independent checks of the new fix first.

1. Run the preview with the rejected launch and report hash. Use the same target commit.
2. Check the new bundle hash, direct child commit, fix tree and merged tree against the independent results.
3. After separate approval, run the pinned command with `--apply DIGEST` in place of `--dry-run`.
4. Read back the contract. Preserve the old reservation and bundle in private storage before you stage the new pair.
5. Keep the exclusion until the new manifest matches the returned contract and the next claim revision.

```sh
bun run repair:last LANDER LAUNCH TASK REVISION PRIOR_DIGEST BASE FIX BUNDLE MERGED_TREE \
  --after-reject REPORT_SHA256 BUNDLE_SHA256 FIX_TREE --dry-run
```

The receipt retains the old reservation, report and bundle. The command keeps the six archived deliveries.
It removes the exhausted tag and clears only the configured repair count. It preserves the infrastructure count.
Use the original manifest base. The claim and import require the replacement. A second code rejection stops this route.

Only for a verified conflict, append `--conflict-parent FIRST` before the mode. Pin the reviewed first parent.
The fix must merge that direct child with the unchanged target in that order. Both merge orders must conflict.
Compare the resolved tree with the independent review. Only the conflicting files can differ from the automatic merge.
