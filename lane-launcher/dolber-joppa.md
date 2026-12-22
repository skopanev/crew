# Dolber with Joppa Tasks

Run from the Crew directory:

```sh
sh ./lane-launcher/dolber-joppa.sh ./lane-launcher/my-project.json --dry-run
sh ./lane-launcher/dolber-joppa.sh ./lane-launcher/my-project.json --once
sh ./lane-launcher/dolber-joppa.sh ./lane-launcher/my-project.json
```

Copy `dolber-joppa.example.json` to your local config. Local JSON configs are ignored by Git.
Set the workspace, repositories, writable paths, checks, mounts, image and lane limit there.
One authenticated worker can serve all lane slots. Set their number with `limit`.
Keep credentials outside every mounted directory.

Set `joppa.excludeTags` to the tags that stop work, for example `["needs-owner", "needs-policy"]`.
Dolber skips matching Tasks and their tagged ancestors during selection.
Set `joppa.parentStage` to the implementation stage of acceptance parents, or a list of allowed stages.
When omitted, Crew does not restrict acceptance stages. Repair Tasks retain their separate repair policy.
The native Task query applies these stages through `has_parent` during selection and aggregate counts.
An unsuitable parent excludes the Task before a run directory or claim exists. Task stages stay unchanged.
The claim checks the same native parent filter with the selected Task revision.
Native `has_parent` and `no_parent` filters are also accepted in configured selections.
All dashboards use the same header order: step, running lanes, pace, available work and reasons for idle lanes.
Native counts show claimed Tasks, excluded tags, blocked dependencies and unsuitable parent stages when capacity is free.
The header shows one main plain reason, without input prefixes or claimed counts. Gate limits take priority over ready work.
Set `idle_reason_labels` to customize display text, with optional `{count}`, `{current}` and `{limit}` placeholders.
On refusal, a dispatch command can log one JSON object with `reason_code`, `reason_current` and `reason_limit`.
Crew reads only output from that gate attempt. It shows the supplied counts without changing the gate result.
Reason counts describe separate constraints and can overlap.
A claimed lane checks those tags at startup and before push.
Its claim captures the configured tag list. Existing workers keep their captured list.
A tag added after publication does not prevent the lane from recording the actual result.

## Execution

Dolber and the planner queue use the same Node.js MCP client. Their queue calls do not start a Python process.
Dolber selects available Tasks whose repository resolves to a configured repository ID. See `taskFields` below.
Joppa project membership does not filter Tasks. Dolber skips unknown or ambiguous repositories without changing the Task.
By default, it opens a Herdr tab in the current workspace.
Set `"launchLanes": true, "lanes": "headless"` to start the same worker without a tab or Herdr connection.
`lanes` accepts `"herdr"` (default) or `"headless"`. `launchLanes: false` still means preview.
Both modes keep the dispatcher dashboard. The worker claims the exact Task before preflight or Docker.
Headless workers write their output to the existing run folder's `output.log`, without a separate log file.
`closeTabOnExit` applies only when the run has a pane.
Change `lanes` while the dispatcher runs to apply the mode to new workers at the next config reload.
Existing workers keep their saved config, claims and slots. Stopping the dispatcher does not stop these workers.
A claim refusal stops that worker. An uncertain claim remains reserved until you inspect it.
The continuous dispatcher still checks for other work.

Set `preLaunch` to run a host command before each worker claims its Task or starts the lane:

```json
{"preLaunch":["/absolute/bin/prepare-host","--cleanup"],"preLaunchTimeoutSeconds":60}
```

Crew executes this argument array directly, without a shell. Omit it or set it to `null` to disable it.
The command runs in the launch directory. `CREW_DISPATCHER_ID` gives the dispatcher ID. `CREW_RUN_DIR` gives that directory.
The host environment remains available. Both output streams go to `pre-launch.log` there.
`preLaunchTimeoutSeconds` defaults to 60. A timeout or worker interruption kills the command's process group.
The dashboard shows `PRE_LAUNCH_FAILED`, `PRE_LAUNCH_TIMEOUT` or `PRE_LAUNCH_ABORTED` if the command does not succeed.
For a new unclaimed run, failure starts no lane and makes no Task mutation.
The hook applies to Herdr and headless workers. Preview and dry-run do not execute it.

