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

After `lander:recover-prepush`, use the same command. Keep the claim, parent hold, journal and confirmed `release.json`.
The command checks that no branch landed and that the release only cleared the original assignments.
It checks each revision and binds the release evidence to the plan digest.
For a recovered size refusal, it runs the target's ESLint check on the target and a clean merge of the selected branch.
The file, limit and measured size must match the original log. Only the selected branch can contribute to each violation.
A changed or excluded parent still blocks the return.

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

## Review a clean refresh after a new stop on the same target

Use this route only for an original `target_refresh`. Keep the old plan, receipt, log and repair count.
The parent history must show one release and one new stop. Only the stop tag can change.
The Task can have zero, one or two confirmed infrastructure releases after the original return.
Each release must prove that setup failed before any manual import or review.

1. Keep the parent stopped. Check the original source, target, prerequisite, Tester key and merged tree.
2. Set `previous_return` to the current `delivery.group_return.digest`. Pin the current Task and parent revisions.
3. Obtain fresh independent approval for this return. The workflow verifier must check the new authorization.
4. Preview the new pins with `bun run repair:review LANDER.json RUN AC REVIEW.json --dry-run`.
5. Check the new digest and the evidence before the separate approval to apply it.

The preview cannot authorize a claim. A stopped parent still blocks admission.
The dispatcher checks the prior evidence again at claim and import. The normal review and full Tester run still apply.

## Replace a stale reviewed return before its first claim on a changed target

A target change before the first claim makes a reviewed return fail its pin check. A new review can replace it.
Add `previous_return` with the full digest of the current `delivery.group_return` to the new pins.
Use the live Task revision as `task_revision`. Run `bun run repair:review` with the new review, first with `--dry-run`.

Crew checks the old plan, receipt and log by their digests. The Task must be exactly one revision after the old plan.
It must have no assignee, no reserved manual kit and no change other than the old marker. This proves no claim or import.
The parent may show one stop release, or one release and one new stop with only the tag changed.
Pin `ac_revision` to the old guard after one release, or to the live revision after a new stop.
The target branch, workspace and server stay the same. The new target head must differ from the old base.
Crew repeats the original checks on the old Task and parent revisions. It checks the new pins on fresh refs and trees.
The parent relations must stay the same across the release and the new stop.
The route and the source evidence stay the same: a manual correction or a review loop needs a new correction on the new target.
A rejected manual kit is replayed from its archive folder and native run artifacts. Crew does not move the files back.
A manual route with a body review needs a fresh body review of the new correction.

A target refresh with a real conflict on the new target uses `kind: refresh_conflict`.
The pins add `fix`, `fix_tree`, `base`, `bundle` and `bundle_sha256`. `base` and `target_head` are the new target.
Crew replays the old clean merge with the old pins. The resolution must have the source and the new target as parents.
Keep every edit inside the Task and repository paths. Preserve the prerequisite blobs.
Normally the resolution changes only the conflict paths. A clean text merge can also need a correction.
For this case, both sides must have changed each additional path since the merge base.
List exactly these additional edits in sorted `extra_paths` without duplicates.
Set `extra_sha256` to the SHA-256 of the trimmed output of
`git --literal-pathspecs diff --binary --no-renames --full-index MERGE_TREE FIX -- PATHS`.
Use the merge tree of the source and new target. Include the paths and digest in the clearance.
Omit both fields when there are no additional edits.
The workflow verifier approves the review phase with a new clearance. The parent must stay stopped at the new guard.
The claim uses the normal manual manifest and import. A separate release must follow the new guard.

Keep the old folder, both repair attempts and the old receipt. Claim and import check the old evidence again.

## Refresh the last of seven deliveries

Keep the persistent exclusion and the original empty checkout. Confirm that the dispatcher loaded the exclusion.
Run `bun run repair:last LANDER LAUNCH TASK REVISION PRIOR_DIGEST BASE FIX BUNDLE TREE --dry-run`.
Review the six archived revisions, the initial timeout receipt, both counters and the merged tree.
Only after separate approval and a pinned preview, replace `--dry-run` with `--apply DIGEST`.
Read back the Task and its new contract. Keep the exclusion until separate checkout and correction reviews.

## Replace a rejected correction once

Keep the persistent exclusion. Keep the rejected reservation, bundle, report and launch in place.
1. Preview the first exhausted code rejection. Use the rejected launch, report hash and unchanged target.
2. Check the new bundle hash, direct child commit, fix tree and merged tree against the independent results.
3. After separate approval, run the pinned command with `--apply DIGEST` in place of `--dry-run`.
4. Read back the contract. Preserve the old reservation and bundle in private storage before you stage the new pair.
5. Keep the exclusion until the new manifest matches the returned contract and the next claim revision.

