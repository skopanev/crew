# Review one delivery after an admission refusal

Use this command only for a configured admission rule that rejects one specific delivery head.
Keep the current delivery, original decision and previous results. The command does not create a failed gate result.
The project workflow must support an independent review of the prepared correction.

## Check the decision

1. Select the active Lander configuration and its dispatcher under `repair_budget`.
2. Read the pending Task and record its revision, full delivery head and current target commit.
3. Verify the proposed correction in the repository. It must include both commits and change both trees.
4. Prepare a Git bundle with one branch for the correction. Keep the bundle available for the trusted importer.
5. Run the preview from the candidate engine.

```sh
bun run repair:admission LANDER.json TASK REVISION HEAD BASE REASON FIX BUNDLE --dry-run
```

Use the full Task address and full commit IDs. BASE is the expected remote target. FIX is the correction commit.
REASON must match the configured module's explicit refusal. The preview repeats the decision on the original Task.
A second evaluation changes only the delivery head to FIX. It must pass. A threshold or a general pause cannot authorize a return.
Inspect the module hash, target, original head, correction tree, bundle hash, priority, remaining attempts and parent revision.
The preview does not edit the tracker, reserve a Task or import a bundle.

## Apply one reviewed decision

1. Confirm independent review. Pin the dispatcher and workers to the approved version.
2. Exclude only the selected branch from dispatch until the trusted importer is ready.
3. Run a fresh preview. Require `pinned: true` and compare every input with the approval.
4. Replace `--dry-run` with `--apply DIGEST` using the full digest from that preview.
5. Verify the new Task revision and the unchanged parent. Keep the old branch, priority and attempt count.

The private history stores the original Task, decision and plan in `admission-returns`.
The delivery carries an `admission_return` reference. The worker verifies the evidence, admission decision and remote heads again.
The checkout requires the approved target. Infrastructure retries need the same release receipts as a group return.
If the response is lost, inspect the request `admission-return-DIGEST` and the current Task before any action.

The operator must bind the trusted import to the new claim revision, contract digest, bundle and approved tree.
This command authorizes a repair. It does not import the correction or replace the workflow's tree checks.
Keep the exclusion if any value differs. Release that exclusion only when the importer confirms the match.
Run the normal review, tests and landing process. A change to the target requires another review.

## Verify a return after a runtime change

The plan keeps the full Lander file digest and an admission scope digest.
The scope excludes the engine location, queue order and repeat notifications.
A bundled workflow must keep the same relative path. Other workflow paths must match exactly.
All other Lander settings remain in scope. The module receives the current profile.
Crew checks the module path, bytes and input before it calls the module.
Crew loads a new version of the admission module when its entry file changes.
The absolute path must not contain `?`, `#` or `%`. Crew uses the digest in the import path.
Crew rejects the decision if it detects an entry file change during import or evaluation.
The module digest covers its entry file only. Review imported code separately.
Restart the process after you change an imported dependency.
The original refusal and the replacement approval must still reproduce the recorded decision.
A change to the Lander file during replay stops the check.

An older plan without `admission.scopeHash` needs the original file if the current file digest differs.
Use the full digest from `delivery.admission_return.digest` and the current unassigned Task revision.
Supply the original file for a read-only review before you install it.

```sh
bun run repair:admission:check LANDER.json TASK REVISION DIGEST ORIGINAL.json --dry-run
```

Compare both full file digests, the module digest, the receipt and the remote commits with the approved evidence.
This command cannot apply a return. It creates no claim and writes no history.
For a plan with a scope digest, you can omit `ORIGINAL.json`.

After approval, install the original file before the next claim for an older plan that needs it.
Use a private copy of the exact reviewed bytes at `admission-returns/<landerHash>.json` in the repair history.
Keep the file outside the source tree. Use the full digest from the original plan as the name.
Crew verifies that digest before it compares settings. Keep the copy for later history checks.
Do not edit the plan, receipt or Task to replace a digest.

## Refresh a return after the target advances

Keep the delivery branch in `joppa.filter.data_none["delivery.branch"]` during review.
Read the unassigned Task again. Use its current revision and the full digest in `delivery.admission_return.digest`.
Prepare a new correction and bundle for the same delivery head and the new target.

```sh
bun run repair:admission LANDER.json TASK REVISION HEAD BASE REASON FIX BUNDLE --refresh PRIOR_DIGEST --dry-run
```

