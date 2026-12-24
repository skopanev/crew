# Lander

## Prevent a repeat after a full gate interruption

Set `interruptedGateGuard` on each repository that needs protection. Create a private, writable folder outside checkouts and run folders first.
Use a batch grouped by `data.repository` with `data.delivery.branch` as its unit.

```json
{"interruptedGateGuard":{"version":"1","folder":"/absolute/private/interruptions"}}
```

A full gate that returns `GATE_INTERRUPTED` saves the run ID for the original set of unique delivery heads.
The key includes the repository ID, target branch and guard version. It ignores order, merge results and target commit changes.
Preflight failures, timeouts and failed tests do not create this record.
The dispatcher skips a matching batch and shows `GATE_INTERRUPTED` with the original run ID.
Lander checks again before the claim and before it builds a candidate.
Other sets remain eligible. The guard does not change the batch limits or mark a branch as failed.
An invalid record or an inaccessible folder gives `GATE_GUARD_UNAVAILABLE` for the affected selection.

If a verified full report shows failed tests, Lander saves the cases for the merged tips before local diagnosis starts.
For a new test file, it records only tips that contain that file. The record does not assign fault.
Before a claim, Lander prefers independent units if the batch still meets the minimum, anchor and urgency rules.
On the same target commit, a new run or a target rebuild with a recorded tip runs a local sample of the saved cases before a full gate.
If the sample passes cleanly without failures and a saved case is absent from the report, Lander continues to the normal full gate.
Confirmation full gates on the same target commit within the same run skip the repeat probe. A sample alone cannot authorize a push.
Before returning a branch, Lander verifies the isolated report and matches the failed file and case to the combined report.
It checks the target for that case or confirms that the file or case was absent.
A different failure or incomplete evidence cannot identify the branch.
The records use the same guard version. They apply to new interruptions only.

Use `importInterruption(config, repo, runId)` from `lander/interrupted-gate.mjs` to seed a private folder before activation.
Pass the dispatcher config, the repository with its guard and the full run directory name.
Import the oldest matching runs first. The function keeps the first record.
It needs a closed history entry, a confirmed release and the original assignment with full gate evidence.
It can use retained evidence if the owner file identifies the original run.
Do not infer missing heads from merge order. After a verified fix, change the guard version explicitly to allow a new attempt.
Keep the folder and version stable during normal operation. Existing workers use their saved config.

### Optional checks for the same cause

Keep the existing version and folder to preserve exact refusals and local probes.
Old exact records have no runner identity. They still stop the original set before preparation under their original version.
Changing the version releases all exact holds and probes for that repository and target. Review them before migration.
Omit `cause` to keep the original rules.

For a list gate, add this object inside `interruptedGateGuard`.

```json
{"cause":{"versionFile":"snapshot/version","imageFile":"snapshot/image","runnerRoot":"/absolute/private/runner"}}
```

Set `runnerRoot` to the absolute Git checkout root from which preparation freezes its snapshot.
The dispatcher reads HEAD once and reads the image from that commit. It ignores uncommitted changes.
The first directory of both paths names the snapshot. The remaining image path is relative to the runner root.
The queue and the live selection omit each whole branch with a recorded head for the current target and runner.
They can select independent branches under the configured batch rules. They never split a saved continuation.
A new revision with the same head still has the same inputs. A replacement head gets a new check.
A skip adds no record. If the runner still fails, a disjoint batch can incur another full gate.
Without `runnerRoot` or readable inputs, the image check waits for preparation.

For a test gate, use this form only if you want to compare merged test inputs after preparation.
Keep `cause` absent for exact protection alone. The dispatcher cannot infer merged test inputs from individual branches.

```json
{"cause":{"versionFile":"snapshot/version","stopFile":"startup/stop.json","testInputs":["suite","lib/setup.ts","package.json"]}}
```

Preparation must freeze the runner commit in `versionFile` under the candidate Git directory.
Use a full Git object ID. Store the pinned image digest in `imageFile` under the same Git directory.
The format is `sha256:<hex>` with an optional 64-digit hexadecimal key and a space before it.
Set `stopFile` relative to the gate test report directory.
Include the test directory and each external dependency in `testInputs`. Use paths relative to the candidate root.
Update this list when imports change. Lander does not discover dependencies.

After preparation, Lander checks for a common merged head and unchanged inputs before it starts a full gate.
It compares the target commit, commands, frozen runner and the image digest or configured Git entries.
A list verdict with only image mismatches needs a matching plan, frozen build manifests and log.
A startup assertion needs a matching stop report, live build ID, log and tracked test.
Lander reports `GATE_IMAGE_MISMATCH` or `TEST_START_FAILED` and leaves the batch pending without assigning fault.
It saves proof hashes in the guard folder. It checks the original files again on each match.
Keep the original reports in place. Missing or changed proof cannot extend a hold to another set.
Other interruptions still use the exact guard. The optional checks exclude resumed gates.

## Return one held branch

Use this command only for a closed `GATE_INCOMPLETE` run with a confirmed release.
The Task must have exactly one new revision that adds the `hold` tag.
Keep the original delivery, the repair budget and the remote heads unchanged.

