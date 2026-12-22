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
| `bun run lane:recover LAUNCH.json [--dry-run\|--apply DIGEST] [--note FILE]` | [Inspect a stopped lane](lane-launcher/README.md). Preserve an unstarted repair clone, recover an interrupted lane or [release a verified pressure hold](lane-launcher/HOST_HOLD.md#operator-release). |
| `bun run checkout:recover LAUNCH.json [--dry-run\|--prepare DIGEST]` | [Verify and back up a stopped native checkout](lane-launcher/RETENTION.md#checkout-recovery). Keep the original checkout. |
| `bun run gates run\|verify\|bindings\|existing` | Run checks or verify their evidence in the current checkout. |
| `bun run sources:sync SOURCE_ROOT CONNECTOR [IMAGE]` | Refresh the configured canonical repositories and shared CBM. |
| `bun run cbm:connect COMMAND SOURCE_ROOT CACHE_DIR OUTPUT` | Ask Broker to create the lane's CBM connector. |
| `bun run cbm:connect --host COMMAND SOURCE_ROOT CACHE_DIR OUTPUT` | Create the connector with native host addresses. |
| `bun run cbm:connect --joppa OUTPUT` | Create the Joppa connector from the configured command environment. |
| `bun run private:paths TICKET` | Validate configured private directories and print their checkout targets. |
| `bun run ready:branch import\|check\|guard` | Import a configured source branch or check it inside the current lane environment. |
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
| `bun run lander:return-isolated CONFIG RUN TASK REVISION PARSER SHA256` | [Preview a held branch return](lander/README.md#return-one-held-branch). |
| `bun run tester:return-stale CONFIG TASK REVISION` | [Preview a stopped repair with added Tests](#stopped-repair). |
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

## Planner cursor recovery

Ranked AC selection with strict dependencies starts with one candidate per request.
If the cursor changes, the planner reads only addresses and revisions in pages of up to 25.
This applies to a single AC queue with return filters and no batch or repository slots.
The planner discards interrupted snapshots. It tries up to five snapshots in each of two retries.
If all attempts fail, the planner reports the error and starts no work from that pass.
It requests the candidate and dependency fields for up to 25 addresses at a time.
It reads missing or incomplete details separately. An incomplete reply cannot exclude a candidate.
The planner checks dependencies and admission one candidate at a time in server order until it fills the free slots.
Changed rows must qualify again on the next pass. Admission and claim checks still apply.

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

## Stopped repair

Use `bun run tester:return-stale CONFIG TASK REVISION` with a trusted host Tester configuration.
The command loads the operator's Tester modules from the adjacent `tester` directory.
It verifies the pending merge conflict, the original claim, all direct connector stops and the parent hold.
It requires new Tests and unchanged earlier Tests. A refresh, a heartbeat or an unrelated hold stops this procedure.

Check the preview and obtain approval for the specific return.
Append `--apply DIGEST` only for that approved preview.
The command checks the evidence again and saves the Task stage and parent tags in one batch with two notes.
The Task keeps its stopped Tester record, delivery, tags and counters.
A separate index in the configured Tester repairs folder links the stopped snapshot to the original failure.
Dolber must create a new repair candidate. Require fresh review and Tester results.

If publication stops, inspect the hidden `.stale-<key>` directory and the Joppa receipt.
The index becomes visible only after a confirmed batch. Do not retry an uncertain request.

## Pending host offer with missing scratch

A coordinator can call `inspectMissingScratch({stateFile, stateDir, artifact})` from
`lane-launcher/missing-scratch.mjs` under the offer lock before another preparation attempt.
Use the dispatcher state directory and the original launch and offer files.
Check for durable admission first. Keep its replay path available.

The function reads local evidence only. A null result keeps the ordinary path.
An error requires inspection. A held result identifies a stopped offer whose original private directory was lost.
Verify the live Task revision and holder. Exclude competing admissions and returns before recording a separate hold.
Skip preparation and transfer for that offer. Check the evidence again if it changes.
The hold gives no permission to release the claim, reset counters, remove the checkout or publish a result.