The previous target must be an ancestor of the new target. Both commits must exist locally.
Crew checks the previous evidence and repeats the admission rule on the original pending Task.
The admission scope, rule, refusal reason and repair budget must still match.
The new plan records the previous full digest in `admission.previousLanderHash` and the current digest in `landerHash`.
A red tag alone cannot authorize a refresh.

Follow the review and pin steps above. Keep `--refresh PRIOR_DIGEST` when you replace `--dry-run` with `--apply DIGEST`.
The new receipt links to the old evidence. Keep all earlier receipts, decisions, plans and infrastructure release records.
Only the delivery reference changes on the Task. Check the new claim revision and contract before you release the branch.

## Re-issue an older return after a module change

Use this path only for an original plan without `admission.previous` and without `admission.scopeHash`.
Use it when the original Lander file or module bytes are no longer available. A normal refresh stays strict.

```sh
bun run repair:admission LANDER.json TASK REVISION HEAD BASE REASON FIX BUNDLE --transition PRIOR_DIGEST --dry-run
```

Crew verifies the stored plan, receipt and decision by their digests, and the confirmed Task revision.
The decision and correction in each transition receipt must match the decision file and plan.
Crew checks the Lander path, file digest, module file and input before the module runs.
The current module must repeat the original decision with the original correction. Only the module digest may differ.
Then Crew checks the new correction and bundle against the current head and target, as in a refresh.
The new plan keeps `admission.previous`, `previousLanderHash` and the new `scopeHash`.
It records `admission.transition` with the original module digest and `settings: "unreproduced"`.
The receipt keeps the previous Task and the repeated original decision.

Every later check follows this link. The current plan must match the current settings and module.
The original plan must match its digests, module digest and repeated decision.
Crew repeats the original control on the original Task with the current module. The result must equal the stored decision.
A later refresh keeps the transition plan as its previous plan. A second transition is refused.

## Recover a missing infrastructure release

Use this command only for the third infrastructure failure of an admission repair.
The Task must still be free at the release revision. The owning AC must still have its original stop.
The first two release records must exist. The repair attempt field must be absent.

1. Get the original batch receipt export and its SHA256 from the server operator.
   Keep the file private with mode `0600`. Use the workspace UUID from the server.
2. Use the run directory name as `RUN`. Use the Task revision after release as `REVISION`.
   Run `bun run repair:release LANDER.json RUN TASK REVISION WORKSPACE_UUID RECEIPT.json RECEIPT_SHA256 --dry-run`.
3. Check the request ID, journal positions, parent revision, file path and digest against the approved evidence.
   The digest covers the exact bytes of the missing record.
4. To restore the record, replace `--dry-run` with `--apply DIGEST` after approval.
   The command repeats the checks and creates only the release file. It accepts an identical file and refuses different bytes.

The command never resends the batch or changes the Task, AC or counters.
The parent stop still blocks admission. Repeat `repair:admission:check` after the owner clears the stop.

## Replace a correction after a size rejection on the same target

Use this route only after a host run imported the approved correction and failed the review size gate.
Keep the original run, the reservation manifest and the complete release history.
The rejected run must have a confirmed infrastructure release. The new commit must directly follow the rejected fix.
The target and the delivery head must stay unchanged. Normal refresh and module transition still require an advanced target.

1. Exclude the delivery branch in the dispatcher. Keep it excluded until the new import is ready.
   Archive the dead reservation through the operator workflow. Keep its exact manifest bytes.
   Resolve any parent stop through its owner before the preview. The command cannot clear a stop.
2. Run the preview with the prior plan digest, rejected dispatcher run UUID and archived manifest path.

   ```sh
   bun run repair:admission LANDER.json TASK REVISION HEAD BASE REASON FIX BUNDLE --replace-size PRIOR_DIGEST RUN MANIFEST --dry-run
   ```

3. Check both line counts, the recorded limit, both revisions, the new tree and bundle digest.
   The command compares the original patch with Git and checks the new bundle in a temporary repository.
   Pin the reviewed runtime. Repeat the preview and require `pinned: true`.
4. Keep every argument and replace `--dry-run` with `--apply DIGEST` after approval.
   Only the admission marker changes. The new receipt retains the previous Task and the gate evidence.
   The dispatcher keeps the repair budget and checks both admission decisions.
5. Prepare the replacement manifest and bundle for the next claim using the updated Task contract.
   Run `repair:admission:check` with the new revision and digest before removing the exclusion.
   A missing or mismatched import, or a remaining reservation, blocks dispatch.