Use only a trusted, reviewed parser. This command executes the module.
Supply the absolute file path and the SHA-256 from the independent review.
The standalone module must export `readRows(file)`, `readLog(text)` and `reconcile(input)`.
It must only read evidence. It must not depend on relative imports.
The command supports one file with a missing terminal code and native exit 1.

1. Preview with `bun run lander:return-isolated CONFIG RUN TASK REVISION PARSER SHA256`.
   Use the absolute configuration path, full run name, Task address and current revision.
2. Check the target, branch, revision, failed cases and proposed patch.
   Keep the refs stable until the request finishes. Git and Joppa cannot commit together.
3. For an authorized return, repeat the command with `--apply DIGEST` from the preview.
   The command checks the inputs again. It writes one Task patch and one note in one batch.

The return keeps the hold tag. The owner controls its removal.
The return does not publish a branch, consume a repair attempt or grant test credit.
Run fresh checks on the repaired delivery.

If the command stops after it reserves a return, inspect the hidden `.isolated-*` directory under `retained_runs_folder`.
Keep the request, staged copy and publication receipt. Do not retry an uncertain write.
If publication succeeded but promotion stopped, keep the hold until the repair evidence is available.
The original run stays unchanged.

## Release a stopped prepush batch

After a failed workflow exits, Lander checks for an external parent hold and a prepush refusal.
The finalizer uses the frozen configuration and checks the original claims.
It releases only the original Task assignments after it confirms shutdown and verifies that no head landed.
It keeps the failed result. It does not publish Task completion or return a Task for repair.
An interruption, timeout, partial landing or uncertain release requires inspection.

Check `artifacts/result.json` first. A confirmed release has `claim_released: true` and a `prepush_recovery` digest.
If `artifacts/release.json` exists, inspect its receipt before any further action.

The finalizer can release only a finished batch that stopped at publication because an owning AC was unavailable.
The first full check must have a verified prepush refusal for every original head in one candidate.
The finalizer refuses partial landings, rebuilds, changed heads, changed ownership, different revisions and earlier publication or release attempts.

The finalizer locks the stopped run and repeats the checks. One revision-guarded batch clears only Task assignees.
It preserves the failed outcome, AC stop, delivery data, stages and counters. It does not publish a landing.

## Use the full gate evidence

Set each repository's `failureReviewFolder` to a persistent absolute directory outside the repository and the run folders.
Use one shared directory for all workers. This mode requires strict gates. Omit `noNewRed`.
It disables branch probes, target samples, focused retries, prefix searches and gate resume.
Keep the full gate and push checks configured.

Lander verifies the failed receipt, logs and JUnit report. A new test must have one exact ID and one implementing Task.
Only that Task's branch can add the marker and change the reported file. Its file must match the failed candidate.
Lander returns that Task for repair without assigning the cause. It checks the remaining batch once with all gates.
The removed test has no passing result. Lander does not complete its Task.

Other failures and a second refusal require human review. See `<repository-key>/<tree>/failure.json` and the saved evidence.
A directory with only `input.json` records a running or interrupted gate. Check the run before intervening.
A recorded tree blocks another check even when commit IDs change. The queue also skips refused inputs before claim.
Use a new tree after repair. Keep the records until review is complete. A record never grants permission to push.

## Diagnosis without a review folder

After a red full gate, Lander samples the failed files on the same combined tree first.
Before isolation or confirmation, Lander verifies the full receipt and each sample receipt.
It checks the commit, tree, command, completion, exit code, logs, XML and exact test in its file.
A missing file or a passing sample without a receipt stops the batch with `GATE_INCOMPLETE`.
Lander keeps the failed full check and assigns no failure to a branch.
By default, only a repeated failure starts target and branch checks. A single branch unit reuses the combined sample.

Set repository `stopAfterReproduction` to `true` to stop after the combined sample reproduces a failed test.
Use `failureSampleCommand`, an absolute `redCandidateCache`, `retain_failed_delivery` and `retained_runs_folder`.
Disable gate resume and omit the review folder.
Lander skips the target, isolated branches and reduced groups. It records both checks and reports `BATCH_INTERACTION`.
Publication releases the claims without assigning the batch failure to a branch.
Lander keeps the original and retained checks until all Tasks in the group land.
The internal alert checks both locations at delivery and identifies each missing report.
The cache matches the same base, sorted heads and repository settings.
Changing the order cannot start a retry. Other groups can proceed under the existing batch rules.
After a repair, submit the changed delivery head. A changed target commit also permits a new check.
The updated candidate must pass the full gate before push.

For a case with a literal `[test_id:…]` marker, Lander compares the tracked file on the target and the failed candidate.
If the candidate adds the marker, a clean target sample records the missing case in `absentTests`.
The case has no passing result there. A checkout with the marker must report that exact case.
A missing or skipped result there stops diagnosis. An isolated failure requires a matching failed case.
Lander checks branches that change the failed file first. It then prefers the longest common directory path.
For equal paths, words in changed filenames break ties. Lander compares the test filename first and the test title second.
This order does not prove which branch caused the failure.

