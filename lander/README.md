# Lander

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
Set `batch.max_wait_seconds: 900` and `batch.age_field: "data.delivery.pushed_at"` to flush smaller batches after 15 minutes.
Alternatively, set `batch.flush_when_idle` to an absolute producer lock glob, such as `/path/to/producer/runs/*/worker.lock`.
Each `*` matches one directory segment. Below `min_size`, Lander waits until no matching worker PID is alive.
Missing or unreadable run state blocks this flush. A missing producer root also blocks it.
The host queue and flow preparation both check the locks. They do not remove them.
When configured, this condition replaces the age condition for smaller batches.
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

With retained branches, `repair_budget` can name the absolute Dolber config path.
Lander reads its `repairDelivery` policy. Include its exhausted tag in `exclude_tags`.
A red branch at that budget receives the tag and an owner review note.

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
`gates.py verify` validates this proof before `land.sh` can push. Assertions, test timeouts and repository hooks stay unchanged.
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

`lane/bin/no_new_red.py` compares the candidate receipt with the red baseline receipt of the same target tree:
the same commands, report settings and scope; every test executed on the baseline is executed on the candidate;
no new skipped test; the candidate failures are a subset of the baseline failures.
The batch, the separate branch checks, the combinations and a target rebuild use the same comparison.
Before the push, `gates.py verify` compares both receipts again from a digest-bound proof,
and `land.sh` refuses unless the target still equals the baseline target. Tests do not run again for the proof.
Lander records nothing as an accepted test result. Without `noNewRed`, a red baseline stays `BASELINE_RED`.
Failure attribution reads paths and simple quoted SQL identifiers from failed native blocks and failed JUnit cases.
It matches missing SQL objects against changed SQL and database schema source files in each pinned Task head.
A schema source must be under a `db` or `database` directory. HTTP route schemas are excluded.
Missing columns need `of relation` context and a matching CREATE TABLE, ALTER TABLE, or CREATE INDEX statement.
A column name alone cannot identify a branch.
Function errors use PostgreSQL `name(argument_types)` syntax. Only literal simple type signatures supply function matches.
Complex signatures keep ordinary checks. PostgreSQL notices that end with `, skipping` do not supply SQL evidence.
Quoted SQL identifiers and qualified names match as the same name. Identifier prefixes do not match.
Unchanged files, deleted files, symlinks, passing cases, and skipped cases do not supply SQL content evidence.
The existing path rule stays active. Lander combines both evidence sources.
It stops before baseline checks only when their matches identify one branch unit.
Several matching branch units keep the normal baseline and separate branch checks.

For a green baseline, Lander checks branches separately and then checks their combinations.
The first `BRANCH_GATE_FAIL` or `INTERACTION_*` stops the run with `TASK_REJECTED`.
No branch lands in that run.
An interaction failure identifies the last added member of the failed combination.
Previously checked exact candidates reuse their receipts.
After a cached candidate is restored, its configured setup restores ignored dependencies before the push. Full checks do not repeat.

A failed branch receives `vars.FAILED_DATA`, a cleared delivery field, and an evidence note.
The patch must use the project's native fields. It cannot override the assignee, commit, repository, or delivery metadata.
Original remote branches remain available for repair.
Set `retain_failed_delivery: true` to keep a failed branch pending for a separate repair claim.
In this mode, `vars.FAILED_DATA` must preserve the stage and supply nonempty `tags` included in `exclude_tags`.
Lander adds these tags to the existing tags. It preserves the delivery branch, checked head, commit and failure evidence.
The ordinary Dolber still skips pending delivery. Repair must produce a new reviewed and checked head before resubmission.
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

Only `finik-backend` can configure this command. The previous `migrationPaths` batch limit no longer applies.
Lander processes branch tips in queue order. It merges each branch without a commit first.
If a branch adds numbered SQL files under `packages/db/migrations/`, Lander calls the command in the candidate checkout.
The environment supplies three pinned commits: `LANDER_MERGE_BASE`, `LANDER_MERGE_TARGET`, and `LANDER_MERGE_HEAD`.
The target is the candidate before this branch. The base is its merge base with the branch head.
The command resolves migration files and stages its changes. It must leave other conflicts unresolved.
Exit 1 rejects that branch with `MERGE_CONFLICT`. Exit 125 or an interrupted command stops the batch with `GATE_INTERRUPTED`.
Lander restores the candidate after a failed command. It commits a resolved merge with the message `Renumber migrations`.
The merge preserves the original branch ancestry. All Tasks of the branch stay together.
The command checks the journal and snapshot without package setup or test runs.
Lander runs the existing setup and full gate after the final branch. That gate retains the complete migration lint.

Tasks that share `delivery.branch` form one branch unit.
Lander merges the descendant heads first and keeps every Task in that unit together.
A merge conflict excludes the whole unit. A gate or interaction failure still rejects the batch.
When some units land and every excluded Task has a failure reason, the publication reports `PARTIAL_LANDING`.
After claim release confirms publication, that result routes to normal cleanup.
An uncertain target, unresolved publication, or missing failure reason still fails the run.
The hourly report counts `PARTIAL_LANDING` separately.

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
