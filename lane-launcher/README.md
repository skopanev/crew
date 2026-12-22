# Lane launcher

## Shared index mode

Set `cbmMode: "read-only"` to use an existing shared index without indexing or watching it.
The default `refresh` retains source refresh and shared indexing. Both modes keep Git source checks.
Read-only startup checks the configured project, canonical index root, readiness, coverage and both search tools.
Partial coverage keeps CBM connected. Index time does not prove freshness.
Use `check_index_coverage` for exact paths, verify hits in the checkout, and use rg and file reads for gaps.
`cbmRequired` still controls whether an unavailable CBM prevents startup.

## Pin each run

Each new run resolves `current-runtime` to a detached Git runtime. Active runs keep that runtime path.
Optional `engine` selects an absolute runtime path or a locally available Git tag, such as `engine-v113`.
The dispatcher imports its selector once. A worker's engine in `launch.json` does not identify the selector.
For an absolute runtime pin, the dispatcher checks its own path and commit around each selection.
Use the existing control lock for the switch. Keep stopped dispatchers stopped.

1. Install the clean detached runtime. Update and verify the role files.
2. For a live panel, call `await dispatcherVersion(absoluteConfigFile, fullCommit)` from [dispatcher-version.mjs](dispatcher-version.mjs).
   The helper checks the mutex holder for the standard `bun lane-launcher/launcher.mjs --source joppa CONFIG` command.
3. On `mismatch`, recheck the owned panel, PID, start time and mutex. Send TERM only to that dispatcher.
   Wait for exit and lock release. Start only its replacement with the usual stop and pressure checks.
   Preserve detached workers and their recorded runtimes. Stop the switch if ownership is uncertain.
4. Require `confirmed` for the expected runtime. A new holder stays `pending` until its first completed selection.
   The holder writes `dispatcher.lock/first-selection.json` under the scoped state directory.
   An empty selection counts. A capacity wait, paused gate or thrown error does not.
   Older engines without this record cannot prove a selection with this helper.

For a running dispatcher from before version pinning, install future process entrypoints once:

```sh
node /path/to/new-runtime/lane-launcher/install-legacy-entry.mjs /path/to/old-runtime
```

The installer preserves both originals and replaces only the planner shell entrypoint and lane worker entrypoint.
It uses atomic file replacement. Existing workers keep their loaded code and claims.
Each new process reads `engine` from its selected config and starts the chosen runtime.
Selecting the original engine runs its preserved entrypoint. The existing dashboard keeps its original display until restarted.
The installer requires Node.js with `process.execve`. It does not change `current-runtime`.

Before a worker starts, the dispatcher copies the tracked project tree into a unique definition directory inside its runtime.
Git supplies the project boundary. Ignored credentials, dependencies and run history stay outside the copy.
Sibling workflow folders keep their relative paths. Medulla reads the copy through the existing read-only workspace mount.
The saved launch state records the engine commit, version, YAML digest and workflow tree digest.
Local helper imports use that copy. Engine helpers use the detached runtime.
Keep helper calls and local imports inside the workflow directory. An authored symlink can include shared helper code.
For example, `scripts -> ../workflow/scripts` becomes ordinary files inside each run snapshot.
Call these helpers through `$MEDULLA_WORKFLOW_DIR/scripts`. Do not call their original absolute live paths.
The engine follows authored symlinks while copying, rejects cycles, and checks the copied content hash.
If the tracked file list or content changes during copying, the engine discards its incomplete copy and repeats the whole snapshot.
It permits three attempts before returning the error. The automatic planner repeats selection on its next tick without claiming work.
Existing definitions and active workers remain unchanged.
Supply external data through explicit paths.
Do not edit a detached runtime or a saved definition. Publish a new version instead.
The run table shows `ENGINE` when the terminal has enough width.

## Open the three Joppa actions

Copy `lane-launcher/start.example.json` to a local JSON file.
Set `name` and the configuration path for each action. Paths resolve from that JSON file.

```sh
sh ./lane-launcher/start.sh ./lane-launcher/project.json --dry-run
sh ./lane-launcher/start.sh ./lane-launcher/project.json
```

The command opens `auditor|name`, `dolber|name` and `planner|name` in the current Herdr workspace.
It preserves focus and refuses duplicate tab labels. Each action uses its existing launcher and configuration.
Optional `args` supplies extra arguments for that action. The example keeps the auditor in `--no-publish` mode.
The example starts the auditor immediately and then every 12 hours with `--interval-seconds 43200`.
Audits run in sequence. A failed audit does not stop the schedule. Ctrl+C stops the current audit and the schedule.
Optional `prepare` supplies a command argument array to run once before creating tabs, such as the Broker connector generator.
For a host connector, use Broker 0.9.17 or later with `--target host`. Give JavaScript connectors a `.cjs` extension.
The command uses no shell. A preparation failure leaves all three tabs unopened.
`--dry-run` prints all three commands without creating tabs or starting workflows.

## Configure the bundled lane

Use the bundled workflow without a project copy. These optional config values change its behavior:
Remove `workflow` from the config to select the bundled workflow.
A custom workflow must read these options itself.