Lander samples only the branches that formed the failed candidate. It retains earlier merge conflicts and the original merge order.
An isolated branch at any position can reproduce all failures from the full gate.
Lander verifies the receipts, logs and JUnit reports. Each failure must match the test ID, full name and file exactly.
Each existing case must pass on the target. For a single new case, the target sample must confirm absence.
For that new case, the file must match the candidate on the isolated branch and the target on every remaining head.
Lander can then skip the remaining samples and run the full gate on the batch without that branch.
The full gate must pass and confirm the existing cases or the absence of the new case.
If the evidence differs, Lander continues the normal search. If the reduced batch fails tests, Lander resumes at the next branch.
It does not repeat completed samples or run another full gate on the same failed tree.
Before an additional full gate starts, its command time limits must fit the remaining budget, with 60 seconds reserved.
Otherwise the run reports `GATE_BUDGET_LOW`. It does not publish an unchecked candidate.
After Medulla exits with `E_DEADLINE`, the final result records `TIMEOUT` and the actual engine error.

A runner can report missing execution evidence with a separate log marker:

```text
GATE_INCOMPLETE64 <base64 JSON>
```

The JSON has `schema: 1`, `code: "INCOMPLETE"`, and `files: ["relative/entry.test.js"]`.
An empty file list means that the runner cannot identify a file.
This marker is not a Test result. It never gives permission to publish.
Lander reads it only from an exit-2 check with a finished, unchanged receipt and a matching log digest.

An INCOMPLETE gate does not start full baseline checks or full-prefix bisection.
With one unambiguous owner per file, Lander samples that file on the target and its isolated branch.
The target sample must show a passing case for each file. Skipped cases alone cannot prove a branch failure.
The isolated sample must reproduce the incomplete file or an actual failed case.
Only that proof rejects the branch. A missing command, ambiguous owner, or failed target sample leaves the batch pending.
This diagnosis does not apply to `noNewRed` repositories.
Its complete sample search has a 20-minute limit, reduced by `branchCheckTimeoutSeconds` when that limit is smaller.
It also reserves the full confirmation and push budgets before a sample starts.
The reduced candidate gets one full confirmation. Another refusal stops this run and preserves proven branch failures.
Partial publication still requires that full confirmation to pass.

With `redCandidateCache`, a proven BRANCH_INCOMPLETE refusal also excludes that exact branch unit from a later batch.
Its identity includes the target commit, Task addresses, branch heads, repository settings, and workflow hash.
A changed identity requires new evidence. Cached refusals retain the original sample proof and failure note.

For resource gates, use a separate compiler record. Set `compilerCheckCommand` to a shell command for a fast type check.
The gate also requests this record for full checks with that setting or file confirmation.
The wrapper must verify the compiler exit and stop all related work before it writes `CREW_COMPILER_FAILURE_FILE`.
Write one JSON object. Set `schema` to 1 and set `step` to the compiler command.
Set `candidate`, `tree` and `base` from the verified commit, tree and target commit.
They must match `CREW_COMPILER_CANDIDATE`, `CREW_COMPILER_TREE` and `CREW_COMPILER_BASE`.
Set `exitCode` to the compiler exit code of 1 or 2.
Put 1 to 50 single lines in `diagnostics`. Print each line in the gate log.
Exit with 1 or 2 without a test report. If cancellation fails, omit the record and exit with 125.
A verified compiler exit can precede resource allocation. It always fails the gate.

For isolation, Lander runs `compilerCheckCommand` on the target and then on branch subsets.
The command uses the same evidence format and exits with 0 for a successful check.
Only a green target and an isolated branch with the same diagnostic permit `BRANCH_GATE_FAIL`.
Without this command, a verified failure stays unresolved. Lander does not repeat the full gate for isolation.
The remaining branches need a full green gate. An unresolved failure leaves the branches pending.
With `redCandidateCache`, the dispatcher skips a known unresolved build before claim when the target, heads and repository settings still match.
Older build refusals without isolation evidence get a fresh check.

With one worker, repository batch profiles use the least recent run time first.
This applies to both `slots` and `inputs`. Equal times keep configuration order.
Each profile keeps its batch limits and admission checks.

Legacy checks can use `compilerFailurePatterns` for TypeScript and missing exports.
The result keeps the diagnostic output and the branches that changed the named source files.
Ambiguous ownership remains unresolved. It never rejects a randomly selected branch.

Each run keeps a compact JSON record in `<runs_folder>-history`.
Set `history_folder` to choose another absolute folder outside `runs_folder`.
The first record precedes the gate. Cleanup saves the final record before it removes the checkout.
The launcher updates that record after Medulla exits, including deadline failures.
The record keeps the repository, Task IDs, landed count, minutes, first error, and failed Tasks.
Both dashboards read these records after detailed run folders disappear.
Confirmed partial publication appears as `LANDED 9/10` and contributes nine Tasks to the landing rate.

A gate command can write JSON to `$LANDER_GATE_METADATA` during execution:

```json
{"operation_id":"remote-operation-id","provider":"configured-runner","phases":{"queue":{"seconds":4},"upload":{"seconds":8},"build":{"seconds":32},"test":{"seconds":90}}}
```

Lander retains this data in the run history, including data written before a timeout.
The configured runner supplies the measured values. Missing phase times remain unmeasured.

A gate timeout or interruption always retains the candidate checkout.
Before a full gate starts, Lander saves an incremental Git bundle under the persistent history folder.
The saved record includes the exact commit, tree, base, Task heads, merge commits and renumber output.
No remote recovery ref is needed.