Set `hostMaintenance` to run a periodic host command in the continuous dispatcher:
`{"hostMaintenance":{"command":["/absolute/bin/cleanup"],"intervalSeconds":30,"timeoutSeconds":120}}`.
The first command starts after the interval. Commands never overlap in one dispatcher.
Output appends to `stateDir/host-maintenance.log`. A failed command retries after the next interval.
Stopping the dispatcher stops the command process group. Preview, monitor and once modes do not run it.
Config reloads apply to the next command. Omit this option to disable maintenance.

Set `dispatchGate` to check admission before Task selection and each Task claim attempt:

```json
{"dispatchGate":["/absolute/bin/check-admission","/absolute/project/config.json"],"dispatchGateTimeoutSeconds":60}
```

A successful general check can print one JSON line with exclusions.

```json
{"selection_exclusions":{"repository":["sample-repository"],"$address":["task:example1"],"$parent":["ac:example2"]}}
```

Use arrays of unique nonempty strings. The engine sets `DISPATCH_GATE_PARENT_EXCLUSIONS=1` for all gate calls.
The reserved keys `$address` and `$parent` match the full Task address and the full direct parent address.
Either match skips the Task. The engine continues in queue order.
Other keys name data fields without the `data.` prefix. This includes `address` and `parent`.
The engine adds only data constraints to `data_none` in the original Task query and each tier.
It preserves configured filters, repository definitions, order and the single lane limit.
Before each claim attempt, the gate runs again. The engine checks fresh selected Task data against its exclusions.
An excluded retry preserves any existing ambiguous claim request for inspection. It does not mark that claim as rejected.
The general check permits an absent record or empty object. Duplicate or malformed exclusion records stop admission.
Nonzero gate exits retain the existing global refusal and diagnostic behavior.

Set `dispatchGateCandidates: true` to check each eligible Task before preflight, including preview.
The default is false. This option requires `dispatchGate`.
The general check runs first without `DISPATCH_GATE_CANDIDATE`.
For a candidate, the engine calls the same command with this extra environment variable.

```sh
DISPATCH_GATE_CANDIDATE='{"$address":"task:example1","$parent":"ac:example2"}'
```

Return one JSON record with only node exclusions, for example `{"selection_exclusions":{"$parent":["ac:example2"]}}`.
Return `{"selection_exclusions":{}}` to allow the candidate. Exit with code zero in both cases.
A missing record, a data key or a command failure stops the current selection or claim.
The engine remembers exclusions during one search. It skips other Tasks under an excluded parent without another command.
Each claim attempt repeats the general check and reads the current Task.
If the general check permits the Task, the command checks its current address and parent again.
An exclusion at this point stops that claim. The next cycle starts a new search.

Crew executes the argument array directly. Omit it or set it to `null` to keep the existing behavior.
The selection check runs before `nextTask`, including preview and dry-run.
The claim check runs after `preLaunch` and the claim reads, immediately before each mutation attempt, including transport retries.
Both checks use the same host command runner as `preLaunch`.
The command runs in the dispatcher state directory during selection and the launch directory during a claim.
`CREW_RUN_DIR` names that directory. `CREW_DISPATCHER_ID` gives the dispatcher ID.
Both output streams append to `dispatch-gate.log` in that directory, with mode `0600` for new logs.
`dispatchGateTimeoutSeconds` defaults to 60 and accepts integers from 1 to 2147483.
A timeout or interruption kills the command's process group.
A nonzero exit, execution error, timeout or interruption prevents the selection or claim attempt.
A failed general check stops selection before the queue search. Candidate checks reserve no lane. The next dispatcher cycle can check again.
First claim refusal saves no claim request and leaves no uncertain Task reservation.
A refused retry preserves the saved claim request and its uncertain reservation after a lost response.
The error names are `DISPATCH_GATE_FAILED`, `DISPATCH_GATE_TIMEOUT` and `DISPATCH_GATE_ABORTED`.
Workers keep their saved config. Restart existing workers to apply a new hook.
Crew does not interpret project state files. The command supplies the admission decision.
The check and the remote mutation are separate operations. A state change between them can still permit a mutation.