```json
{
  "scout": false,
  "reviewers": [
    {"harness": "codex", "model": "gpt-6.1-sol", "flag": "--dangerously-bypass-hook-trust"},
    {"harness": "claude-code", "model": "claude-sonnet-5-6", "slug": "correctness", "flag": "--settings", "settings": "/tmp/lane-settings.json"}
  ]
}
```

The scout runs by default. With `scout: false`, the coder reads the contract and inspects the checkout itself.
The separate scout's duplicate-detection shortcut does not run in this mode.
The disabled scout needs no `context.roles.scout` entry.
Omit `reviewers` to keep the bundled panel. An explicit list must contain at least one reviewer.
Optional reviewer values are `effort` (default `high`), `flag`, `settings` and a distinct `slug`.
Reviewer `flag` and `settings` pass directly to its CLI.
Every configured reviewer must return a complete verdict. The reviewer timeout remains 480 seconds.
Use `repositories[].preflight` for an executable setup script inside the fresh checkout.
Crew runs it before the coder. It also runs on a retained checkout when that checkout resumes.
The existing script timeout remains 600 seconds. Do not add a separate setup command.

## Run one dispatcher

Run from a Herdr terminal. Requires Node.js 24, Herdr, Docker, Medulla, jq, the installed broker and native CBM on the host, plus the Crew image.
Joppa is the only ticket source. [dolber-joppa.md](dolber-joppa.md) describes Task selection, delivery modes and the Joppa config fields.

```bash
cp -n lane-launcher/dolber-joppa.example.json lane-launcher/project.json
# Edit lane-launcher/project.json, then run:
./lane-launcher/dolber-joppa.sh lane-launcher/project.json --dry-run
./lane-launcher/dolber-joppa.sh lane-launcher/project.json
```

Pass a JSON configuration file as the first argument; relative paths resolve from
the current directory. `--config <file>` is equivalent. Without a file argument,
`dolber-joppa.sh` reads **`dolber-joppa.json` beside the script**, regardless of the current
directory. The loop reloads the file before each queue selection. Running lanes keep the config
saved at their launch. An invalid file shows `CONFIG_INVALID` and starts nothing until it is valid.
A change to `id`, `workspace`, `joppa.url`, `joppa.mcpCommand` or the resolved `stateDir` shows
`CONFIG_RESTART_REQUIRED` and starts nothing; restart the dispatcher to use it.

Set `id` in the selected JSON config. Use a stable ID per dispatcher, for example `project-backend` and `project-app`; retain it across restarts. Each ID has its own lane limit, lock and reservations. Each individual launch still has a fresh UUID. Moving the terminal does not change dispatcher identity.

Local JSON configs directly under `lane-launcher/` are ignored by Git, including
their `workspace` settings. Only `*.example.json` templates belong in the repository.

| Setting | Meaning |
| --- | --- |
| `id` | Required stable dispatcher ID, set only in the config. Case-insensitive, normalized to lowercase. 1–64 letters, digits, dots, underscores or hyphens, starting with a letter/digit |
| `workspace` | Joppa workspace of the configured project |
| `laneExitGraceSeconds` | Allow 60 seconds by default for cleanup after a final workflow outcome. A configured `afterLand` adds 125 seconds. |
| `limit`, `intervalSeconds` | Maximum active lanes and polling interval; defaults are 1 and 60 seconds |
| `launchLanes` | **Defaults to false:** show the selected Task without launching a lane or creating a Herdr tab |
| `closeTabOnExit` | **Defaults to false:** keep the tab open after completion for inspection; set true to close it automatically |
| `sshDir` | Absolute path to the Git key directory |
| `sourceRoot` | Absolute path to the entire source workspace, mounted read-only |
| `sourcePrivateDirs` | Optional relative directories under `sourceRoot` that lane containers see as empty temporary storage |
| `cbmMcpCommand` | Absolute path to the native host CBM executable. Broker creates a current bridge scoped to `sourceRoot` at each lane start; do not use a temporary box shim |
| `cbmCacheDir` | Absolute path to the existing shared CBM store, matching the active CBM daemon. No store is created or copied |
| `readOnlyRepos` | Additional repositories mounted read-only |
| `readWriteDirs` | Existing absolute directories mounted writable at `/workspace/<directory-name>`; defaults to `[]` |
| `sharedLockDir` | Required for target and requirement delivery: one existing shared directory directly under `sourceRoot`, mounted writable at `/workspace/<directory-name>` |
| `image` | Lane runtime image; defaults to `medulla-crew:latest` |
| `dockerEngine` | Enable private Docker inside the lane for integration tests; defaults to `false` |
| `dockerMemory` | Optional memory limit, passed to the Medulla host launcher as `MEDULLA_DOCKER_MEMORY` |
| `dockerMemorySwap` | Optional combined memory and swap limit, passed as `MEDULLA_DOCKER_MEMORY_SWAP`; equal memory and swap values disable additional swap |
| `dockerCpus` | Optional positive decimal CPU count, such as `2` or `0.5`, passed as `MEDULLA_DOCKER_CPUS` |
| `workflow` | Optional absolute path to a project `workflow.yaml`; defaults to Crew's `lane/workflow.yaml`. Medulla validates it before Dolber reads or claims a Task |

