# Native lane runtime

Run `bun run host:check CONFIG.json` from Crew. Use a synthetic configuration:

```json
{
  "laneRuntime": "host",
  "host": {
    "medulla": "/absolute/path/to/medulla",
    "nofile": 4096,
    "timeoutSeconds": 30
  }
}
```

Set `nofile` from operator policy. The value above is an example, not a required limit.
An optional absolute `host.checkRoot` selects the parent of the fresh scratch directory.
The check uses the installed Medulla with real host paths. It changes no host service limits.
The child shell sets both soft and hard file limits. Runtimes cannot raise the soft limit above that hard limit.
Each check gets its own working directory, HOME, temporary directory and harness homes.
Only PATH, locale and timezone enter from the caller environment. Credentials and connectors do not enter.
The supervisor UUID `CREW_HOST_RUN_TOKEN` can also enter. It grants no service access.

The workflow has one shell node. It reads no Tasks, credentials, repositories or local MCP servers.
It writes one synthetic file and verifies the child process file limit and native outcome.
The scratch directory keeps the journal, log and receipt for review. The command deletes no existing files.

`HOST_PREPARED` proves this shell check only. It never means production readiness or filesystem isolation.
No CPU, memory, process, Docker API or local MCP access boundary is claimed.
Normal Dolber validates the configured native backend before it claims work.
Omitting `laneRuntime`, or setting it to `docker`, preserves existing behavior.
`dockerEngine` still selects Docker-in-Docker. Its meaning does not change.
Host configuration rejects Docker resource settings, private directory mounts and Docker mount lists instead of ignoring them.

The operator selects the workflow, resource guard and access boundary in configuration.

## Worker startup preparation

The pinned engine exports the async `prepareHostWorkerStartup` from `lane-launcher/host-worker-startup.mjs`.
The trusted caller supplies the run, its canonical checkout, a control directory and workflow variables.
The function prepares a native command and can read the tracker snapshot. It starts no Task or model run.
The caller must save the updated run before execution. The run records its unique `laneTmp` and control paths.
Startup records scratch ownership before it creates the layout, captures snapshots or writes wrappers.
The private `host-scratch.json` receipt stays in the existing control directory, outside scratch.
It records the scratch path, device, inode, execution, engine and creator PID.
The optional `persist(run)` callback saves the caller's run record at this same point. The native worker supplies this callback.
An early preparation failure retains this ownership evidence and starts no lane command.
Service probes must keep their control records and record their final result there.
Normal retention only discovers configured run records. It does not collect standalone probe directories or unregistered scratch.

Configure these host fields:

1. `agents`: executable paths for the required `codex`, `claude`, `opencode` or `agy` commands.
2. `agentPrefix`: an argument array for the private supervisor and sandbox command.
3. `path`: the real executable search path, without generated wrappers.

Optional `agentPrefixes` maps an agent name to a different prefix argument array.
Only configured agent names can have overrides. Every prefix requires a supervisor receipt placeholder.
Other agents and candidate commands keep the default `agentPrefix`.
The prefix determines that agent's filesystem and network boundary. A resource guard alone does not provide filesystem isolation.

Prefix arguments can use `{checkout}`, `{laneTmp}`, `{engine}`, `{workflow}` and `{receipt}`.
The first prefix item must name an absolute executable. The function appends the resolved agent executable and its original arguments.
Executable wrappers preserve standard input, output and argument boundaries. They create no new process group.
Set `host.verifyCommand` to the trusted checkout check. It runs after every agent or candidate command.
The control directory must stay outside the writable checkout and scratch root.

The Medulla parent uses `HOST_AGENT_PATH` to resolve bare agent commands through the trusted wrappers.
Medulla rejects `env.PATH` in a node. Do not set it there.
The parent environment also carries `LANE_RUNTIME`, `LANE_PATH` and `LANE_TMP`.
They can select `HOST_CODEX_HOME`, `HOST_CLAUDE_HOME` and `HOST_AGY_HOME` for their own profiles.
Set `PATH="$LANE_PATH"` inside each trusted shell, pre and post command before it runs tools.
The private sandbox receives the clean real path through `LANE_PATH`.
The prefix must enforce the configured OS boundary and process supervision.

Joppa OAuth stays with the trusted parent. Startup preparation passes no service credential.
Model authentication still requires a separate, process-scoped broker contract.
A prepared command does not prove a completed Task. Existing gates and outcome checks still apply.