Set `preLaunchSecrets: true` to let the hook provide private files to one lane.
The hook then runs in a private temporary directory outside the configured shared mounts.
`CREW_RUN_DIR` names this directory. It contains a copy of `launch.json`.
The hook can write `mounts.json` there:

```json
[
  {"host_path":"/absolute/CREW_RUN_DIR/token","container_path":"/run/secrets/cloud","mode":"0600"}
]
```

Use absolute regular file paths inside that private `CREW_RUN_DIR`.
Container paths must be outside `/workspace`. Symbolic links, hard links and duplicate mount targets are refused.
The worker enforces file mode `0600` and passes each file through Medulla's read-only `--mount-file HOST:CONTAINER` option.
Use a Medulla release that supports this option. File contents never enter environment variables or launch arguments.
For a non-root image user, the file owner UID must match the image UID.
A mismatch stops the worker before its Task claim. Crew does not loosen file permissions or require host `chown` privileges.
Keep each file unchanged while the lane runs.
The worker stops its lane containers, then removes the entire private directory in `finally`.
This includes successful runs, failed runs, hook failures and startup failures.
Without `mounts.json`, the worker adds no file mounts. Without the opt-in, existing hook behavior stays unchanged.
Logs still go to the original launch directory. The worker does not copy hook files into the source or artifact mounts.

Each host keeps its own state directory, worktrees and `sharedLockDir`. Separate hosts can use the same dispatcher ID.
Two dispatchers can select one Task, but only one revision-checked claim succeeds. The other worker stops before Docker.
The lane limit applies to each host, not to the workspace total.

`sharedLockDir` serializes target landing on one host. Git rejects stale target updates between hosts without a distributed lock.
An explicit target rejection uses the existing refresh and gate retry. A later remote descendant still confirms the landed candidate.
A lost push response remains uncertain and does not trigger automatic republication.

The repository config supplies the writable paths. Task text cannot replace those paths.
When Dolber selects a Task, the dashboard shows criterion progress and successful runs in the last 60 minutes and 24 hours.
One grouped count uses criterion types and the filter's parent and depth. It does not apply the Task stage filter.
The run counts include only confirmed completions with exit code zero. Queued branches do not count as completed runs.
Redraws and checks at full capacity keep the last progress line. They make no progress query.
The dashboard shows refused Tasks and their reason.
Set `selectionNotify` to send each refusal once through the existing Agntbus MCP endpoint:

```json
{"selectionNotify":{"mcpCommand":["/absolute/bin/mcp-remote","http://localhost:<configured-port>/mcp","--header","Authorization: Bearer ${CREW_AGNTBUS_TOKEN}"],"tokenFile":"/absolute/private/agntbus.token","to":"project/crew"}}
```

Read the endpoint from the host harness configuration. Provision a separate Agntbus role key on that host.
Keep the key file outside Git with mode `0600` in a private directory with mode `0700`.
The MCP child receives the key through its environment. The dispatcher does not use an agent session or a model.
The dispatcher records confirmed message IDs in `stateDir/selection-alerts.json`. A changed Task revision or reason sends a new message.
An unavailable bridge shows `SELECTION_NOTIFY_FAILED`. It does not stop other eligible Tasks.

Set `joppa.claimRetryDelaysSeconds` to retry a claim after a transport failure, for example `[5, 15, 35]`.
The list gives the delays and the maximum retry count. Omit it, or use `[]`, for no retries.
Each delay must be a positive integer that fits a Node.js timer.
The configured waits keep the lane slot occupied.
Crew repeats the saved request with the same actor, `request_id` and operations. It never creates a replacement claim request.
Joppa stores immutable receipts with the transaction. An identical replay returns that receipt instead of applying another mutation.
The worker confirms the live Task assignee and exact saved revision plus one before startup. Docker does not start during retries.
An authored Task edit between the claim and readback leaves the claim uncertain. Comments do not change the Task revision.
User stop cancels the RPC or delay. Application refusals, malformed receipts and maintenance responses do not retry.
HTTP gateway errors, including 502, 503 and 504, retain the existing uncertain handling.
After an earlier transport failure, a later refusal needs readback proving every original revision advanced and this run owns no Tasks.
An unchanged revision cannot rule out a delayed original request, so it remains uncertain.
Otherwise the claim remains uncertain and reserved. Exhausted retries also retain the existing uncertain state.
The existing `launch.json` records each failure's time, thrown message and numeric RPC code when available.
Crew does not store connector stderr or login data. Existing workers keep their saved retry config.