For a 6 GiB memory limit with no additional swap and two CPUs, use:

```json
{"dockerMemory": "6g", "dockerMemorySwap": "6g", "dockerCpus": 2}
```

These settings require a Medulla host launcher that applies the requested Docker limits.
Older launchers can ignore these variables.
Enable launches only after the host launcher supports the limits and checks reused containers for matching limits.

The entire `sourceRoot`, including canonical Git metadata, is read-only.

Use `sourcePrivateDirs` to hide operator storage that lane agents do not need.
For example, `"sourcePrivateDirs": [".state/checks/jobs"]` hides only that directory through Medulla `--private`.
The host directory stays unchanged. Adjacent directories stay visible.
Each path must name an existing canonical directory.
Paths must not overlap repositories, lane checkouts, other mounts, run state or configured repair evidence.
This setting affects new containers. It does not close files in existing containers.
The Task names its configured repository; there is no repository override.
Only `<worktreeRoot>/<execution-id>` is mounted writable for code and Git
metadata. It is an independent checkout with its own `.git`. Run artifacts and configured `readWriteDirs` are writable separately.
A retained nonempty checkout is preserved and startup fails.

For a shared Gradle cache, set `"readWriteDirs": ["/absolute/path/gradle-cache"]`.
For isolated Linux storage, set `privateDirs` on the selected repository, for example `"privateDirs": ["node_modules/.bun"]`.
Each target uses a separate anonymous Docker volume inside that lane's checkout. Other repositories keep their current storage.
The source checkout and Git metadata keep their existing mounts. Private directories cannot hide tracked source files or Git metadata.
This option requires `dockerEngine`, Medulla with `--private`, and a rebuilt image with `medulla.bootstrap.chown="1"`.
The Crew entrypoint checks canonical mount targets and assigns only their root directories before the existing agent UID change.
It refuses symlinks, invalid mount targets and ownership failures. It does not add agent privileges or run recursive ownership changes.
Docker removes the anonymous volumes with their container. A kept container retains its private storage until removal.
Omit `privateDirs` to preserve the default behavior. Prepare and review a new image before activating this option.
For a shared tooling lock, set `sharedLockDir` to its existing parent directory under `sourceRoot`.
That directory holds the lock and its queue. Repository, key and CBM directories remain protected.
Create that directory before launch. Set `GRADLE_USER_HOME=/workspace/gradle-cache` in the project's check command.
Writable directories must not overlap the source workspace, read-only folders, SSH directory or CBM store.
Their directory names must be unique across mounts and must differ from the ticket ID.

In preview mode (`launchLanes: false`), Dolber reads available Tasks for the configured repositories without a claim, tab or lane. Herdr uses the current terminal's workspace automatically. Advanced overrides `herdrWorkspace`, `herdr` and `stateDir` may also be set in the JSON.

Preview output has this shape (the address below is an example):

```text
Running lanes 0 of 1
Joppa Tasks [workspace=example, repositories=app]: 2 available · 0 held Tasks
checking params:
  repositories: app
Starting new one with ticket: task:example (preview: запуск отключён)
```

The selected Task address is bold cyan, followed by its title in yellow without bold. The lane count is bold green while capacity is available, and bold yellow when the limit is full. One cyan horizontal line starts each iteration. Labels, filters, preview and pause use normal terminal brightness; no text is dimmed. Errors are red. Redirected logs remain plain text. Set `FORCE_COLOR=1` to force color or `NO_COLOR=1` to disable it.

The dispatcher waits 60 seconds after each iteration and continues until Ctrl+C, with a default limit of one lane. With actual launches enabled, it opens a tab and starts the lane worker there. The worker claims the selected Task in Joppa before preflight or Docker. The container workflow adopts that confirmed receipt without claiming again. A preview does not claim work. Each tick starts at most one lane.

Dolber requires native `parent_changed: false` on the Task and its acceptance context before implementation.
It checks the Task during selection, before its claim, after the claim and again before starting the lane.
`PARENT_CHANGED` identifies work that needs planning review. `PARENT_STATE_UNAVAILABLE` refuses a missing native flag.
Refused rows remain visible through selection issues and the configured notification route. Selection continues through later pages until slots fill or the cursor ends.
The engine does not confirm parent hashes or change stages, tags or retry counters for this refusal.
If the parent changes after a claim, the engine releases only its own unchanged Task claim before startup.
An uncertain release keeps the claim and its evidence for inspection. It does not update failure counters.
Source parent checks run before and after the claim. An unused owned checkout is removed only if it is empty.
Repair flows can read the same native flag through their configured read-only admission modules.