Candidate commands use `HOST_CANDIDATE_PREFIX`, a JSON argument array.
Startup sets it to the generated `crew-host-exec` command in the trusted control directory.
Call `bun run candidate:run /absolute/command ARGUMENTS` to apply the prefix.
Host execution refuses a missing or invalid prefix. Docker keeps the existing command when no prefix is set.
The gate runner and its receipts stay outside the candidate sandbox.
Only the candidate command enters the sandbox. Repository setup uses the same boundary.
Native run journals and receipts stay in the trusted control directory, outside `laneTmp`.

`requireHostCurrent` checks current Task contracts, their contexts, ownership and dependencies through the trusted parent.
The host claim includes Test contract digests. Test changes must also prevent completion.
The CLI publication check uses the same read-only algorithm.
The host Tester adapter must call this check before the first capture and first admission.
It must replay an existing durable admission receipt without repeating that admission.

Set `host.snapshotModule` to a relative module in the pinned workflow.
The module exports `captureHostSnapshot({run, read, root, promptRules})`.
It uses the supplied read callback and writes the existing workflow snapshot formats.
Startup checks the live claim before and after capture. It records file hashes with the claim in a trusted manifest.
The snapshot enters the workflow as `HOST_JOPPA_SNAPSHOT_DIR` and the private sandbox as `JOPPA_SNAPSHOT_ROOT`.
Snapshot file changes prevent the next host freshness check. No tracker credential enters the candidate sandbox.

## Native backend and broker

The existing worker selects the native backend in `lane-launcher/native-lane.mjs`.
It keeps the existing claim and outcome controller. Host runs use the configured prefixes and checkout verification.
The backend creates the host CBM connector, checks sources and prepares a fresh clone without a checkout.
Set `host.cbmConnector` only to reuse an existing scoped native connector.
Host startup refuses cross-runtime resume. Docker mount paths never become native filesystem aliases.

Trusted prelaunch files can use `host.trustedSecretFiles`, a map from file variable names to manifest targets.
For example, `{"REVIEW_TOKEN_FILE":"/run/example/token"}` maps one validated manifest row to its native file path.
Every row needs an explicit mapping. Missing files and unmapped rows fail before a claim.
Each file must have mode 0600, the current owner and one name. Symbolic links are refused.
The engine passes only the path through Medulla variables and the trusted parent environment. It never reads the file contents.
The secret directory must stay outside the checkout, scratch, run records, engine and workflow inputs.
The private sandbox must drop these variables and deny reads of the secret directory.
The existing prelaunch cleanup removes the private files after the run.

The parent writes `HOST_CHECKOUT_PREPARED` directly into the process environment.
User variables cannot replace this proof. The workflow verifies it with `bun run host:checkout` before it uses the clone.
The proof fixes the execution, directory identities, initial HEAD, origin and Git configuration.

An optional `host.brokers` map selects the trusted Broker launcher for each agent.
Each entry has only `launcher` and `engine`. The Broker selects the account automatically.
The launcher and engine must be canonical, outside writable roots and protected from group or other writes.
`host.agents` still names the expected real CLI. The broker prefix refuses another resolved CLI.
The outer launcher uses the trusted operator home and the configured run profile.
It sets `BROKER_ENGINE` and `BROKER_SANDBOX_PREFIX`. It sets no account variable.
The wrapper clears inherited `BROKER_BIN_CLAUDE` and `BROKER_BIN_CODEX`.
For Claude or Codex it sets only the matching variable to the same resolved path as `allowedBinary`.
Use a Broker that checks this path and removes both variables before it starts the agent.
Keep the full installed version at this path until all runs that use it finish, including paused runs.
If the version disappears, the Broker must stop the launch without selecting a replacement.
The sandbox must replace the body home with its own writable run directory.
It stores no model credential. Model authentication must enter through the broker process environment.
Codex and AGY stay blocked when the broker selects a profile outside the run.

Each wrapped call writes a private intent before it starts a child.
The final intent fixes the supervisor receipt hash and checkout verification result.
Native cleanup requires the original process group to stop and every supervisor to confirm no survivors.
It also requires successful checkout verification for every wrapped call.
A missing or incomplete receipt keeps the claim and checkout held. Native cleanup does not query Docker.
Retention removes scratch only after it verifies the saved directory owner, device and inode.

Optional `host.scratchCleanup` removes configured rebuildable directories before normal retention:

```json
{"host": {"scratchCleanup": ["build-cache", "test-mirror", "build-output", "companion-cache"]}}
```

These names are synthetic examples. The operator must declare only data that the workflow can rebuild.
Each name selects one direct child directory of this run's scratch root. Paths and patterns are refused.
An absent or empty list keeps the existing behavior. The engine supplies no project defaults.
The operator must confirm that the receiving service and other runs do not use these directories after handoff.