Set repository `resumeGates: true` to reuse a stopped candidate with the same base, heads, configuration and workflow digest.
Lander verifies the bundle digest, candidate tree, completed command logs and confirmed process shutdown.
Only the successful command prefix can be reused. A changed candidate or unresolved shutdown requires fresh checks.
Each gate receipt records the original times and the source of reused evidence.
The full gate must still pass before target publication.

Use separate `gateCommands` for a full suite and prepush checks.
Set `gateTimeouts` to their separate limits in seconds, for example `[7200, 1800]`.
Each Lander gate command receives `GATE_COMMAND_DEADLINE_MS` in Unix milliseconds.
The child gets the earlier of the launch time plus its command limit and the shared deadline.
Resource waits can make this estimate conservative. The engine keeps its original timers.
Subtract the current time and the time needed to stop before starting external work.
Set `prepushTimeoutSeconds` to bound the final Git push hook independently.
Lander reserves that push budget before the full gate starts and refuses a late push with `PUBLISH_BUDGET_LOW`.
The configured workflow deadline must cover setup, the remaining gate commands and the push budget.
A single wrapper command cannot resume its internal phases from console text.

### Resource waits and full confirmation

These repository options are independent. Omit both to keep the previous timing and retry policy.

```json
{
  "gateTimeoutSeconds": 7200,
  "gateTimeouts": [3000, 900],
  "gateResourceIndex": 0,
  "retryFailedFileFirst": true
}
```

By default, `gateTimeoutSeconds` limits the complete gate plan, including waits, samples and confirmation.
The workflow deadline can shorten this limit. A sample alone cannot authorize a push.

For a separate wait limit, set `gateWaitSeconds` to a positive integer with `gateResourceIndex`.
The full gate then uses `gateWaitSeconds` plus the sum of `gateTimeouts`, subject to the workflow deadline.
Only the resource command receives the remaining gate time in `gate_timeout_seconds`, rounded up to whole seconds.
The absolute deadline still applies. Keep `gateTimeoutSeconds` for other commands and separate checks.

If the command reports allocation after some work, set `gateMarkerGraceSeconds` (default zero).
The engine waits for the marker for at most the wait limit plus this grace period.
The grace period cannot exceed the command timeout. It adds no time to the gate or to the command.
The allocation time must fit the wait limit. The engine allows up to one second of rounding within the grace period.

Set `gateResourceIndex` to the zero-based index of the command that writes the configured JUnit report.
Only that command gets a unique absolute `CREW_GATE_RESOURCE_FILE` inside `CREW_TEST_REPORT_DIR`.
Use spare capacity. Keep other workers free to start while this command waits.
At resource allocation, atomically write `{"acquired_at_ms":1800000000000}` with the actual Unix time in milliseconds.
The command timeout starts then and includes preparation. Submission does not count as allocation.
Optionally add `started_at_ms` atomically when tests start. Keep the original allocation time.
For a verified cache hit, write `{"reused":true,"receipt_sha256":"<64 lowercase hex characters>"}` instead.
The host must verify the candidate and plan, supply a fresh complete report and exit zero.
Return 0 or 1 only after all work stops. Return 125 if submission or termination is uncertain.
Do not start a fallback job. Enable this option only when all execution routes support the marker.

Set `retryFailedFileFirst` with `testReport` and `notReproduced.command` as specified below. Omit `noNewRed`.
After one file fails, Crew runs that file once regardless of `notReproduced.attempts`.
A repeated failure goes to branch diagnosis. An inconclusive sample stops the gate.
A passing sample requires one fresh complete plan on the same commit and tree, including prepush.
Crew keeps both receipts and checks that the new report covers the original tests.

A failed batch never marks each Task red merely because its candidate is not green.
Only a proven target conflict or a failed isolated branch check supplies a Task failure.
A green combined sample permits one new full gate, subject to the remaining budget.
It does not permit publication by itself.
If only the combined sample fails, Lander reuses its result and tries at most two reduced samples.
If exactly one branch unit changed a failed file, Lander tries that unit first.
It fills the remaining attempts from the end of the batch. Each attempt omits one distinct unit.
It preserves the merge order and reserves the full gate and push budgets.
A passing sample with a receipt permits one full gate on the reduced candidate.
The full report must confirm a pass for each original failure on that same commit.
One exception applies when the omitted branch added the only failed test file.
Lander verifies one marked case, its two failures and its isolated pass against the same file content.
The target, all remaining heads and the reduced commit must lack that file.
The full gate must pass on that commit. Its report must contain a pass and omit the file and marker.
The missing test earns no pass.
Only then does Lander defer the omitted branch with `BATCH_INTERACTION`. Its Tasks keep their stages and delivery data.
If no sample qualifies, the interaction stays pending. A failed full gate stops the search.
The optional red candidate cache blocks the original failed group after an unresolved split or incomplete report.
It uses the target, actual merged heads and repository settings. It excludes unrelated merge conflicts.
A changed input allows a new check. Timeouts and infrastructure interruptions remain retryable.

Lander integrates checked Task branches through the existing configured dispatcher and Medulla.
It uses no model, separate queue, or claim store.

```sh
sh lane-launcher/lander.sh /absolute/lander.json
sh lane-launcher/lander.sh /absolute/lander.json --once
```