In a terminal, the loop shows a live table of the latest 30 lane runs.
Each row shows the start date, ticket ID, status, Medulla stage, run ID, and duration.
The start date uses `YYYY-MM-DD HH:mm:ss` in the local time zone. Duration uses `HH:MM:SS`.
`RUN ID` shows the full launch directory UUID.
Find its log at `<stateDir>/crew-dispatchers/<id>/runs/<RUN-ID>/output.log`.
Active rows show the stage from the existing Medulla journal. Failed rows show the reason from the failure report or result.
`READY` rows are bright green and show no stage. They mean that the lane completed successfully for testing.
`BLOCKED` is yellow. Failures and lost workers are red. `RUNNING` and `STARTING` are blue.
Active rows show elapsed time. Finished rows show total time.
Other finished rows use softer white text for the ticket ID, reason, and time.
Reasons omit absolute file paths.

The table and countdown update every five seconds without adding scrollback lines.
Dispatcher errors remain in the normal terminal scrollback with their full text and a timestamp.
Small terminal windows show fewer rows. Long rows wrap without shortening IDs. The full run history remains on disk.
Ctrl+C restores the terminal and leaves one final table.

`--once`, `--dry-run`, and redirected output keep the existing text output.
Each new run keeps its input, worker PID, start time, and result in `launch.json`.
The display reads that file. It does not create a separate history store.
Existing runs can still use their earlier `worker.json` and `result.json` files.

A refused or unconfirmed claim fails visibly in the tab, without starting preflight or Docker. Dolber continues polling. `CLAIM_REFUSED` means Joppa refused the claim or returned no confirmation. Any other claim error produces `CLAIM_UNCERTAIN`: inspect the Task in Joppa before retrying. [dolber-joppa.md](dolber-joppa.md) describes how the worker releases, blocks or holds claimed Tasks.

Each lane opens in a separate tab in the current Herdr workspace without stealing focus. For testing, `closeTabOnExit: false` keeps the tab open after success or failure so its logs remain visible. A finished lane frees capacity even while its tab stays open. Set `closeTabOnExit: true` to close its pane automatically on exit. The tab contains only that pane. Logs and results remain in `~/.medulla/lane-launcher/crew-dispatchers/<id>/runs/<run-id>/`; a process exit code is not proof of successful landing — inspect the lane artifacts for its outcome. Ctrl+C in the dispatcher stops polling; existing lanes continue.

The current terminal's `HERDR_WORKSPACE_ID` takes precedence over a configured workspace override. Herdr creates the tab and runs `worker.mjs` in its pane; the worker runs the existing `lane/run.sh`, whose workflow selects the configured Joppa role contracts. Live output appears in that tab: cyan marks stage starts, yellow marks stage transitions and startup messages, green marks successful terminal transitions, and red marks failed terminal transitions. Existing engine colors are preserved. `output.log` keeps the original lane output, without added display colors.

Use `--dry-run` for one preview iteration: check configuration, then show the selected Task. This flag overrides `launchLanes: true` without editing the configuration; it never claims a Task, changes Joppa, opens a Herdr tab or starts a lane. It requires only the preview settings and tools. Use `--once` for one iteration respecting `launchLanes` in the configuration. Without either flag, the dispatcher loops until Ctrl+C.

Capacity includes only Docker lane containers and pending reservations belonging to the selected dispatcher ID. Container membership uses the existing `medulla.workflow=lane` and `medulla.runs_under` labels: the run path contains `crew-dispatchers/<id>/`. Other IDs, other workflows and legacy containers without a dispatcher identity are excluded. Stop or finish old unscoped lanes before switching their dispatcher to this version; their historical files are retained. Docker/Herdr inspection errors prevent launches. Use the same `stateDir` for all dispatcher invocations: locks are under `crew-dispatchers/<id>/dispatcher.lock`, so the same ID cannot run twice while different IDs can run concurrently. Manual `lane/run.sh` launches require `--dispatcher-id <id>` and become visible to that dispatcher through their container label. Manual launches must respect the same limit; a separate manual start can race the dispatcher. The OS mutex releases after the dispatcher exits or dies. Keep the mutex file in place. An uncertain tab creation keeps its reservation until inspected; it does not silently free capacity.

## Joppa execution

Set `joppa.mcpCommand` to the host connector generated by `broker box connect` for the existing Joppa login.
Set `joppa.workers` to one entry with that existing user's `actor`. Do not create separate worker identities or tokens.
The user can hold several Tasks, including Tasks of the same Requirement and repository. `limit` bounds concurrent lanes.
Shared-login mode supports `target` and `branch` delivery. `requirement` delivery still requires the legacy reader configuration.
Without `mcpCommand`, workers use host token files. One authenticated worker can serve all lane slots in either mode.
Set the maximum concurrent lanes with `limit`. Joppa project membership does not filter the queue.

Each dispatcher writes only to its configured Joppa workspace.