The queue checks blocking `depends_on` targets on each Task and its ancestors.
Archived targets satisfy a dependency. A live Task needs `data.stage: done`; other live targets need a green status.
The queue skips completed Tasks. The claim also refuses them.
Set `joppa.filter` to narrow Task selection with native Joppa filters. For example:

```json
{"joppa": {"filter": {"data": {"stage": "to_implement"}}}}
```

The project supplies the field names and values. Crew has no stage vocabulary for this filter.
Joppa evaluates `data` with JSON containment, including nested objects and arrays. Array containment requires every listed value.
The other supported native filters are `parent`, `depth`, `status`, `owner` and `assignee`. All filters must match.
Omit `filter`, or set `{}`, to keep the current selection. A field typo can give zero matches.
The available count respects the filter. Held counts and Requirement finalization still use the full inventory.
Before a claim, Crew checks every selected Task against the same filter and its current revision.
A mismatch returns `TASK_FILTER_MISMATCH` before a claim write or Docker. A changed revision refuses the atomic claim.
Computed status can change without a Task revision. This filter does not lock the state of other nodes.
Existing dependency and contract guards still apply. The filter grants no write access and does not change Task data.
Local revision pins must be positive integers. Remote dependencies retain their access and revision checks.

Set `taskFields` to tell Crew where a Task names its repository. Crew has no default label:

```json
{"taskFields": {"repository": "body:Repository"}}
```

`body:<label>` reads a line that starts with `<label>:`. `data:<field.path>` reads a text field of the Task data.
Structured Tasks follow the same mapping. Each field has one source.
Without a value, Crew uses the sole configured repository. With several repositories, the queue skips the Task.
An explicit value must name a configured repository. Two repository declarations are refused.
A Task that names only an unknown repository belongs to another dispatcher and is skipped.
Set `repositories[].paths` to the writable roots inside that repository. The default is `["."]`.
Selection, claim, Requirement delivery and the dependency guard use the same resolver.
The lane reads a snapshot of the claimed Task. Joppa credentials stay on the host.
The snapshot includes the direct parent as acceptance context. The Task contract defines the execution scope.
Completion checks that both authored documents remain unchanged.
The existing lane runs discovery, implementation or verification, configured checks and independent review.