Start from `config.example.json`. Replace its native kinds, stages, filters, commands, and paths with your configuration.
The example selects at most five pending Tasks from one repository every 30 minutes.
Use the native `selection` filter to control eligibility. Crew adds no project or hold filter.

## Input

Use Dolber `delivery: branch`, explicit focused `reviewCommands`, and `pendingDeliveryData` for the waiting stage.
A successful branch publication keeps the Task live, clears its assignee, and records its repository and checked commit.
Its `data.delivery` contains `state: pending`, `branch`, `head`, `target`, the producer run ID, and `pushed_at`.
The timestamp records the confirmed branch handoff and stays fixed across publication retries.
Coder selection skips pending delivery. Only Lander archives a Task after target integration.
Lander saves `DONE_TASK_STAGE` before the archive in the same guarded publication batch.
The default is `done`. The Task schema must permit that editable value.

The Lander config supplies repository paths, target branches, full gate commands, and an optional setup command.
The commands select their runtime. Docker projects must supply Docker commands or a project wrapper.
Git uses the launch environment. A configured `vars.GIT_SSH_COMMAND` can select an existing private key.
No credentials belong in the public configuration example.

## Flow

1. The shared stage selects and claims the configured batch atomically.
2. Lander pins each declared head and creates one private integration checkout.
3. It merges the branches with commit ancestry preserved and runs the full configured checks once on a green batch.
4. The shared stage checks the input revisions again. Lander rechecks the remote heads and pushes normally.
5. Native publication archives only heads proven in target ancestry and releases every claim. Cleanup removes the integration checkout.

The canonical source repository stays unchanged. Repository hooks remain enabled.
Use `batch.min_size: 3` and `batch.unit_field: "data.delivery.branch"` to wait for three distinct branches.
For a manual batch, set `batch.manual_start_file` to an absolute file path in the repository slot.
Create an empty flag at that path to start with one or more eligible branches.
Lander removes the flag after claim preparation and leaves it in place if no branch is ready.
Set `urgent_tag` and `batch.wait_for_urgent: true` to put ready urgent Tasks first in a normal batch.
Urgency can come from the Task or its direct parent.
A claimed urgent Task holds every batch of its `batch.by` group.
Tasks with a configured `exclude_tags` value do not hold a batch.
The native `batch.urgent_in_progress` filter also identifies urgent work that has no claim yet.
Define its stages in the project config. The engine has no implementation or review stage names.
The hold applies to size, age, idle and manual starts.
The engine checks it during queue selection and again before claim preparation.
The second check excludes the current batch holder.
After the hold clears, urgent and ordinary ready Tasks enter the same batch.
Urgency does not bypass `min_size`. Normal age, idle and manual starts still apply.

```json
{
  "urgent_tag": "rush",
  "batch": {
    "size": 10,
    "min_size": 8,
    "by": "data.repository",
    "wait_for_urgent": true,
    "urgent_in_progress": {"data_any": {"stage": ["implementation", "review"]}}
  }
}
```

Use the actual stage values from the workspace tree.
With `unit_field`, both size limits count units, such as branches. Without it, they count Tasks.
Set `batch.mix_urgent: true` and `batch.wait_for_urgent: false` to combine ready urgent and ordinary branches.
Ready urgent branches enter first. Unfinished urgent work does not hold this batch.
With `return_filters`, mixed batches give Tasks with an urgent direct parent the same rank as Tasks with the urgent tag.
Joppa applies the configured order within this rank before it returns the first candidate.
Use `data.priority asc` followed by `age asc` to select the oldest Task at each priority.
The configured minimum, age and idle rules still apply. Urgency does not bypass the minimum.
An explicit manual flag can start a smaller ready batch and is consumed during claim preparation.
For eight distinct branches, set `batch.size: 8`, `batch.min_size: 8`, and `batch.unit_field: "data.delivery.branch"`.
Without `mix_urgent`, `wait_for_urgent: false` keeps separate urgent batches and their early-start bypass.
The panel shows the pending queue total and each `batch.by` group from the selection reads.
It counts distinct `batch.unit_field` values when configured. Otherwise, it counts selected objects.
The queue refreshes at the configured polling interval, including while a batch runs.
Set `interval_seconds: 60` to check the queue every minute. All Tasks of each selected branch enter the same claim.
Existing gate receipts and `lane/bin/land.sh` protect the push.
Set `workflow_timeout_seconds` to configure the workflow deadline in seconds. The default is 3600.
The launcher preserves the source workflow and applies the deadline to a temporary definition for that run.
The shared timeout anchor also sets the shell budget. Source helpers keep their original directory.
Only a workflow with `vars.CONFIGURED_TIMEOUT_PROTOCOL: '1'` accepts this override.
This protocol requires source helper paths to use `CREW_FLOW_WORKFLOW_DIR` instead of the temporary definition directory.
Native `on_timeout` runs `failed` once to release claims and clean the integration checkout.
The configured gate timeout also bounds each command, including repository hooks.
Set a repository `cleanupCommand` when Docker can create files that the host cannot remove.
Lander uses it after `EACCES`, `EPERM` or `ENOTEMPTY` and a checkout identity check. The command receives `LANDER_CHECKOUT`.
Node can report `ENOTEMPTY` after it encounters restricted contents on macOS.
The command must remove the checkout or its contents. Lander removes an empty checkout after the command succeeds.

## Failures