A rejected outcome records the Joppa code, message, data and attempted revisions in `outcome-error.json` beside `launch.json`.
Credentials are removed from this report and the log.
A published branch handoff or completion retries one explicit stale object revision after checking its claim, contract and acceptance context.
The retry uses a new request ID. Its rejected input remains in `outcomeRevisionRetry`.
A lost reply keeps its saved request ID and does not trigger a revision retry.
An unresolved outcome reports `OUTCOME_UNCONFIRMED` in the dashboard and notification. It does not report successful delivery.
The planner can read accessible linked contracts in other workspaces through the existing login.
Foreign objects use an immutable workspace ID and a full object address. Their schemas remain separate.
Blocking remote links must have a current revision pin and an accessible, present, satisfied target without pending review.
The worker checks these conditions before startup and again before push. Joppa also checks them when it records completion.
These checks require `joppa.mcpCommand` or `joppa.readerTokenFile` inside the lane.
Native MCP uses one Broker connector file per run. The host login stays on the host.
Remote link creation and revision changes remain explicit specification edits. Local Task saves preserve existing remote links.
A child workspace status is a display summary. It does not prove the parent AC passed.

`dolber-joppa.sh` passes `--source joppa`; `launcher.mjs` accepts it for compatibility.
The dispatcher selects one executable Task per lane.
Inspect a held terminal failure in its original launch and journal. Keep the claim and source intact.

If a broker wrapper fails before a repair starts, select the released launch that created the empty clone.
Run `bun run lane:recover /path/to/launch.json --dry-run`.
Check the repair branch, Task revision and archive path.
Stop the dispatcher before you use `bun run lane:recover /path/to/launch.json --apply DIGEST`.
The command checks the preview again under the dispatcher lock.
It moves the full clone to a private directory and writes `preserved.json` there.
It keeps the Task, delivery, counters and launch record unchanged.
If the archive exists without a receipt, inspect its plan and directory identity before further action.

For a host restart before publication, use `bun run lane:recover /path/to/launch.json --dry-run`.
The preview checks the original Task holder, source inode, Git state, journal and stopped writers.
Apply the exact preview with `bun run lane:recover /path/to/launch.json --apply DIGEST`.
Stop new Dolber dispatch before applying. Recovery takes the dispatch and native execution locks.
It preserves a verified source patch and Git ref before releasing the original claim.
It keeps the Task stage and counters. It archives the checkout and old worker lock without deleting them.
The old device receipt stays unchanged after a host restart.
Start new dispatch only with this recovery-capable Crew version.
The next matching Task claim restores the patch through the existing source restore mechanism.
A changed Task or acceptance context refuses automatic restore. The patch and archive remain available.
Recovery retains the original launch as source evidence.
Do not use this command for a terminal native outcome, publication, handoff or a ready branch.

See [host holds](HOST_HOLD.md) for the stop protocol and evidence.
Retention preserves a run while its owned checkout exists or an earlier outcome recovery remains pending.

An optional `readyBranches` map supplies existing work for one normally selected Task:

```json
{
  "readyBranches": {
    "task:sample": {"branch": "prepared/sample", "head": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
  }
}
```

The Task still needs to match the configured filter, dependencies, holds and attempt limits.
The repository configuration supplies the target branch. A ready branch runs as one Task.
For a dedicated import, add `workflow` to that Task's `{branch, head}` entry.
Use an absolute path to a separate `workflow.yaml`. The dispatcher checks the file before it starts that Task.
A failed check skips that Task. Other Tasks keep their workflows and share the same lane limit.
An older workflow must refuse this option. A supported workflow declares `READY_BRANCH_PROTOCOL: 'ready-branch-v1'`.
It calls `lane/bin/ready-branch.mjs` and routes `READY_BRANCH` to `prepare_review`.

Crew checks the exact remote source head before the claim and during import.
It replays the source on the current target in a fresh checkout, then stages the resulting changes.
Normal dependency setup, commit hooks, gates, review and delivery still run.
The import record describes the input and replay. It does not prove that checks passed.
Conflicts or rejected checks stop the lane without invoking a coder.
Crew checks the source head again before publication. It never pushes the source branch.

Start the normal dispatcher with `bun run dolber /path/to/config.json --once`.
The internal command `bun run ready:branch import|guard|check [publication-branch]` needs the current lane environment.
It reads `LAUNCH_CLAIM_FILE`, `MEDULLA_RUN_DIR`, `LANE_WORKTREE`, `TARGET_BRANCH`, `ticket_id` and `project_dir`.
Import returns 0 for success, 2 for invalid input and 3 for a conflict.
Pass the actual publication branch to `check` before a push. It must differ from the source branch.
Remove the map entry when the prepared work no longer needs a lane.
Do not use a Medulla node jump to submit unreviewed work.

An optional `repairDelivery` config resumes an excluded integration branch before new work:

```json
{"repairDelivery":{"redTag":"integration-red","redData":{"hold":"RED"},"runsFolder":"/absolute/source/integration-runs","parentStage":"implement","returnStage":"decide","defectTaskStage":"review","attemptField":"repair_attempt","maxAttempts":2,"exhaustedTag":"stuck"}}
```

