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

## Refresh a return after the target advances

Keep the delivery branch in `joppa.filter.data_none["delivery.branch"]` during review.
Read the unassigned Task again. Use its current revision and the full digest in `delivery.admission_return.digest`.
Prepare a new correction and bundle for the same delivery head and the new target.

```sh
bun run repair:admission LANDER.json TASK REVISION HEAD BASE REASON FIX BUNDLE --refresh PRIOR_DIGEST --dry-run
```

The previous target must be an ancestor of the new target. Both commits must exist locally.
Crew checks the previous evidence and repeats the admission rule on the original pending Task.
The configuration, rule, refusal reason and repair budget must still match.
A red tag alone cannot authorize a refresh.

Follow the review and pin steps above. Keep `--refresh PRIOR_DIGEST` when you replace `--dry-run` with `--apply DIGEST`.
The new receipt links to the old evidence. Keep all earlier receipts, decisions, plans and infrastructure release records.
Only the delivery reference changes on the Task. Check the new claim revision and contract before you release the branch.
