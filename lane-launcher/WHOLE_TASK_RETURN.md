# Whole Task return

Use this route only when a new target adds conflicts after the first archived Lander failure.
Leave the parent stop and both recorded attempts in place.

## Pin the final configuration

Set the dispatcher and Lander `engine` fields to the absolute path of the same immutable runtime.
Set `repair_budget` in the Lander file to the final dispatcher file.
Add the following section to the dispatcher before you request a review.
Replace the examples with the authenticated identities and the absolute Lander path inside `sourceRoot`.

```json
{
  "wholeTaskDecision": {
    "landerFile": "/example/lander.json",
    "reviewer": {"actor": "review-account", "alias": "reviewer"},
    "operator": {"actor": "operator-account", "alias": "operator"}
  }
}
```

The operator and reviewer must use different aliases. The operator cannot review the Test patch.
Authenticate both people through a separate trusted channel. An alias alone cannot prove identity on a shared account.
If either file changes, generate a new report and obtain new approvals.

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

## Review the full report

1. Save the complete `REVIEW_REQUIRED` report. Keep only the JSON from standard output.
   Use UTF-8, two spaces for indentation and one final LF. Calculate SHA256 over these exact bytes.
2. Ask the independent reviewer to check the instruction, policy, Test, entire tree and both current heads.
   The reviewer must record a separate JSON comment on the Bug. Use exactly these fields.

   ```json
   {
     "subjectHash": "<current subject hash>",
     "reviewer": "reviewer",
     "rationale": "<what the reviewer verified>",
     "verdict": "CLEAR",
     "unresolved": [],
     "product_hold": false,
     "evidence_sha256": "<full report hash>"
   }
   ```

3. Save `DECISION.json` beside the unchanged preview input. Hash the exact comment text.
   Include `test_review_sha256` only for a separate Test patch. Use the same hash as for `--test-review`.

   ```json
   {
     "kind": "whole_task_decision",
     "preview_file": "REVIEW.json",
     "subjectHash": "<current subject hash>",
     "review_node": "bug:example",
     "review_id": "<full review comment ID>",
     "clearance_sha256": "<full review comment hash>",
     "test_review_sha256": "<Test review comment hash>"
   }
   ```

4. Run `bun run repair:review LANDER.json RUN AC DECISION.json --dry-run`.
   Expect `OPERATOR_REQUIRED`. This result has no plan digest or manifest.

## Record the operator decision

1. Keep the stop if the operator declines or has not decided.
   Only the authorized operator can approve the return. The operator must add a later comment on the same Bug.

   ```json
   {
     "decision": "APPROVE_RETURN",
     "operator": "operator",
     "subjectHash": "<current subject hash>",
     "clearance_sha256": "<full review comment hash>"
   }
   ```

2. Add `operator_id` and `operator_sha256` to `DECISION.json`. Use the new comment ID and its exact text hash.
   Repeat the dry run. Verify the four revision guards, both heads, both configuration hashes and the proposed body.
3. Stage the exact manifest and bundle in the manual correction directory.
   Only an authorized operator can replace `--dry-run` with `--apply DIGEST`. Use only the final plan digest.
   The command repeats the checks and saves the evidence. It changes only the Task instruction and return marker.
4. Check the returned Task revision before a separate decision to release the parent stop.
   Keep the attempt count at two. Permit only one claim for the reviewed tree.
5. Check the import and run normal review. Require a new full Tester run on the pinned base and reviewed tree.
   The former Tester key and a partial run cannot authorize publication.