Use the workspace's own stages and metadata fields. The evidence folder must stay inside `sourceRoot`.
The host verifies the same Task contract, saved branch, head and Lander failure before it claims repair work.
The workflow merges the fresh target into that branch and sends its evidence directly to implementation.
Every new head needs current checks and review. Successful repair preserves the branch and removes only its configured red markers.
Failed repair keeps the original pending branch. An `AC_DEFECT` sends the AC to `returnStage`.
Optionally set `repairDelivery.planStage` to a separate planning stage for a confirmed expert `SCOPE_MISMATCH`.
The exchange must match the claimed Task revision, delivery and reviewed tree.
Each scope finding needs a HIGH issue, a restriction, evidence and a required change.
The batch records the proof on the Task and AC, sends the AC to `planStage` and sends the Task to `defectTaskStage`.
It counts one attempt. Without `planStage`, a scope finding follows the existing repair path.
The attempt budget covers this Task across branch heads. A successful pending handoff preserves the count.
An exhausted repair stays pending. A failed final attempt adds the configured excluded tag to the owning AC.
Set `infrastructureFailureLimit` to 2 or 3 to control the Task counter `infra_failures`.
The launcher defaults to 3 when the setting is absent. Use the same explicit value in any adapter that updates this counter.
Ordinary lanes and delivery repairs use the limit from the run configuration. A preexisting checkout still stops selection immediately.
The setting does not change the repair budget or a Tester's internal retries.

Infrastructure stops also use the owning AC. The same batch records one AC note per affected group.
The note identifies the Tasks, stop condition, run and recovery check. Preserve all Task counters and branch evidence.
Exclude the parent tag during selection and recheck the AC before starting work and publishing results.
A dependency wait does not count as a failed attempt. Keep historical Task receipts unchanged.
Exclude the configured red tag from the Tasker repair profile before enabling this mode.
Without this config, the ordinary Dolber continues to skip every pending delivery.
Task title prefixes such as `[01]` and `[02]` break selection ties within one Requirement and repository.
Blocking dependencies control eligibility, including dependencies within the same Requirement and repository.
One lane uses one coder session, checkout, gate cycle, expert review, and landing for that Task.

A failed repair returns the Task to its configured implementation stage and clears the assignee in one save.
The repair limit still applies. Keep earlier review receipts for audit. They cannot authorize another attempt.

Before upgrading a dispatcher that used grouped runs, pause admission and audit its unclaimed Tasks.
Each Task must land independently. Replan coupled Tasks or exclude them through the existing Joppa review state.
Preserve active worker and planner claims. Resume only after every selectable Task passes this audit.

The worker claims the selected Task before Docker starts. New runs cannot claim multiple Tasks.
Existing package claims retain their original completion and release rules.
Each Task keeps its contract, writable roots, revision, and acceptance context.
Completion checks the Task and acceptance context against the confirmed landing evidence.

`launch.json` stores the ordered `tasks`, the Requirement address, and the saved atomic requests.
The result maps each Task address to its confirmed status and revision in `result.tasks`.
A confirmed workflow failure blocks all held Tasks atomically.
An uncertain claim, worker state, or outcome retains the Tasks for inspection.

### Missing mandatory Source

To enable this outcome, set `vars.CEO_TAG` and `vars.CTO_TAG` to distinct tag names.
Include both in Dolber `joppa.excludeTags` and AC Auditor `exclude_tags`.
Omit both variables to keep the previous behavior.

Use the existing search evidence when it covers the required rule.
An empty field, a failed read or an incomplete search does not prove a missing rule.
If a comment contains the decision, ask only for its publication.

Dolber accepts a `SOURCE_GAP` signal with this message. The auditor adds `"verdict": "SOURCE_GAP"` to its decision.

```json
{
  "ac": "ac:example",
  "revision": 7,
  "search": "complete",
  "required_by": "The release rule requires a published retention period.",
  "checked": "The published retention rules cover active records only.",
  "gap": {
    "owner": "cto",
    "question": "Which published retention period applies to archived records?",
    "a": "Extend the active record rule.",
    "b": "Publish a separate rule.",
    "recommended": "A"
  }
}
```

The host checks the AC identity and revision. It uses the configured tag for the selected owner.
One batch adds the tag and question and releases the claims. It preserves stages, counters and existing tags.
Dolber checks parent tags before the claim and again before startup. A new gap tag stops startup and releases the claims.

### Source recovery after an incomplete panel

With `discardFailedWorktree: true`, a host lane can preserve a clean implementation after a confirmed infrastructure requeue.
The host checks the final implementation, review snapshot, panel manifest and failed seats.
A seat timeout or a verified host executable mismatch can explain `REVIEW_INCOMPLETE`.
A partial verdict alone cannot authorize recovery.

The host saves the patch under `stateDir/review-recovery` before it removes the checkout.
Only the next claim of that Task can use the receipt, once.
The Task contract, acceptance contexts, repository, writable paths, base and workflow digests must match.
The restore step checks the actual checkout base and reconstructed tree before it applies changes.
The workflow must support the source restore protocol below.
Run all current hooks, gates, bindings and the complete reviewer panel.
The new claim receives no earlier review verdicts or check results.

### Optional workflow deadline requeue

Configure the working stage and consecutive deadline limit in the dispatcher:

```json
{"discardFailedWorktree":true,"overtimeRequeue":{"limit":2,"stage":"implement"}}
```

Use a stage selected by `joppa.filter.data.stage`. Omit `overtimeRequeue`, or set it to `false`, to keep the current failure path.
Custom workflows must include the bundled `overtimeRecovery` routing and `overtime-restore.mjs` calls.
Declare `OVERTIME_RECOVERY_PROTOCOL: '1'` in their `vars` only after adding these hooks. Configuration rejects older workflows.
With `limit:2`, the first `OVER_TIME` returns the Task to this stage. The second consecutive deadline uses the current failure path.
`PUBLISH_BUDGET_LOW` uses the same counter and recovery path when no push attempt appears in its publication evidence.
A node timeout after a verified passing gate also uses this path before publication.
The first requeue preserves the patch and leaves the acceptance parent unchanged. It adds no failure or stuck marker.
An attempted or uncertain publication still requires inspection. A passing gate does not prove that publication succeeded.
A success or another failure resets the consecutive count. This option does not change the workflow deadline.
The first requeue preserves the Task tags and leaves its acceptance parent unchanged.
The Task stores the count and recovery path in `data.crew_overtime`.
Before requeue, Crew verifies that writers stopped and saves the complete source patch outside expiring run folders.
The next lane checks the patch hash, Task contract, repository, acceptance context and writable paths.
If the acceptance context changed, Crew reports `OVERTIME_CONTEXT_CHANGED` and does not apply the patch.
It marks the Task `failed` and returns its acceptance parent to `to_decide`, even when the Task has a commit.
It disables automatic recovery but preserves the patch and its manifest.
This refusal does not increase `infra_failures` or `lane_no_commit`.
If the checks pass, Crew applies the saved changes to a fresh checkout. Current checks and independent review still run.
Recovery first creates a private commit on the saved base. `git merge-tree` combines its objects with the current target.
Only a successful object merge applies changed files. Recovery creates no stash and performs no full-checkout rollback.
Any source recovery error returns the Task for fresh implementation without the patch.
If the failure handler committed partial work, the host verifies ancestry and saves that source before releasing the Task.
This additional backup appears in `data.crew_overtime.restoreFailureRecovery`. An unconfirmed backup or active writer retains the claim for inspection.
This requeue preserves the Task tags, acceptance parent and deadline count. It records a Task note and retains the original patch.
The dashboard and notification report `RECOVERY_CONFLICT_REQUEUED`. A Task note records the restore error.
The dashboard and notification report `REQUEUED` with `OVER_TIME_REQUEUED`.
An uncertain publication follows the existing failure path. Unconfirmed recovery or requeue retains the claim and checkout for inspection.
Keep `stateDir/overtime-recovery` until its Task no longer needs the patch. Normal run retention does not remove these files.
Old package claims cannot use this option. New dispatchers already select one Task per lane.

A single Task can return to the queue after an `implement_code` timeout before any landing attempt.
The worker requires a stopped session container and a clean checkpoint with new changes inside the Task scope.
It verifies the remote recovery ref, saves a typed Joppa note, and moves the checkout before releasing the Task.
It deletes the moved checkout only after Joppa confirms the release.
The next claim checks the Task and acceptance context, then restores the exact checkpoint before coding.
The coder completes the remaining work. Normal checks, expert review, and landing still apply.
Changed context, missing remote evidence, or an uncertain release requires inspection. The worker does not restart from an empty checkout.
This recovery does not apply after landing starts, during expert review, or after a workflow deadline.

### Preserve a returned host checkout

A stopped host worker can leave a clean checkout after the Tester declines an offer and returns one Task.
The next claim verifies the original clone, stopped writers, declined offer, return receipt and exact commit.
Later startup failures without a checkout do not own that directory.
The launcher moves the entire clone into a private `.preserved-*` directory under the same worktree root.
See `prelaunchRecovery.preservedPath` in the new launch and `preserved.json` beside the saved clone.
The new worker starts fresh. It receives no approval or test credit from the saved clone.

## Ticket tests

For `DUPLICATE` verification, configure `testCommand` as runner arguments,
for example `["bun", "run", "test"]`. Scout supplies existing test-file paths;
it cannot replace the configured runner with arbitrary shell commands.
The launcher rejects an empty runner before selecting or claiming a Task.

For a test repair, set `data.repair.tests` to exact test file paths in the repository.
Enable `repairBaseline: true` in its repository config. The default is false.
Target and branch delivery can use this baseline. Requirement delivery keeps its existing workflow.
The lane runs these files with `testCommand` on the fresh target before restoring earlier changes.
Passing tests use the existing verification path, including repository gates and expert review.
Failing tests proceed to implementation. Missing files or an incomplete baseline stop the lane.
Only packages whose Tasks all declare repair tests use this baseline.
The runner receives `./<file>` arguments. It must return 0 only when every requested file executes passing tests.
It must return 1 for a failing test, including an import or syntax failure in that test.
It must return 2 or higher for runner errors, empty runs, missing files or skipped tests.
Enable this option only after verifying that the configured runner meets this contract.