The worker requires a saved successful handoff, a confirmed release, stopped writers and a confirmed removed checkout.
It also verifies the scratch directory owner, device and inode. It refuses links and paths that overlap recorded evidence or inputs.
Failed runs keep their scratch unless the separate setting below applies. Pending and retained runs keep it for recovery.
Native resume remains unsupported.
The worker keeps the scratch root, all unlisted data, run history, artifacts, snapshots and transfer receipts.
Each cleanup records removed, absent and skipped names in `hostStartup.scratchCleanup` in `launch.json`.
Cleanup failure does not change the Task result. Normal retention settings remain unchanged.

Optional `host.failedScratchCleanup` selects a subset of `host.scratchCleanup` for future failed runs:

```json
{"host": {"scratchCleanup": ["build-cache", "test-mirror", "build-output"], "failedScratchCleanup": ["build-cache", "test-mirror"]}}
```

An absent or empty list disables this policy. The operator must select only reproducible data.
The engine records the list at startup in the private owner file and the saved run.
All three copies must match the saved configuration. Old roots and running attempts do not acquire this policy.
There is no historical sweep or cleanup command.

A failed result needs a positive exit code, a finish time and a confirmed block or release.
The saved result must match memory. Signals, held claims, pending handoffs, publication uncertainty and cleanup errors prevent removal.
Resume, finalize, retained and interrupted runs keep their inputs. Any outcome recovery record prevents failed cleanup.
A pending deferred outcome also prevents it. The same scratch identity and stopped-writer checks apply.

Failed cleanup preserves the checkout, discarded checkout paths, recovery patches and all recorded evidence.
It also preserves logs, artifacts, snapshots, run history, the scratch root and unlisted data.
The checkout can remain present. Cleanup records its result in `hostStartup.scratchCleanup` without changing the failed Task result.

Worker cleanup removes run profiles after it confirms stopped writers and successful checkout verification.
Profiles do not enter retained artifacts. A missing stop proof keeps them private for inspection.

Native CBM access inside the sandbox and file-based model profiles require separate verification.
The operator controls live starts, production pins and dispatcher holds.

## Remove one host scratch root after a confirmed transfer

Use this command only for a trusted host launch that started with `retention: false`.
It never selects runs automatically. It does not start retention or remove run history.
It preserves checkouts, workflow copies, snapshots and transfer records.
The receiving service must store the accepted decision, receipt and matching candidate manifest.
The candidate folder must contain every artifact in the manifest.

1. Prepare a private policy outside the scratch root. List only entries that the operator can rebuild.
2. Run `bun run host:scratch /absolute/run/launch.json /absolute/policy.json --dry-run`.
3. Inspect the root, entries and transfer. Confirm that no consumer needs the scratch data.
4. After authorization, run `bun run host:scratch /absolute/run/launch.json /absolute/policy.json --apply DIGEST`.
5. Check `scratch-removed.json` in the run folder. If only `scratch-removal.json` exists, inspect the interrupted removal.

Example policy for a synthetic workflow

```json
{
  "entries": ["cache", "tmp"],
  "receiptArtifact": "transfer-receipt.json",
  "optionalArtifacts": ["reservation.json"]
}
```

The policy covers each listed top-level entry and its contents. It does not accept patterns.
Set `receiptArtifact` to the required receipt in the candidate. The claim is always required.
List all conditional transfer artifacts in `optionalArtifacts`. A source file makes its copy mandatory.
The command checks each candidate file against its manifest hash and any same-name source artifact.
An unknown name at the root, an artifacts folder, recovery evidence or an incomplete transfer blocks removal.
The command preserves failed runs. It also refuses active workers, retained checkouts and uncertain ownership.
The preview binds the launch, transfer proof, policy and sorted scratch inventory to the digest.
The command checks the plan again before removal. It never follows scratch links.
It stops on an unexpected change. A failure during removal can leave a partial scratch tree.
An interruption can leave `worker.lock`. Verify the worker state and both receipts before any manual recovery.

## Optional host build admission

The frozen workflow sets GATE_ADMISSION_KIND (fast or full), GATE_ADMISSION_INDEX
(zero-based indices) and GATE_ADMISSION_DEADLINE_MS (absolute Unix milliseconds) together.
Supply matching comma-separated lists in command order. Each deadline must leave time for that command,
all later commands and publication. A reused command takes no reservation.
The engine calls the pinned scripts/gate-admission.mjs before it starts a marked local build.
The handler must match dolber-build to the plan digest and index. It must return
a fresh local grant before the deadline. Failure stops the gate with exit 125.
The engine checks HEAD and the tree before and after the wait. The approved command
uses the existing sandbox and receipt. Resume skips confirmed commands.
Mark a separate precommit command if it can run a local build. Its reservation ends before the next command.