Set repository `branchCheckCapacityCommand` to executable arguments to check isolated branches in parallel after a red full gate.
The command reads the existing tooling capacity and returns JSON with a nonnegative integer `free`.
It receives `LANDER_REPOSITORY`. The engine does not reserve tokens or replace the test runner lock.
Each wave starts at most `free` branch units. Zero waits for the next capacity read.
For failed files, Lander finishes the current wave before it starts a full check of the remaining branches.
Each failed sample in that wave must reproduce all original failures. A mismatch keeps the normal search.
If the reduced batch fails tests, Lander resumes with the first untested wave within the original time limit.
Set `branchCheckPollSeconds` to change the five-second polling interval.
You must set `branchCheckTimeoutSeconds` with this command. It bounds each complete search, including capacity waits.
This budget has no default. Each gate keeps its separate `gateTimeoutSeconds` limit.
Each branch uses a private clone beside the main integration checkout, starting at the same target commit.
The engine keeps the existing branch order and verdict rules when it combines the results.
Existing commands continue to choose local execution, the cloud or the tooling queue.
Omit `branchCheckCapacityCommand` to retain serial branch checks.

Set repository `redCandidateCache` to an absolute file to remember a `BASELINE_RED` refusal.
The cache key includes the target commit, selected heads and repository check settings.
A changed key runs the checks again. Remove the configured file to repeat an unchanged candidate.
Omit this option to disable the cache.

The panel shows `full check`, `branch N/M`, `full check 2` and `landing` from existing local evidence.
An optional root `progress_command` supplies an external percentage without project values in the engine.
Set it to executable arguments. The command receives `CREW_PROGRESS_RUN_DIR` and returns JSON: `{"completed":3,"total":4}`.
The panel starts at most one probe per run and check every 60 seconds. Each probe has a 30-second limit.
Without this command, the panel reads local evidence only.

With retained branches, `repair_budget` can name the absolute Dolber config path.
Lander reads its `repairDelivery` policy. Include its exhausted tag in `exclude_tags`.
At the limit the owning AC receives the configured tag and one note for the affected Tasks.
Keep the red marker, failed checks and retained delivery on each Task.
Set `vars.STUCK_TAG` or the parent exclusion in `selection.no_parent` to cover the configured tag.
Allow AC updates and notes in the publication policy. The host derives these writes from the guarded Task releases.

A `MERGE_CONFLICT` excludes only that branch. Lander merges and checks the remaining branches.
If all branches conflict, Lander returns `TASK_REJECTED` without a gate.

A red combined check first applies the configured failed-file rerun policy, when present.
Without a verified recovery, Lander reads failed paths from `native.log` and the configured JUnit report.
It includes failed test paths and paths in their assertion messages.
It compares these paths with each included Task's changes from its merge base to its declared head.
If exactly one Task matches, Lander rejects the batch immediately without baseline or separate branch checks.
A candidate with more than one included Task can use this fast path when `noNewRed` is absent.
A candidate with one included Task or a `noNewRed` run first checks the baseline.
Otherwise, it uses the existing baseline and branch checks.
A red baseline leaves all branches pending. It does not identify a faulty Task.

### Failed-file reruns (opt-in)

Configure a repository's native test runner and report:

```json
"testReport": {"path": "results.xml", "format": "junit", "identity": "{name}"},
"notReproduced": {"command": ["/absolute/file-test-runner"], "attempts": 2}
```

The last gate must finish with exit 1 only for test failures. Every non-test check must pass.
The report must include each test's tracked file in the JUnit `file` attribute.
Crew appends one literal file argument to `command`. The runner writes a fresh report to `$CREW_TEST_REPORT_DIR`.
The rerun checks the same Git commit and tree. It must execute every original executed test in that file.
Missing, skipped, ambiguous or failing cases refuse recovery. A repeated failure keeps the existing red path.
At most two samples run per failed file. Every sample must pass before Crew accepts `not_reproduced`.
The receipt preserves the initial red result, file names, rerun results and hashes of their reports and logs.
`gates.mjs verify` validates this proof before `land.sh` can push. Assertions, test timeouts and repository hooks stay unchanged.
Omit `notReproduced` to retain the existing behavior.

### No new red (opt-in)

A repository can allow landing on a red target when the candidate adds no test failure:

```json
"testReport": {"path": "junit/report.xml", "format": "junit", "identity": "{classname}.{name}"},
"noNewRed": {"testCommand": "<the exact last entry of gateCommands>"}
```

The last gate command is the designated test command. Every earlier command must pass.
Its runner must write a complete fresh JUnit report to `$CREW_TEST_REPORT_DIR/<path>`.
Exit 0 means every test passed. Exit 1 means the run completed with test failures only.
Any other exit, a timeout, a missing, stale or ambiguous report, or a report that disagrees with the exit refuses.

`lane/bin/no-new-red.mjs` compares the candidate receipt with the red baseline receipt of the same target tree:
the same commands, report settings and scope; every test executed on the baseline is executed on the candidate;
no new skipped test; the candidate failures are a subset of the baseline failures.
The batch, the separate branch checks, the combinations and a target rebuild use the same comparison.
Before the push, `gates.mjs verify` compares both receipts again from a digest-bound proof,
and `land.sh` refuses unless the target still equals the baseline target. Tests do not run again for the proof.
Lander records nothing as an accepted test result. Without `noNewRed`, a red baseline stays `BASELINE_RED`.
Lander can select focused tests from the failed test records of a full gate.
It uses only a receipt that matches the checked commit. Each focused check records its own commit and test outcomes.