```sh
bun run repair:last LANDER LAUNCH TASK REVISION PRIOR_DIGEST BASE FIX BUNDLE MERGED_TREE \
  --after-reject REPORT_SHA256 BUNDLE_SHA256 FIX_TREE --dry-run
```

The receipt retains the rejection evidence. The command removes the exhausted tag and clears only the repair count.
Keep the original manifest base. A second code rejection stops this route.

Only for a verified conflict, append `--conflict-parent FIRST` before the mode. Pin the reviewed first parent.
The fix must merge that direct child with the unchanged target in that order. Both merge orders must conflict.
Compare the resolved tree with the independent review. Only the conflicting files can differ from the automatic merge.

## Return a single delivery after an early size check

Use the same preview and approval steps for a confirmed `early-max-lines` refusal with one contributor.
Lander can check several deliveries together. The plan keeps the entire merge in `checkedPins`.
Only the selected delivery can change any failing file. Every diagnostic must support that conclusion.
Only then can unrelated deliveries advance independently. The selected delivery and its parent keep their revision guards.
The retained log must identify a file that the delivery changed. The target file must fit the recorded limit.
If a file has several contributors or the evidence is uncertain, stop the return.
The command cannot fall back to group selection for `early-max-lines`.
Lander can split the batch before a claim. A new check must identify one contributor before a repair.
A scheduling hint on a newer target cannot authorize a return.

Check the file, measured size, limit, head and base in `sizeRefusal`.
The Task must still have the release revision and no assignee. Keep the delivery and repair count.
The repair lane must send its new candidate to Tester through `tester-offer.json`.
The return grants no test result. It cannot move the Task directly to the pending delivery stage.

A successful repair requires a confirmed Tester transfer for a new commit on the same branch.
If the offer or receipt is missing, keep the claim and inspect `HANDOFF_PENDING`.
Preserve the original result, offer, candidate and receipt for recovery.
A landing or verification report alone cannot complete this repair.

## Refresh a size return

Use this command only for an unassigned Task with a verified single-contributor size return.
The delivery branch must still point to the original commit. The target must advance from the previous base.
Keep the earlier plans, logs and receipts. Keep both commits in the local repository.

1. Read the Task revision and the full digest in `delivery.group_return.digest`.
2. Run `bun run repair:size LANDER TASK REVISION PRIOR_DIGEST --dry-run`.
3. Check the target, branch head, merge tree, file names, limits, parent revision and remaining attempts.
4. After approval, repeat the pinned preview. Use `--apply DIGEST` with that preview's digest.
5. Read the Task again. Check the new marker, unchanged branch and unchanged repair count.

The command reads both remote heads. It checks a clean merge in a temporary Git repository.
It uses installed ESLint and the target's `eslint.max-lines.config.mjs` for the changed scripts.
It sends the merged files to ESLint as text. It never loads a configuration from the delivery.
The target must pass. The merge must reproduce the same size violations from this delivery alone.
A conflict, ignored script, missing tool or different diagnostic stops the refresh.

Apply repeats the check and verifies both heads before the revision-guarded batch.
The batch updates only the delivery marker. A new private receipt links to the previous evidence.
If a branch moves after the last remote read, the claim checks both heads again.
The repair still requires a new candidate and a confirmed Tester transfer.

## Review a historical refusal without a transfer

Use one Task per review. Preserve all holds, previous failures, attempts and source artifacts.
Never recreate a tag or claim a past transfer. Do not select this route for an ordinary stopped parent.

1. Run `bun run repair:review LANDER.json RUN AC REVIEW.json --dry-run`.
   Use the full archived run name. Set `kind` to `historical_refusal` and `status` to `review_only`.
   Pin `task`, `task_revision`, `ac_revision`, `removal_revision`, `repository`, `branch`, `source_head`, `target` and `target_head`.
   For a changed delivery head, pin the exact second pass as `pass_revision`.
   Give the MANUAL_REVIEW report to the reviewer. Its digest cannot return the Task.
2. Keep the delivery excluded during preparation. Verify product holds and every outstanding failure with the owner.
   Supply a fresh correction with exactly two parents in order, the delivery head and the current target.
   Add `bundle` (task-ID.bundle), `bundle_sha256`, `base` (current target), `fix`, `fix_tree` and `expected_tree` (same tree).
   Preview again. The REVIEW_REQUIRED report binds the current revisions, evidence and correction to `subjectHash`.
