# Host preparation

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
Normal Dolber refuses `laneRuntime: host` before credential reads or claims until these boundaries are implemented and verified.
Omitting `laneRuntime`, or setting it to `docker`, preserves existing behavior.
`dockerEngine` still selects Docker-in-Docker. Its meaning does not change.
Host configuration rejects Docker resource settings and private directory mounts instead of ignoring them.

No production pin, existing workflow, frozen packet or Tester protocol changes in this preparation contract.

## Worker startup preparation

The pinned engine exports the async `prepareHostWorkerStartup` from `lane-launcher/host-worker-startup.mjs`.
The trusted caller supplies the run, its canonical checkout, a control directory and workflow variables.
The function prepares a native command. It does not claim a Task or start a process.
The caller must save the updated run before execution. The run records its unique `laneTmp` and control paths.

Configure these host fields:

1. `agents`: executable paths for the required `codex`, `claude`, `opencode` or `agy` commands.
2. `agentPrefix`: an argument array for the private supervisor and sandbox command.
3. `path`: the real executable search path, without generated wrappers.

Prefix arguments can use `{checkout}`, `{laneTmp}`, `{engine}`, `{workflow}` and `{receipt}`.
The first prefix item must name an absolute executable. The function appends the resolved agent executable and its original arguments.
Executable wrappers preserve standard input, output and argument boundaries. They create no new process group.
Set `host.verifyCommand` to the trusted checkout check. It runs after every agent or candidate command.
The control directory must stay outside the writable checkout and scratch root.

Agent nodes must select `HOST_AGENT_PATH` as their `env.PATH`.
They can select `HOST_CODEX_HOME`, `HOST_CLAUDE_HOME` and `HOST_AGY_HOME` for their own profiles.
Shell nodes keep `LANE_PATH`. They do not select the agent wrappers.
The private sandbox receives the clean real path through `LANE_PATH`.
The prefix must enforce the configured OS boundary and process supervision.

Joppa OAuth stays with the trusted parent. Startup preparation passes no service credential.
Model authentication still requires a separate, process-scoped broker contract.
The normal dispatcher remains blocked for host execution. A prepared command does not prove production readiness.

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