`delivery: "branch"` publishes the checked candidate to `ticket-<execution-id>-<run-id>`. It does not merge or deploy.
Branch publication keeps each Task present and unassigned. It does not complete or archive the Task.
Set `pendingDeliveryData` to the native data patch for this handoff, such as a configured waiting stage.
After Joppa confirms the handoff, the run records `DONE` and the dashboard shows it in green.
Set `branchSuccessStatus` to change this run status. It defaults to `DONE`.
The Task keeps `data.delivery.state: "pending"` until Lander integrates the branch.
Readers treat the old run status `PENDING_LANDING` as `DONE`.
Crew records `data.repository`, the checked `data.commit`, and `data.delivery` with the branch, head, target and run.
The delivery state is `pending`. Dolber and the bundled planner leave this execution handoff to Lander.
Change a Task's pending delivery only through an explicit recovery or a new implementation handoff.
Branch delivery requires `reviewCommands` and reuses their passing receipt before the branch push.
Lander runs the full `gateCommands` on the combined target candidate before it completes the Tasks.
A pending Task leaves this handoff when Lander archives it after landing, or an operator explicitly clears `data.delivery`.
A failed branch clears this field with the configured failure patch. It can then return to planning or development.
`delivery: "target"` lands the candidate on the configured `targetBranch`.
`delivery: "requirement"` keeps one branch for each Requirement and repository.
Each Task uses that branch and merges the current target before implementation.
Each Task runs `reviewCommands` and expert review before publication.
Set `reviewCommands` to lint and focused tests for the Task change.
Intermediate Tasks complete on the Requirement branch. They do not run full gates or `afterLand`.
The last Task runs full `gateCommands` under the shared target lock before target delivery.
Crew checks the live Task set again before this push. A changed set or active planner prevents delivery.
Failed final gates retain the last Task checkout and block that Task.
The failed Task does not publish its changes to the shared Requirement branch.
The planner must create scoped repair work. Crew does not reopen completed Tasks.
If retirement leaves only completed Tasks, Crew selects the unpublished Requirement branch for finalization.
This run executes full gates and target delivery without a Task claim or agent nodes.
A failed finalization records one Requirement note request per source head, target head and Task context.
Merge conflicts and failed full gates wait until the source, target, or Task context changes.
Other failures retry after 60 seconds. Existing run results supply the retry time.
A repeated finalization checks target ancestry under the lock and skips checks and push if the code already landed.
This mode requires `sharedLockDir` and a server-enforced read-only `joppa.readerTokenFile`.
Crew mounts a temporary copy of that reader token. Worker mutation tokens stay on the host.
The host confirms the remote SHA before it saves `data.commit`, removes the assignee and sets the completion stage.
The same batch archives the Task at the saved revision. `DONE_TASK_STAGE` defaults to `done` and must exist in its schema.
An older saved completion without a stage stops with `LEGACY_COMPLETION_REQUEST` before another mutation.
Crew preserves its request ID and payload. Inspect its receipt before recovery. It does not replay a stage-less archive.
The command sends that SHA in `commit`. The host then checks the returned Task commit.
An existing-code check sends the verified remote SHA. It does not create a commit.
A completed Task records delivered work. Criterion test results decide acceptance separately.
Each nonempty Requirement head must match a current DONE Task publication before another run adopts it.
Crew also checks the Task holder, contract and planning ownership immediately before an intermediate push.
After any failed intermediate run, Crew checks the remote Requirement head.
If it changed, Crew records `REQUIREMENT_HEAD_UNCONFIRMED` in the log and a Requirement note.
Inspect the saved completion request. Retry that request only when its Task contract remains unchanged.
If the contract changed, the operator must restore the prior Requirement head. Crew never force-pushes a rollback.
For target delivery, it also accepts the checked SHA as an ancestor of the current target.
Joppa `done` records execution. It does not accept the AC or Requirement.

### Covered criteria

With `joppa.coversReference`, a claimed Task can cover other criteria of its Requirement.
Before the claim, each covered criterion must be present, without assignee and without unmet dependencies.
Otherwise Dolber claims nothing and reports `COVERED_CONTEXT_NOT_READY`.
After the claim, Dolber reads each covered criterion again and stores its revision and digest as acceptance context.
A change in this window releases the claimed Tasks before startup with the same code.
The startup guard and completion require each saved acceptance context unchanged and without unmet dependencies.

## Failure

Dolber writes the configured `FAILED_TASK_STAGE`, removes the assignee and adds a failure note in one atomic batch.
If `artifacts/split.md` contains text, that batch adds a separate proposal note for each failed Task.
The note ID is `crew-split-<run UUID>`. Its `CREW_SPLIT` prefix distinguishes it from the unchanged failure note.
The proposal note holds at most 4000 Unicode characters, including that prefix.
Truncated notes end with `…[truncated, full split.md in run artifacts]`. The full text stays in `split.md`.
Missing, blank or linked proposal files add no note. Success ignores the proposal.
Saved requests retain their original proposal text. Confirmation requires both notes in the tracker readback.
The run artifacts remain `failure.txt`, optional `split.md` and workflow-owned `plan-outcome.json`.
This applies to startup errors, timeouts and implementation failures.
Admission rejection before lane startup only releases the revision-checked claim.
Examples include active planning, a changed Requirement head and an unpublished dependency. No failure automatically returns a Task to a working stage.
A person or an authorized role must change its stage before another implementation attempt.
The native `joppa.filter` controls selection. Its `data.stage` must list working stages and exclude `FAILED_TASK_STAGE`.
Crew refuses a missing or overlapping stage filter before claims. It adds no `data.hold` filter.
An uncertain claim or outcome stays held until inspection confirms the result.
The reservation holds only its Tasks. Other Tasks of the same Requirement and repository can run within the lane limit.
Unused and unchanged worktrees are removed. Failed worktrees with changes remain for recovery.
A lost completion response requires inspection. Do not rerun code which was already published.
Completion failures also write a Joppa note. Branch delivery uses a separate candidate branch for each retry.