The engine sends one JSON request per operation. Both calls use the same plan, gate PID
(`owner_pid`) and unique `reservation_id` (UUID v4). The workflow owns the shared CPU budget.
It must check the budget and reserve capacity in one transaction on `acquire`.
A valid grant echoes the reservation ID. A load sample alone cannot start the build.

The trusted wrapper uses the reservation UUID for its invocation and supervisor report.
It removes the UUID from the environment before it starts the body.
After a confirmed stop, the engine calls `release` even after failure, cancellation or timeout.
A missing or inconsistent supervisor report keeps the reservation for recovery.
A dead owner or process group alone cannot prove that all descendants stopped.
Release is idempotent. It also covers lost replies and has a separate cleanup timeout.
The handler must accept a release after the grant deadline. Exit zero confirms that the handler processed the request.
The shared ledger must recover dead owners and detect PID reuse.
Do not mark cloud commands, Docker commands or other local checks for host admission.

### Recover a host build after the wrapper exits

Run `bun run lane-launcher/host-build-recovery.mjs "$CREW_RUN_DIR"` from the pinned engine in the periodic host maintenance hook.
Use the dispatcher state directory that contains `runs`. The command does not require run retention.
Allow 15 seconds per pass. Each checkout check has a five-second limit. Later passes retry deferred entries.
The wrapper indexes each reserved invocation in `host-build-recovery` before it starts the body.
The normal path removes the index entry after a confirmed stop.

After the wrapper, owner and launch group exit, maintenance checks the private invocation and supervisor report.
It checks the pinned workflow and original checkout identity before it runs the original checkout verifier again.
A successful check records a recovered stop with no command result. The next ledger transaction reclaims the reservation.
The check never reruns a build, publishes work or releases a claim.

Missing evidence keeps the control directory and reservation. The first failure writes `<uuid>.warning`
in the index and emits `HOST_BUILD_STOP_UNCONFIRMED` with that UUID to the maintenance log.
Each later pass retries without repeating the warning. A late valid report permits recovery.
A mismatched or failed final report requires inspection. Never create a substitute report.
Exit 2 indicates a failure of the maintenance pass itself. An unresolved build leaves other work available.

### Recheck a refused checkout

A finished invocation with `verified: false` keeps its CPU reservation. The maintenance log warns once per UUID.
The operator can inspect pending cases without starting a command in the checkout.

1. Run `bun run lane-launcher/host-build-recovery.mjs "$CREW_RUN_DIR" --list` from the pinned engine.
2. Select the original UUID. Check `stop_confirmed` and `checkout_verified` separately.
3. For `checkout-refused`, inspect the original verifier failure. Correct its cause in the original checkout.
4. Run `bun run lane-launcher/host-build-recovery.mjs "$CREW_RUN_DIR" --recheck "$UUID"`.
5. Check the next ledger transaction and the next maintenance log for that UUID.

Keep the control directory, verifier, invocation and guard report intact. Never edit the ledger.
A missing stop proof blocks the verifier. A changed checkout identity, changed workflow or failed verifier keeps the case open.
The operator command checks the stop proof again after verification.
It writes a separate `build-recheck-<uuid>.json` in the control directory only after both checks pass.
The file binds the original invocation, guard and verifier descriptor by SHA-256.
The matching ledger must validate that file before it returns the CPU.
Maintenance removes only the pending index entry. The warning file records the first alert.
The failed command stays failed. This procedure grants no checkout removal, claim release or publication.

### Distinguish an interrupted start from a missing report

The wrapper records its PID, its parent and the start times of the processes and group leaders.
Recovery checks these identities again. An uncertain identity keeps the reservation under review.
A different start time alone cannot replace a supervisor report.

A pressure hold before launch records a private hold receipt. The gate checks the wrapper exit and the receipt.
It returns the unused capacity and records exit 10. The gate CLI reports a failed check so the workflow can handle the hold. A command that exits 10 after launch still needs a supervisor report.
The wrapper moves the prepared record to the invocation path before it starts a supervisor.
If the wrapper dies before this move, the private prepared record proves that the body did not start.
A missing invocation alone grants no release. Keep all original control files.

The engine forwards a handler line of the form `HOST_BUILD_HELD <uuid> ...` to the gate log.
Check these IDs in the recovery list. Healthy running builds do not generate this alert.