## Notifications

`notify.mjs` sends completion events directly through the Telegram Bot API.
Set `notify.chatId` and optional `notify.threadId` in the local dispatcher config.
Supply `TELEGRAM_BOT_TOKEN` in the environment, or point `notify.envFile` at an
existing local env file containing that variable. Keep credentials out of Git.
Replace legacy `notify.to`, `notify.room` and `notify.from` with these fields.
Messages show a bold status, a green or red dot, and a bold ticket ID.
For failures, `Reason:` contains only the reason code. Detailed explanations stay in Joppa notes and the logs.
Messages omit the run ID and absolute file paths.
Both IDs use code formatting for copying.
No log files or exit-code/log-path metadata are sent to Telegram. Full logs remain
in the run directory. No agent rewrites the message.
Delivery failures are recorded without changing
the ticket outcome.

A recovered lane closes its output pipes after the launch process exits.
A confirmed final outcome also permits cleanup of orphan Docker clients for that exact run.
The engine checks the run label, parent PID, process start time and absent container before each signal.
It sends TERM, then KILL after five seconds if the same client remains.
A running container or an unconfirmed inspection keeps the client. The lane reports inspection failures.

## Candidate refusals

An adapter can throw an error with code `CANDIDATE_REFUSED` for one failed eligibility check before a claim.
The selector skips that address for the rest of the pass. It can then check the next address.
Keep transport, storage and unexpected errors separate. Never convert a failed write to a candidate refusal.

Use tags, stages, counters and verified receipts to decide eligibility and recovery.
Keep reports available as evidence. Never interpret report names or instructions as state changes.

### Rebuild after a rejected review

Use `rebuild.mjs` only from a trusted workflow. Keep the archived branch, reviews and reservations read-only.
Set `repairDelivery.rebuild.rejections` to the absolute review directory.
Set `repairDelivery.rebuild.lander` to the active Lander file.
Set `repairDelivery.rebuild.originalLanderHash` to the SHA-256 of the archived settings file in `admission-returns`.
The admission scope and executable must match the saved decision.

1. Inspect the source with `readRejection(config, node)`. This does not authorize a return.
2. Call `await rebuildOperations(config, address, read)` with a workspace reader.
   Persist the batch before submission. Retry an uncertain result with the identical request.
   A held parent blocks the transition. The batch keeps the attempt count and removes the old Tester pointer.
3. Build one Task on a fresh branch from the current target. Use `claim.ticket.rebuild` for the refusal and review findings.
4. Bind independent reviews to the new commit and tree in `exchange.json`.
   Set `exchange.rebuild` to `{proof, base, branch, closed, tests}` using the proof from the claim.
   Include one `{seat, id, evidence}` per finding in `closed`.
   Include one `{address, revision, evidence}` per added Test in `tests`. Use an empty array when there are none.
5. Call `await checkRebuildCandidate(config, node, candidate, exchange, read)` before Tester admission and again before push.
   Use the verified checkout values `{repository, commit, tree, branch, base}` and the frozen review.
   Only a fresh Tester pass can publish the replacement. The publication checks the target and both branches again.

### Evidence for a reviewed replacement under a parent hold

A trusted workflow can prepare one evidence note before a separate release decision.
Use `await prepareRebuildHandoff(config, address, read, approval)` from `rebuild.mjs`.
Authenticate the independent review and the reason for the hold before this call.
Get the approval from the trusted reviewer channel. Never take it from a Task or a candidate.

1. Supply `{task, revision, parent, parentRevision, holdTag, run, rejection, manifest, receipt, candidate, review}`.
   Use the full rejection run, the rejection and reservation hashes, and the admission receipt hash.
   The current parent revision must introduce the sole excluded tag.
2. Set `candidate` to `{repository, branch, commit, tree, base}`.
   The local branch must point to a new commit with the current remote target as its only parent.
3. Set `review` to `{verdict: "CLEAR", commit, tree, rejection, closed, tests}`.
   Use the finding and Test evidence formats above. Each entry must refer to this decision.
4. The result contains `request_id` and `operations`. The guards save no fields.
   The note binds the source, approval, rules and budget. A preview is not a receipt.
   Only the trusted adapter can submit this batch and verify the server response.
5. Check the current revisions and Git references again before release.
   The note grants no claim, rebuild, admission or push. It preserves the hold and old delivery.
   After release, use the normal rebuild checks. Require the exact approved commit and a fresh Tester result.

### Retry a failed checkout discard

Call `retryDiscardCheckout(stateFile)` from `discard-retry.mjs` to preview one stopped host run.
The result includes `eligible`, `removed` and `reason`. A successful preview also returns a digest.
Only the coordinator can request a retry. Supply `{apply:true, digest, stateDir, serviceRoot, serviceLock, announce}`.
Use the current service lock and the digest from the preview.
The retry acquires the worker lock and records one attempt before the normal recovery check.
A hold, uncertain writer, changed checkout or unverified recovery patch keeps the checkout.
The retry does not release a claim or remove scratch storage.