## Config fields

| Field | Purpose |
|---|---|
| `FAILED_TASK_STAGE` | Required failure stage. It must exist in each native Task type and cannot be `done`. No default |
| `DONE_TASK_STAGE` | Completion stage before archive. Defaults to `done`. It must be editable in the Task schema and differ from the failure stage |
| `limit` | Maximum concurrent lanes, independent of the number of authenticated workers |
| `vars` | Optional workflow values declared in `workflow.vars`. Keys match `[A-Z_][A-Z0-9_]*`; values are strings without NUL. Host-owned keys are refused. Defaults to `{}` |
| `joppa.workers` | Authenticated actors and host token files. One entry can serve all lane slots |
| `joppa.readerTokenFile` | Private read-only token for final Requirement context checks |
| `repositories` | Map contract names to source paths, branches, CBM projects, writable paths and checks |
| `taskFields` | Optional `repository` source: `body:<line label>` or `data:<field.path>` |
| `reviewCommands` | Checks before expert review. Required for branch and Requirement delivery. A repository value overrides the dispatcher value. Target delivery defaults to `gateCommands` |
| `gateTimeoutSeconds` | Maximum seconds per check, default 900. A repository value overrides the dispatcher value |
| `coderTimeoutSeconds` | Optional cap per coder attempt. A repository value overrides the dispatcher value. Omit it to keep the workflow limit |
| `dockerMemory` | Optional memory ceiling for the whole lane container, such as `8g`. Requires Medulla support for `MEDULLA_DOCKER_MEMORY` |
| `dockerMemorySwap` | Optional total memory plus swap ceiling. Requires `dockerMemory`. Use the same value to disable swap |
| `preflight` | Run the configured repository executable in the private checkout, or use `null` |
| `afterLand` | Optional host executable. Use an absolute path or a path relative to the canonical repository. Run after successful target delivery, before checkout removal |
| `delivery` | `branch`, `target`, or `requirement` |
| `testReport` | Optional per repository. Record the JUnit results of the final gate run in Joppa. See below |
| `joppa.coversReference` | Optional Task reference field that lists covered criteria. Use the planner `covers_reference` value. It cannot be `acceptance`, `acceptance_checks` or `test_bindings` |

`sourceRoot` can contain several repositories or be the repository itself.
Only configured repositories enter Git and CBM refresh.
Set each repository's `cbmProject` to the canonical project name returned by CBM.
Startup requires that name and the indexed root path to match the configured repository.
`cbmRequired` defaults to `true`. Set it to `false` to continue with source reads when CBM is unavailable.
Git freshness checks remain mandatory. An unavailable optional connector is not attached to the agents.
`cbmInitializeTimeoutSeconds` sets the connection budget and defaults to 90.
`env` maps uppercase variable names to strings exported inside the workflow. Host-owned variable overrides are refused.
`vars` sends literal `--var KEY=VALUE` arguments and replaces workflow defaults. Host-owned overrides fail before launch.
The same key cannot appear in both `env` and `vars`. Duplicate keys fail before launch.
Values can appear in run records; do not put secrets here.
For a shared Bun cache, append its absolute host path to `readWriteDirs` and set `env.BUN_INSTALL_CACHE_DIR`.
The container path is `/workspace/<host directory basename>`. A host cache named `bun` therefore uses `/workspace/bun`.
Cache mounts need write access. Keep them outside the canonical source repositories.
`worktreeRoot` sets the checkout directory inside `sourceRoot`. Each Task has a stable execution ID.
The table shows the full Task address, stage or reason code, run ID, start time and duration.

`coderTimeoutSeconds` requires Medulla support for `--node-timeout` in the host runtime and the selected image.
Medulla 4.98.1 rejects this flag. Omit the setting with that release.
Dolber checks host support before reading or claiming a Task. The cap cannot extend the workflow's coder timeout.
It does not limit expert review or landing. A resumed run keeps its saved cap.
Config changes apply only to new claims. Existing runs keep their captured arguments.

### Reconcile a manually released failed run

List current claims held by finished runs with one read-only command:

```sh
node lane-launcher/sweep-claims.mjs /path/dolber.json /path/planner.json
```

