# Crew

Medulla workflows for planning Joppa Tasks, implementing them and auditing code against the specification.

## Workflows

- [Joppa planning](planning-joppa/README.md): plan one acceptance criterion or Requirement
  and publish scoped Joppa Tasks. [planning](planning/README.md) describes the graph configuration.
  Project repositories supply their role workflows and prompts.
- [Lane](lane/README.md): implement one claimed Joppa Task, check it, review it and
  deliver it. The host worker records the outcome in Joppa.
- [Dolber](lane-launcher/README.md): select available Joppa Tasks and launch lanes
  within the configured dispatcher limit.
- [Lander](lander/README.md): integrate checked branches, run full batch checks, and complete only Tasks proven in target ancestry.
- [Auditor](audit/README.md): send confirmed code and specification deviations to an inbox.
  Missing implementation does not produce findings.

## Commands

Run these commands from the Crew directory. Run `bun run` to list the available scripts.
Each panel reads its project, filters, repositories and limits from its configuration file.

| Command | Action |
| --- | --- |
| `bun run deps` | Install the exact dependencies from the lockfile. |
| `bun run host:check CONFIG.json` | [Check one native shell workflow](lane-launcher/host-runtime.md) without Tasks, agents or credentials. Real host work remains blocked. |
| `bun run candidate:run COMMAND ARGUMENTS` | Run a candidate command through the configured host boundary. |
| `bun run host:checkout PROOF CHECKOUT EXECUTION_ID` | Verify a native clone before workflow setup. |
| `bun run checkout:recover LAUNCH.json [--dry-run\|--prepare DIGEST]` | [Verify and back up a stopped native checkout](lane-launcher/RETENTION.md#checkout-recovery). Keep the original checkout. |
| `bun run gates run\|verify\|bindings\|existing` | Run checks or verify their evidence in the current checkout. |
| `bun run sources:sync SOURCE_ROOT CONNECTOR [IMAGE]` | Refresh the configured canonical repositories and shared CBM. |
| `bun run cbm:connect COMMAND SOURCE_ROOT CACHE_DIR OUTPUT` | Ask Broker to create the lane's CBM connector. |
| `bun run cbm:connect --host COMMAND SOURCE_ROOT CACHE_DIR OUTPUT` | Create the connector with native host addresses. |
| `bun run cbm:connect --joppa OUTPUT` | Create the Joppa connector from the configured command environment. |
| `bun run private:paths TICKET` | Validate configured private directories and print their checkout targets. |
| `bun run ready:branch import\|check\|guard` | Import a configured source branch or check it inside the current lane environment. |
| `bun run outcome:initial LAUNCH.json CONFIG.json FIELD --dry-run` | [Inspect a held timeout before the initial checkout](lane-launcher/INITIAL_TIMEOUT.md). |
| `bun run outcome:recover /path/to/launch.json [--dry-run\|--apply]` | Inspect or retry the native outcome of one stopped, held lane. |
| `bun run repair:admission LANDER.json TASK REVISION HEAD BASE REASON FIX BUNDLE --dry-run` | [Check one admission refusal](lane-launcher/ADMISSION_RETURN.md) against a prepared correction. |
| `bun run repair:release LANDER.json RUN TASK REVISION WORKSPACE_UUID RECEIPT.json RECEIPT_SHA256 --dry-run` | [Check a missing infrastructure release](lane-launcher/ADMISSION_RETURN.md#recover-a-missing-infrastructure-release) after a parent stop. |
| `bun run repair:admission:check LANDER.json TASK REVISION DIGEST [ORIGINAL.json] --dry-run` | [Recheck a recorded admission decision](lane-launcher/ADMISSION_RETURN.md#verify-a-return-after-a-runtime-change) without writing a return. |
| `bun run lander:recover-prepush LANDER.json RUN --dry-run` | [Inspect a stopped batch](lander/README.md#release-a-stopped-prepush-batch) after a parent hold and a verified prepush failure. |
| `bun run repair:size LANDER TASK REVISION PRIOR_DIGEST --dry-run` | [Check a returned delivery on an advanced target](lane-launcher/GROUP_RETURN.md#refresh-a-size-return). |
| `bun run repair:group LANDER.json RUN TASK [--dry-run\|--apply DIGEST]` | [Return one branch for compatibility review](lane-launcher/GROUP_RETURN.md) after a verified group refusal. |
| `bun run pressure:continue LAUNCH CONFIG PINS --dry-run` | [Check one held host claim](lane-launcher/HOST_HOLD.md#continue-a-confirmed-host-hold) before continuation. |
| `bun run pressure:import LAUNCH CONFIG PINS --dry-run` | [Check one saved host patch](lane-launcher/HOST_HOLD.md#stage-a-reviewed-patch) before a new claim. |
| `bun run infra:recover LAUNCH.json CONFIG.json FIX_COMMIT [--dry-run]` | Inspect one confirmed preparation infrastructure hold. Preserve its counters and source. |
| `bun run cbm:probe CONNECTOR [PROJECT...] [--image IMAGE]` | Check the connector and required CBM tools. |
| `bun run auditor:context` | Read the claimed criterion's parent and siblings for an audit. |
| `bun run review:synthesis` | Combine the configured reviewers' reports and verdicts. |
| `bun run hook:state MODE [HOME]` | Manage internal hook state or configure the agent's MCP connector. |
| `bun run dolber /path/to/config.json --dry-run` | Preview available work without claims or new tabs. |
| `bun run dolber /path/to/config.json --once` | Start at most one available lane. |
| `bun run dolber /path/to/config.json` | Select and launch work continuously. |
| `bun run planner /path/to/config.json` | Show the planning dashboard and run configured planning workflows. |
| `bun run planner /path/to/config.json --once` | Run one planning selection. |
| `bun run lander /path/to/config.json` | Run the configured integration workflow through the shared dashboard. |
| `bun run lander:status /path/to/config.json` | Show retained integration evidence. |
| `bun run lander:stage build\|push\|cleanup` | Run an internal integration stage with the current run environment. |
| `bun run lander:complete-ac` | Apply the configured acceptance policy after Task publication. |
| `bun run auditor /path/to/config.json` | Audit code against the configured specification and publish confirmed findings. |
| `bun run start /path/to/panels.json --dry-run` | Preview the three panel tabs and their commands. |
| `bun run start /path/to/panels.json` | Open the auditor, Dolber and planner tabs in Herdr. |
| `bun run test-author /path/to/config.json --dry-run` | Preview the configured test-author selection. |
| `bun run environment /path/to/environment.json` | Install a versioned panel environment and print its manifest. |
| `bun run environment /path/to/environment.json --run` | Install the environment and start its configured command. |
| `bun run check:public --tree HEAD` | Check the committed source and Git identity before publication. |
| `bun run check:mcp` | Run the existing MCP transport and lifecycle checks. |
| `bun run check:planner` | Run the existing reader, concurrency, detached worker and shutdown checks. |
| `bun run mcp --url https://service.example/mcp --workspace sample --mcp-command '["connector", "mcp"]'` | Serve workspace reads to an agent through MCP stdio. |
| `bun run flow prepare` | Read configured inputs and take their planning claims. |
| `bun run flow capture NAME` | Save the completed agent response as an artifact. |
| `bun run flow verify` | Check claimed revisions, context membership and schema compatibility. |
| `bun run flow publish` | Publish reviewed operations and release the claims in one native batch. |
| `bun run flow fail` | Record the failure and release this run's current claims. |
| `bun run flow prepare_critic` | Prepare the configured critic's reader and tool access. |
| `bun run flow:launch --config /path/to/config.json --item-id criterion:sample --dry-run` | Validate one workflow launch without claims or model calls. |
| `bun run flow:claim acquire /path/to/config.json /path/to/run criterion:sample 3` | Take a revision-checked dispatcher claim. |
| `bun run flow:claim release /path/to/config.json /path/to/run` | Release a selected worker's claim after it stops. |

Dolber and planner write claims and results when they start work.
The auditor publishes confirmed findings to the configured inbox.
Use Ctrl+C to stop a continuous panel.
The `flow` commands run inside Medulla. They read the run directory and frozen configuration from its environment.

## Panel configuration

Pass a local JSON file to Dolber. Start from
[lane-launcher/dolber-joppa.example.json](lane-launcher/dolber-joppa.example.json).
Local configuration files are ignored by Git.

```sh
bun run dolber /path/to/config.json --dry-run
bun run dolber /path/to/config.json --once
```

`--dry-run` previews one selection without claiming or opening a tab.
`--once` starts at most one lane when `launchLanes` is true. Without either flag,
Dolber repeats at the configured interval until Ctrl+C.

Run all panel commands from the Crew directory through `bun run`.
Use `bun run planner`, `bun run auditor`, `bun run lander`, or `bun run start`
with the same configuration arguments as the corresponding panel.

The config supplies the Joppa workspace and project, workers, source root,
repositories with their target branches and checks, shared CBM connector,
Git key directory, dispatcher ID, and lane limit.
See [lane-launcher/dolber-joppa.md](lane-launcher/dolber-joppa.md).

## Runtime

Start a panel in a versioned environment with:

```sh
bun run environment /path/to/environment.json --run
```

The environment specification declares the code sources and path bindings:

```json
{
  "root": "/path/to/environments",
  "sources": {
    "engine": {"repository": "/path/to/crew", "ref": "engine-v76"},
    "role": {"repository": "/path/to/roles", "ref": "main"}
  },
  "config": {"source": "role", "path": "panel.json"},
  "bindings": {
    "workflow": "{role}/workflow/workflow.yaml",
    "vars.CODE_DIR": "{role}/workflow"
  },
  "external": ["context.token_file"],
  "command": ["bun", "run", "--cwd", "{engine}", "planner", "{config}"]
}
```

The installer resolves each Git ref to a commit and creates detached worktrees.
It binds only the declared fields. External fields remain live, including credential paths.
Plain labels stay unchanged when a source directory has the same name.
Managed paths cannot contain a `..` segment. Name another source explicitly instead.
The native filesystem resolver checks the complete symbolic link chain before a code path can run.
Use absolute paths for external resources and run artifacts.
It checks the code and generated config again before reuse.
Without `--run`, it installs the environment and prints its manifest.
Use an immutable engine tag from [Engine releases](ENGINE_RELEASES.md).
Old panels and workers retain their paths. Remove an old environment only after all its processes finish.

Dashboard headers show `avg pace: N/hr` from successful completions in the last six hours.
The divisor is the retained history span, up to six hours. Less than one hour shows `avg pace: ?`.
The rate uses all retained runs, even when the table shows only 30 rows.
Lander counts unique confirmed landed branches, including accepted branches in partial batches.
The display reads local run evidence. It makes no additional Joppa requests and creates no metric files.
Keep run artifacts outside the code worktrees.

The entire source root is read-only. Each Task run has a writable private checkout
at `<worktreeRoot>/<execution-id>` with its own `.git`. Run artifacts are
stored separately. Retained work is never reset by a new launch.

All lanes access shared host CBM storage through the configured connector. Crew
does not copy databases, start CBM daemons, or index worktrees.

Role contracts and memory come from Joppa `POST /api/data`.
Set `context` in the launch config. It names the endpoint, optional workspace and root,
private `token_file`, role map, type selections, fields and filter bindings.
The key must be a workspace Read key (`jpr_`), not an MCP or mutation token.
SessionStart reads the complete contract. Prompt and tool hooks query scoped memory.
A failed baseline or a response above `max_chars` stops the agent without truncation.
The configured memory service supplies the role records.

`roles/*.jsonl` retain the earlier recovery drafts. Runtime does not read them.
Git pushes do not export context or credentials. Joppa stores the current contracts.

The default runtime user is `501:501`. Browser downloads remain part of the project setup.

Each lane uses the broker's on-demand private Docker engine for integration tests.
Its Docker storage is removed with the lane container. No host Docker socket is mounted.
Host Medulla, Docker, curl, jq, Git credentials, and the shared CBM connector
must be available. Startup runs `bun run sources:sync`. Crew locks each required working copy, fetches its target,
and advances the checkout to its
configured branch by fast-forward. Crew then checks or updates the shared CBM index. Up to four
repositories refresh Git in parallel. Their CBM calls use one shared MCP session. Each repository
lock is held until CBM reports ready for that canonical root.
Dirty or diverged sources stop startup. Dry runs do not refresh sources or CBM.

By default, startup checks all configured repositories. To limit the checks, set
`syncDependencies` on every entry in `repositories`. List the IDs of all other
working copies that the selected repository needs. Use `[]` for no other working copies.
For example, set `"syncDependencies": ["library"]` on a client that builds a shared library.
Crew always checks the selected repository. It does not expand the lists recursively.

Use `syncRefs` only for consumers that read committed Git objects directly.
Crew fetches each listed target under its lock. It does not read or update the working copy
or refresh its CBM index. Do not list the same ID twice or include the selected ID.
Both host and container startup use these lists. A standalone sync without a selected
repository checks all working copies.