3. Obtain independent clearance for this exact subject. The reviewer records a JSON comment on the existing review node.
   Include exactly seven keys. Use `subjectHash`, `reviewer` (the comment alias), `rationale`, `verdict` (CLEAR), `unresolved` (empty array),
   `product_hold` (false) and `evidence_sha256` for the nonempty verification record beside the bundle as `task-ID.bundle.evidence`.
   Set `review_node`, `review_id` (comment ID) and `clearance_sha256` (exact comment text) in REVIEW.json.
4. Authenticate the reviewer and verify the evidence. Confirm client support for the historical import.
   Repeat the preview on the pinned engine. Stage the returned manifest and bundle in the manual correction directory.
   Obtain separate authorization for this Task. Only then substitute `--apply DIGEST` for `--dry-run`.
5. Check the saved receipt and exact Task revision before normal admission. The operator controls the exclusion.
   The parent stays at its current revision. Only the reviewed delivery marker changes.
   The next claim must import the pinned correction and pass normal review and fresh testing.

## Preview a whole Task after the target adds a conflict

Run `bun run repair:review LANDER.json RUN AC REVIEW.json --dry-run`.
This preview covers the first archived Lander conflict after two attempts.
The Task must still have its original pending delivery and one linked Test.
The parent must keep its stop. One later priority edit is permitted.

1. Set `kind` to `whole_task_preview` and `status` to `review_only`.
   Supply `task`, `task_revision`, `ac_revision`, `repository`, `branch`, `source_head`, `target` and `target_head`.
   Set `base` to the archived conflicting head. Keep it separate from the current target.
2. Supply `source`, `source_revision`, `test` and `test_revision` for the policy and the sibling Test.
   Set `step` to a positive integer. Put the exact unique instruction in `before` and its proposed replacement in `after`.
   Both strings must fit on one line. The preview keeps the stored Task body unchanged.
3. List all source paths in `paths`, sorted by name from the common ancestor to the source head.
   Omit all bundle fields for the first check. Expect `BUNDLE_REQUIRED`.
4. To check a correction, include `bundle`, `bundle_sha256`, `fix`, `fix_tree` and `expected_tree` together.
   Use the sibling file `task-ID.bundle`. Give the fix two parents in order, source head then current target.
   Both tree fields must identify the resulting tree. Resolve every current conflict. Preserve all other automatic merge results.
5. Expect `REVIEW_REQUIRED` after the bundle checks. An independent reviewer must check the proposed instruction, policy, Test and entire tree together.
   Any later authorization must bind the same subject hash and require a separate operator decision.

Both results have `applicable: false`. The command refuses `--apply`. It cannot approve, queue or publish work.
Keep the stop, counters and history. Require a fresh full Tester run before landing.

### Check a separately reviewed Test patch

Only the whole Task preview can check one additional existing Test file.
The file must belong to the source change. It must keep its source blob in the automatic merge.
Keep the normal preview unchanged if the Test file needs no edit.

1. Reconstruct the automatic merge of the source and current target in an isolated repository.
   Save the exact output of the following command as the sibling file `task-ID.bundle.evidence`.
   Keep the final newline.

   ```sh
   git --literal-pathspecs diff --binary --full-index --no-renames --no-ext-diff --no-textconv AUTO_TREE FIX -- PATH
   ```

2. Add `test_path`, `before_blob`, `after_blob`, `patch_sha256`, `review_node` and `review_id` to the complete bundle input.
   Use the original and corrected blob IDs. Use the SHA256 of the exact evidence bytes.
   Name the Bug and its independent review comment. No other path can change outside the conflicts.
3. Have the reviewer verify the patch and all retained assertions before the preview.
   The reviewer records the seven clearance fields from the historical review protocol.
   Use the patch hash for `evidence_sha256`. Compute `subjectHash` with `testPatchSubject` in `whole-task-preview.mjs`.
   It hashes the UTF-8 JSON array below with SHA256. Use the actual field values and no extra whitespace.

   ```js
   [task, task_revision, ac_revision, source, source_revision, test, test_revision,
     source_head, target_head, test_path, before_blob, after_blob, patch_sha256]
   ```

4. Verify the reviewer's identity separately. Supply the SHA256 of the exact comment text outside the input file.
   Use `--dry-run --test-review COMMENT_SHA256`. The command checks the recorded alias, verdict and evidence again.
   A matching Test review still requires independent review of the entire plan and tree. It never authorizes a return.