Pass each configured panel file to include its run directory.
The command requires `outcome.json` and checks current Joppa holders with narrow metadata reads.
It lists stale claims separately from active workers and already released historical runs.
It changes no node or local evidence. Check `complete` and `errors` before using its count.

Terminal cleanup releases only the stopped run's own claims at their current revisions.
A failed parent update cannot prevent this separate release.
If Joppa is unavailable or a writer remains alive, cleanup records the unresolved release for inspection.

Dolber checks a finished held run against current Joppa reads from the same workspace and endpoint.
It ignores the old reservation only when every Task has a newer revision and no assignee.
The old worker, process group and containers must be gone. The old checkout path must be absent.
The journal must prove that the run stayed before landing. Pending outcome and recovery operations prevent automatic reconciliation.
Dolber keeps the original launch state, failed result and logs unchanged.

Landing-related, unreadable and uncertain claim records require operator inspection.
Before confirming their local release, check target ancestry and preserve the candidate and the original launch file.
Record the live Task revisions, operator instruction and publication check with the release confirmation.
Do not replay a pending mutation blindly or clear a reservation only because its worker disappeared.

Expert review uses the receipt for `reviewCommands`. Branch delivery reuses this receipt before its push.
Target delivery replaces `artifacts/gates/current.json` with the full gate receipt before push.
Earlier receipts remain in their existing directories.
Requirement delivery runs full gates only before final target delivery.

Before Docker, each new worker checks the exact publication SHA of completed prerequisites.
Tasks in the same Requirement and repository can use their shared Requirement branch in this mode.
Other consumers require that SHA on the prerequisite repository's configured target branch.
Missing publication evidence or an unlanded SHA releases the new claim before any repository code runs.
Upgrade all Task consumers together. A consumer that trusts only `done` can read unpublished code.

`afterLand` receives four arguments: checkout path, landed SHA, target branch, and the target SHA before this push.
The fourth argument defines the complete delivered change range, including all Task commits after rebase.
Older workers supply only three arguments. A hook that needs the range must reject a missing fourth argument.
If the target has no previous commit, Crew skips the hook and retains the checkout for inspection.
Crew uses the hook version in the canonical checkout when the lane ends.
Its working directory is the checkout. It has 120 seconds, followed by a five-second stop limit.
It must use existing check results. It must not change HEAD or source files.
Crew checks HEAD and Git status afterward. A failed hook retains the checkout and records `POST_LAND_FAILED`
in the run result, table and notification. The log and result include the retry command.
Confirmed Task completion remains valid. A completed Task's retained checkout does not occupy its Requirement group.
Branch delivery and verification without a push do not run this hook.

### Landed test results

`testReport` is optional for each repository. Without it, Crew records no test results.

```json
"testReport": {"path": "junit/report.xml", "format": "junit", "identity": "{file} > {name}"}
```

- Each gate run creates a new, empty folder and exports it as `CREW_TEST_REPORT_DIR`.
- A gate command must write the JUnit XML file to `$CREW_TEST_REPORT_DIR/<path>`. Crew runs no extra tests.
- `identity` builds each test name from attributes of the `testcase` element, for example `{file} > {classname}.{name}`.
  `{suite.file}` reads the nearest `testsuite` element. Crew does not infer a file path from `classname`.
- The gate receipt keeps the report SHA-256 and the parsed results. A report problem does not change the gate verdict.

Crew records nothing and writes a `TEST_RESULTS_NOT_RECORDED` diagnostic in the log and run state when:

- the report is missing, empty, not valid XML, or older than the gate run,
- two test cases have the same name, or a name fails the workspace `test_results.name` rule,
- the landed SHA tree differs from the tree in the gate receipt (`TEST_RESULTS_TREE_MISMATCH`),
- the receipt is not the full `gateCommands` run.

Crew records results only after a confirmed landing on `targetBranch`.
Branch delivery, intermediate Requirement Tasks and verification without a push record nothing.
The host sends `joppa_record_results` once for the landed SHA, in batches of `test_results.max_results`.
`failure` and `error` give the fail status with the message in `failure_field`.
`skipped`, `status="notrun"`, `result="skipped"` and `result="suppressed"` give the skip status.
An unknown `status` or `result` value refuses the report. Only other executed cases give the pass status. `time` gives `duration_ms` when the schema has that number field.
Crew records only cases in the report. Crew does not change test lists or criteria.
Recorded results are test evidence. They do not accept a criterion or a Requirement.