For a green baseline, Lander checks each branch on the target alone.
An isolated gate failure can mark the branch `BRANCH_GATE_FAIL`.
When bisection identifies a branch that also fails alone, Lander excludes that branch and all its Tasks.
It runs one full check on the remaining branches within the existing time budget.
The same `noNewRed` policy applies if enabled. A failed confirmation stops the search and prevents the push.
A red combination without an isolated failure stays blocked with `CANDIDATE_NOT_GREEN`.
Lander keeps the full gate receipt for that batch. The batch cannot push.

Previously checked exact candidates reuse their receipts.
After a cached candidate is restored, its configured setup restores ignored dependencies before the push. Full checks do not repeat.

A failed branch receives `vars.FAILED_DATA`, a cleared delivery field, and an evidence note.
The patch must use the project's native fields. It cannot override the assignee, commit, repository, or delivery metadata.
Original remote branches remain available for repair.
Set `retain_failed_delivery: true` to keep the branch for a separate repair claim.
For returns without Task tags, set only `stage` in `vars.FAILED_DATA`. Use the Dolber working stage.
Use a different Lander selection stage. Configure `repair_budget` and `retained_runs_folder`.
Lander changes the pending delivery state to `repair` and preserves the branch, head, commit and evidence.
Existing policies with failure tags still merge those tags into the Task. Include each configured tag in `exclude_tags`.
Require new checks and review before resubmission.
Medulla removes old run folders, and the Dolber repair needs the evidence of the failed run.
Set `retained_runs_folder` to an absolute folder. A run that leaves a Task red copies `input.json`, `lander.json` and the gate logs under `checks/` to `<retained_runs_folder>/<run id>/artifacts/`. The `setup-*` folders stay out.
The evidence of a Task stays while the Task is red. It goes when the Task lands.
With `repair_budget`, the folder must be in `evidenceFolders` of that Dolber `repairDelivery` policy.
A moved target permits one rebuild and a new full check.
The rebuilt candidate replaces the previous failure map. A second move leaves the remaining work pending.
A moved or unavailable branch stops the whole batch before the push.
Its pending delivery stays unchanged with an evidence note.
With `repeat: true`, Lander retries that pending head each interval until the producer records a current reviewed head.

The backend can resolve migration number collisions with a private command:

```json
"migrationRenumber": "node /private/crew/scripts/lander-renumber-migrations.mjs"
```

Configure the command only for repositories that need it. The previous `migrationPaths` batch limit no longer applies.
Lander processes branch tips in queue order. It merges each branch without a commit first.
If a branch adds numbered SQL files under `packages/db/migrations/`, Lander calls the command in the candidate checkout.
The environment supplies three pinned commits: `LANDER_MERGE_BASE`, `LANDER_MERGE_TARGET`, and `LANDER_MERGE_HEAD`.
The target is the candidate before this branch. The base is its merge base with the branch head.
The command resolves migration files and stages its changes. It must leave other conflicts unresolved.
Exit 1 excludes the branch. A command failure alone cannot prove a target conflict. Exit 125 or an interrupted command stops the batch with `GATE_INTERRUPTED`.
Lander restores the candidate after a failed command. It commits a resolved merge with the message `Renumber migrations`.
The merge preserves the original branch ancestry. All Tasks of the branch stay together.
The command checks the journal and snapshot without package setup or test runs.
Lander runs the existing setup and full gate after the final branch. That gate retains the complete migration lint.

Tasks that share `delivery.branch` form one branch unit.
Before parallel branch checks, Lander compares each single-task unit with the pinned target.
It skips the branch check only for a proven conflict when both remote refs still match.
If migration renumbering is enabled, paths under `packages/db/migrations/` cannot prove a conflict on their own.
All remaining units keep their normal checks.

Lander merges the descendant heads first and keeps every Task in that unit together.
A merge conflict excludes the whole unit. Lander checks that unit separately against the original target.
If only the combination conflicts, Lander defers the unit with `BATCH_INTERACTION` and continues with independent branches.
After a push, Lander retries a deferred merge on the published target in an isolated checkout.
It uses the same migration policy and does not start a build. It checks the remote target and branch before and after the merge.
A confirmed conflict returns the whole unit for repair in the same report. Other deferred Tasks keep their stages, delivery data and repair budgets.
The migration batch limit never triggers this check.
Only a conflict on the target itself can return a head with `MERGE_CONFLICT`.
Before it prepares the result, Lander checks that the target and branch still point to the tested commits.
After a partial landing, Lander verifies the conflict again on the new target with Git.
If a reference changes independently or is unavailable, the Task stays pending for a fresh check.
When some units land and each remaining Task has a failure or a deferral reason, the publication reports `PARTIAL_LANDING`.
After claim release confirms publication, that result routes to normal cleanup.
An uncertain target, unresolved publication, or missing failure reason still fails the run.
The hourly report counts `PARTIAL_LANDING` separately.