### Test bindings

A Task with `data.acceptance_checks` (`[{ac, check}]`, written by the planner) needs lane test evidence.
The ticket gives these rows as `testAcceptance`. The coder writes `artifacts/test-bindings.json`:
`[{task, ac, check, test}]`. Each (task, AC, check) needs at least one verified test name. Several names are allowed.
Identical rows are removed. The bound pairs must equal the union of `data.acceptance_checks` in the package.

- Before the claim, Dolber bounds both outcome batches: `max(3 * N, 2 * N + B) <= 100`.
  `N` is the Task count. `B` is the count of distinct required (AC, test) node saves.
  Before names exist, `B` is the count of distinct (AC, check) rows in `data.acceptance_checks`: one new node for each row.
  A larger package claims nothing: `PACKAGE_BUDGET`. The lane gets the remaining node limit as `bindingNodeLimit`.
- Before the claim, each `data.acceptance_checks` row must name the Task parent or a covered criterion, and one of the
  Task checks. Otherwise Dolber claims nothing: `BINDING_INVALID`. Completion checks this again.
- Dolber validates only the explicit `testReport` config. The gate receipt proves that a report exists.
- Each passing `gates.mjs run` binds its own receipt before it becomes current, and each run drops an earlier record.
  This includes the full gates of a landing. `prepare_review` also runs `gates.mjs bindings` for the current receipt.
  No check runs again. Each name must be in that report with outcome pass. The record
  `artifacts/test-bindings-receipt.json` binds the file SHA-256 to the receipt SHA-256, tree and candidate.
  A refusal returns the work to the coder.
- At completion, the host recomputes every check. The record must name the receipt in `artifacts/gates/current.json`.
  A changed file, receipt or row refuses completion with `BINDING_FROZEN_MISMATCH`.
  The completion batch saves `data.test_bindings` next to `data.commit` and creates each missing test node
  under its exact AC, after the saved contexts check. A saved request must contain exactly the recomputed node saves
  (type, parent, title, owner) and Task bindings. Dolber reads each created node again. An existing node is never changed.
- Joppa limits each changed scalar value, also inside lists. Each binding value has at most 1024 characters.
- At the final target landing, Dolber reads the done Tasks of the Requirement and repository with `data.test_bindings`.
  Each name must be in the full `gateCommands` report, and its node must be under its exact AC. Then Dolber records
  the results and reads each bound node again. Each needs a result at the landed SHA.
- Repositories without `testReport`, verification runs and Tasks without `data.acceptance_checks` keep their behavior.
  The run log and result show the gap. No report means no test acceptance.

| Code | Meaning |
|---|---|
| `BINDING_MISSING` | No binding file or record, or a Task without `data.acceptance_checks` |
| `BINDING_INVALID` | An acceptance row names an AC outside the parent and covers or a check outside the Task checks, or the bindings have a wrong shape, differ from `data.acceptance_checks`, or break the test node rules |
| `BINDING_NOT_IN_REPORT` | A bound name is not in the reviewed or the full gate report |
| `BINDING_NOT_PASSED` | A bound name does not pass in the reviewed report |
| `BINDING_FROZEN_MISMATCH` | The file, receipt, tree or rows changed after the bindings step |
| `BINDING_NO_REPORT` | The receipt gives no usable test report, or the repository has no `testReport` (a gap only) |
| `BINDING_NODE_MISSING` | The final landing finds no node with the name under its AC |
| `PACKAGE_BUDGET` | The failure or completion batch would exceed 100 operations |
| `COVERED_CONTEXT_NOT_READY` | A covered criterion is not live, unheld and ready |
| `TEST_RESULTS_UNBOUND` | The record reply lists a bound name as unbound |
| `TEST_RESULTS_MISSING` | A bound node has no result at the landed SHA after the record |

Each code is an evidence gap. None of them makes a criterion green.

The run state `testResults` keeps each exact request before Crew sends it.
A lost response marks the request `uncertain` and Crew never sends it again.
Inspect the test nodes with `joppa_objects` before a manual retry.
A failed publication does not change the landed lane result and does not run the lane again.