Lander starts the optional `afterLanded` command at most once per run for `LANDED` or `PARTIAL_LANDING`.
The push must succeed and advance the configured target. Confirmed publication must archive a Task from the landed branches.
The delivered Git tree must match the passing gate receipt. Lander checks the receipt digest again before starting the command.
The command receives the repository path, delivered commit, receipt path and SHA-256 digest.
Cleanup skips earlier runs without this evidence.

The next run selects a fresh batch through the configured queue order and reads the current target again.
The rejected Task retains its configured failure fields and repair evidence. Other Tasks remain pending.
After confirmed rejection publication and claim release, `ac-completion.mjs` emits `TASK_REJECTED` and routes to normal cleanup.
Successful cleanup ends the run successfully. The result stays blocked, and no Task receives a landing or acceptance result.
An unresolved publication, another blocked reason, or a cleanup error still fails the run.
An uncertain native write requires receipt recovery before another claim.
A landed Task does not prove criterion acceptance. The workflow never writes a passing acceptance result.

## Complete a criterion after landing

Set `ac_completion` to enable the Lander completion step. Omit it to keep completion disabled.
Configure the native type names, the Task relation and the terminal stages:

```json
{
  "DONE_TASK_STAGE": "done",
  "ac_completion": {
    "kind": "ac",
    "task_kinds": ["task"],
    "test_kinds": ["test"],
    "relation": "parent",
    "done_stage": "done"
  }
}
```

Include the criterion kind in `publication.update_kinds` and permit `save_object`.
Use `parent` for containment, or a configured native relation from each Task and Test to its criterion.
Lander checks the current children after confirmed Task publication. Every live Task must be done and unassigned.
Each AC reference to a native Source type needs a linked Source, even when the schema makes that reference optional.
Tasker applies the same check before it plans work or completes the AC. An AC without Sources stays at its current stage.
Every current Test must have a passing result and a full tested commit. The server criterion tone must be green.
Archived landed Tasks remain archived. Lander preserves Test results and human acceptance.
An atomic batch checks live child revisions with empty saves before the criterion stage save.
Lander reads the children again after publication. A new unfinished Task or changed result restores the prior stage.
A concurrent owner edit prevents that restoration. The existing `lander.json` retains requests and unresolved outcomes.
After a lost response, Lander repeats the saved request ID before it checks completion or restores the prior stage.
The completion step preserves the original Task publication signal when its files or service are unavailable.
It emits `TASK_REJECTED` only for a confirmed rejection with released claims, no accepted heads, and no landing.
The native 100-operation batch limit applies. An oversized completion remains deferred without a partial write.

## Hourly report

Run `node lander/report.mjs /absolute/lander.json` from an existing timer.
The command only reads the pending queue and local run evidence.
It prints pending branch counts, batch sizes, outcome codes, and measured push-to-landing seconds for the last hour.
A missing timestamp remains unmeasured. An unconfirmed native publication remains explicit in the report.

## Monitor

```sh
sh lane-launcher/lander-status.sh /absolute/lander.json /absolute/run-stats.jsonl
```

The optional JSONL file is the existing run collector output.
The monitor shares Dolber's table renderer and reads native run files every five seconds.
It shows the claim time, distinct branch count, Task IDs, current stage, outcome, and elapsed time.
An active build shows `full check` when its gate artifacts exist.
Green requires confirmed target ancestry and native publication. The monitor writes no data and takes no dispatcher lock.
Use `--once` to print one snapshot without an interactive screen.

### Account for time in a resource queue

Set both `checkExecutionSeconds` and `checkWaitSeconds` on a repository to enable the check clock.
The first limit includes setup, diagnosis and publication. The second caps total credit across the run.
Set the outer `workflow_timeout_seconds` to cover both budgets and workflow overhead.
The engine limits the deadline to the earlier of the workflow limit and the execution limit plus verified waits.
Without these settings the existing wall clock applies. Keep the gate and branch limits.
A controlled resource command can use its separate wait allowance in its deadline estimate.
The allocation marker still starts its command timer. Keep the first allocation time across all shards.

The trusted command receives a unique `CREW_GATE_TIMELINE_FILE` for each invocation.
Write one complete JSON object atomically before exit. Use `schema: 1`, `complete: true`, and arrays `wait` and `work`.
Each pair contains the start and end in Unix milliseconds within this command.
Include every shard, including preparation and execution in work. Omit the file on reuse or incomplete evidence.
The engine accepts at most 4096 intervals per array and 256 KiB per file.
It counts overlapping waits once and subtracts concurrent work, including work in other branch workers.
Missing or invalid timing earns no credit. A restored gate prefix earns no new credit.
The gate must finish within the resulting budget. The retry still reserves all commands, push time and 60 seconds.

### Resume an isolated batch

A unique path in a failed report or a test fixture can select the first sample.
Only a verified failure can exclude a branch. An incomplete sibling sample does not cancel that proof.
Lander saves the remaining addresses, branches, heads and required cases in the runs folder before the next full gate.
The queue and the worker must agree on every saved member. A missing or changed member blocks the continuation.
The record keeps the original run and all its pinned inputs. The original branch count must meet the configured minimum.
Only the exact continuation can start below the minimum size. New batches keep their configured minimum.
A successful full gate must also confirm the saved cases before landing.
An interruption keeps the record. Only a confirmed return to repair ends that continuation before landing.
The next independent batch must meet the configured minimum.
