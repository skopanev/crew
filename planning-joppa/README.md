# Configured Joppa workflows

Run a configured workflow through the existing dispatcher:

```sh
sh lane-launcher/planner-joppa.sh /absolute/path/to/flow.json
sh lane-launcher/planner-joppa.sh /absolute/path/to/flow.json --item-id ac:example --dry-run
```

Set `workflow` to an existing absolute Medulla workflow path.
Set `mcp_command` to the OAuth connector command.
The legacy Requirement planner and worker token configuration are removed.

## Confirm a running dispatcher

Use the controller lock for a version change. Keep paused and stopped roles in their current state.
For each active dashboard with an absolute runtime pin, import `dispatcherVersion` from
[`dispatcher-version.mjs`](../lane-launcher/dispatcher-version.mjs).
Wait for a stable owner of `runs_folder/dispatch.lock` before the probe.

```js
await dispatcherVersion(absoluteConfigFile, fullCommit, {kind: 'planning'})
```

The probe checks the lock holder, process start time, command, working directory and Git commit twice.
It expects `bun planning-joppa/dashboard.mjs CONFIG` from the runtime root.
A dashboard checks the runtime before and after each automatic selection.
It records the first completed selection in `runs_folder/first-selection.json`.
An empty queue counts. A capacity wait, a partial read and a failed read do not count.

- Accept only `confirmed` for the expected runtime and the current process.
- Probe again on `pending`. Keep that dispatcher running.
- On `mismatch`, verify panel ownership, the pin, process identity and start conditions again.
  Replace only the stale dispatcher. Detached workers keep their claims.
  Wait for all inline work to finish before stopping an inline dashboard.
- If the probe fails, report the role as unverified. Do not send a signal.

## Selection

`queue.nextConfiguredItem` reads native Joppa pages within one selection pass.
The server applies the configured kind, stage, assignee, tags, order, and local dependency filters.
`blocked:false` applies only when `wait_for_dependencies:true`.
Dolber always requests `blocked:false`.
The current planner and Lander configs do not request this filter.

Set `require_done_ac_dependencies` to `true` in the shared profile to require completed local AC prerequisites.
Enable `wait_for_dependencies` for the planning stages that check dependencies.
Each live prerequisite AC must be green, at stage `done`, unassigned and free of excluded tags.
Configure hold tags in `exclude_tags` for planning and `joppa.excludeTags` for Task claims.
A waiting item keeps its revision. Selection continues with the next server cursor.
The next pass checks the dependencies again. The claim also checks the current state.

The dispatcher starts the first available items within its free capacity.
Local run history prevents duplicate starts.
Each pass starts without a cursor. Rejected or reserved rows do not consume free capacity.
A changed snapshot restarts paging within the same pass.
A full pool does not discover candidates.
Configured admission runs before a candidate consumes capacity.
`configured-selection.configuredSelection` sends direct child conditions as native `no_child` and `has_child` filters.
It skips an excluded object on every pass and can select it after its children change, without a parent revision change.
Other configured context checks still run during preparation.

`urgent.normalizeUrgent` combines compatible Writer stages into one native query.
`configured-selection.configuredSelection` shares native pages across compatible Lander repository slots during one pass.
The parent query applies child exclusions, exceptions, and priority without separate child lists or local parent sets.
By default, grouped tag inputs rank urgency first, child priority second, input order third, and the configured order last.
Set top-level `return_filters` to rank urgent items first, then all returns, then ordinary items.
Use one to ten native filters with `data`, `filled`, `range` or `has_child`. A match on any filter marks a return.
For example, use `[{"filled":["feedback"]},{"range":{"revisions":{"gt":0}}}]`.
Use the native order `data.priority asc`, `dependents desc`, `age asc` within each group.
Pass the same configuration to `selectionQuery` and `selectionPages(read, query, {paginate:true, config})`.
Joppa applies one tier per rank. Each tier can combine equivalent alternatives with `any_of`.
Multiple eligibility clauses require Joppa support for `all_of` inside a tier.
The return rank requires both a matching return reason and a matching eligibility clause.
The server orders all matches in a rank and returns each address once.
Each candidate request reads one row, including cursor retries. A single pass can fill multiple free slots.
The candidate page supplies the total for the original union. Branch membership reads and claim checks keep their separate limits.
The first matching input owns admission. A later input cannot bypass its child exclusions.
Preparation still checks live children before the claim.
Each slot starts at most one run.
Overlapping slots cannot start the same selected object twice.
A batch counts complete branch units and retains its configured minimum and age checks.
Selection reads complete branch membership before admission.
Preparation reads the selected branch members again before its atomic claim.
All flow displays use `native-availability.availableCounts` to read native counts on every selection tick, including full capacity.
The query preserves the native queue filter, including unassigned items, dependencies, urgent tiers, excluded tags, and child conditions.
The repository queue display counts matching items. Batch selection still counts branch units and keeps its admission checks.
Local claim recovery does not change the aggregate. Failed aggregate reads show `ERROR`.
Set an input's `symbol` to replace the label before its available count, or `""` to show only the number.
The header shows the exact native queue count for each input. Selection still checks each candidate before admission.
The header hides zero input counts. It shows `available 0` when all input counts are zero.
The last completed count stays visible during the next read. A config reload clears counts from the previous filter.
Local rejection logs name the item, reason, and check time.
The header groups skipped items by reason code, such as `IMPLEMENT_QUEUE_FULL:62`.
All panels use two or three header lines with the same field order.
Line one shows `<STEP> · X/Y running · N/h`. Line two shows `ready N` by urgency and priority, without input buckets or emoji.
Line three shows the free lane count and one main plain reason. It stays hidden when all lanes run.
Gate limits and batch waits take priority. Ready work shows `starting next run(s)` when no gate blocks it.
An empty ready queue shows its largest blocker, or `no work in queue`. Claimed counts never appear as an idle reason.
The total counts the native union of input scopes, so overlapping inputs do not inflate it.
When lanes are free, native aggregates show claims, excluded tags, dependencies and child blockers from the current tick.
Selection adds admission, retry, cooldown and batch-wait counts. Zero reasons stay hidden. The header shows the five largest reasons.
Each reason counts the native union of input scopes. The same item counts once per reason.
Different constraints can still match the same item, so counts of different reasons must not be added together.
Set `idle_reason_labels` to map a reason code to a short display label. For example, `{"TAG:needs-owner":"Owner"}`.
Labels can use `{count}`, `{current}` and `{limit}` placeholders. Keep project stage names in these configured labels.
Structural publication checks one ancestor path against the configured scope roots and reuses reads within the batch.
It reads only current identity, parent, presence, assignee and tags. It does not load every configured root or its comments.
Transient MCP reads retry once with the same tool arguments. A lost stdio connection reconnects before that retry.
Each new pass pins its detached runtime and copies the tracked project tree into that runtime's definition directory.
Sibling workflow imports retain their relative paths. Ignored credentials, dependencies and run history are not copied.
The pass starts Medulla from its pinned runtime, so the existing workspace mount contains the whole definition tree.
Optional `engine` chooses a runtime path or a locally available Git tag. Otherwise the pass resolves `current-runtime` at startup.
The host MCP client retries transient transport failures twice, with a new connection and delays of 2 and 5 seconds.
The shared Medulla deadline bounds initialization, calls and retries.
Reads and `joppa_batch` writes with a nonempty `request_id` can repeat. Each batch retry preserves its exact payload and request ID.
Other writes and confirmed operation refusals do not repeat.
The existing config reload applies a version change to later passes. Active passes retain their engine and definition paths.
The launch state and `runtime.json` record the version and workflow tree digest. The table shows `ENGINE` when space permits.
An authored `scripts` symlink can include shared helpers. The snapshot contains their files, without live symlinks.
Use `$MEDULLA_WORKFLOW_DIR/scripts` for calls. Paths into sibling definitions or absolute live helper paths bypass the snapshot.

MCP calls share the Medulla process budget from `MEDULLA_TIMEOUT_S`, with five seconds reserved for exit and cleanup.
A 60-second hook has 55 seconds for initialization, calls and retries together. Exhaustion reports `JOPPA_BUDGET_EXHAUSTED`.
Outside Medulla, the existing request limits remain. Writes do not receive a new transport retry.
The Python reader also retries transient `tools/list` failures once. These retries never repeat a mutation.
Aggregate failures show `COUNT_ERROR`; a changed child count can show `CHILD_BLOCKED ?` until the next tick.
A profile restricted to the configured urgent tag uses `🔥` by default.

## Preparation

`flow_context.load` reads and validates the selected item and its configured context.
It applies `admission_module`, `exclude_children`, references, and related context before the claim.
`flow_stages.prepare` records `ADMISSION_SKIP` when admission refuses the selected item.
It uses the same result when excluded children appear before preparation.
It emits `SKIPPED` without a claim, model call, or failure escalation.
The operator workflow must route `SKIPPED` to `__exit_ok__`.
The next tick can select another item.
A transport error or invalid admission response remains a technical failure.

An admission module exports `admission(row, effectiveProfile, read)`.
It returns a boolean or `{allowed: boolean, reason_code?: string}`.
It can also return the pair `reason_current` and `reason_limit` as nonnegative integer counts.
For example, the header shows `IMPLEMENT_QUEUE_FULL 36>25` when the module supplies a queue size and its limit.
A reason code uses uppercase letters, digits and underscores, starts with a letter, and has at most 80 characters.
The header and rejection logs show this code when admission refuses an item. Boolean refusals show `ADMISSION_REFUSED`.
Its reader permits workspace reads only.
Each preparation has a fresh reader and a 30-second admission deadline.
Input profiles preserve their context and publication permissions in the run snapshot.

`joppa-claims.claimTask` validates the selected Dolber Task before repository execution.
It checks parent state, Task contract, dependencies, remote links, and publication evidence.
Dispatch preflight reads Joppa without mutations. It checks only the live prerequisites that Joppa returns.
The ordinary worker returns that selected consumer for replanning before its claim or model calls.
The revision guard prevents that return from overwriting another claim.
Git ancestry and remote dependency checks remain client checks.

## Publication and recovery

Use `bun run flow:recover /path/to/launch.json --dry-run` for a pre-publication workflow interrupted by a host restart.
Apply its current preview with `bun run flow:recover /path/to/launch.json --apply DIGEST`.
The command reads the frozen configuration and original claim receipt.
It refuses active writers, terminal native outcomes and publication evidence.
It releases only matching original claims and preserves stages, counters, drafts and source trees.
It does not resume a graph that references lost temporary files.
Missing native evidence requires separate inspection. This command does not infer a safe release from missing files.

If an operator cleanup removed the native run, inspect its original selection receipt with:
`bun run flow:recover-claim CONFIG.json CLAIM.json REMOVAL.jsonl REMOVAL_ROOT --dry-run`.
Use the same arguments with `--apply DIGEST` only after reviewing the preview.
The receipt must predate the host boot. A post-boot removal entry must name the exact missing native directory.
If cleanup removed its wrapper launch, add `--removed-launch NAME` before the preview or apply option.
Use the original timestamp and UUID directory name from the incident evidence.
This mode also requires unchanged claimed revisions and no remaining launch or process for the original native run.
The command refuses active writers and changes only the original run-specific assignments.
It preserves current nodes and results. Its local receipt does not claim that planning or acceptance succeeded.

Joppa owns the current claim state. Old run folders never block a new claim after Joppa releases the item.
`planning_claims.claim_operations` refuses an assigned item and claims it at its current revision.
`planning_claims.owned` verifies the exact holder and revision before publication.
Technical failures release the claim and keep the item stage. They add no counter or stuck tag.
`publication.mutate` records durable requests before mutations.
The configured workflow controls its agents and business decisions.
The dispatcher preserves active snapshots across config reloads and refuses identity changes.
An uncertain claim or publication keeps its receipt as evidence. The current Joppa claim determines whether another run can start.
Dry-run validates configuration without MCP calls, claims, agents, or writes.

`run-files.lock` holds a process OS mutex through a pipe. The OS releases it when the dispatcher exits or dies.
Lock files can remain after a crash. Keep them in place so all processes lock the same inode.

## Restrict urgent work to selected roots

Set `"urgent_in_scope": true` next to `urgent_tag` in the dispatcher configuration.
Set `selection.parent` in each Flow input or `joppa.filter.parent` in the Task dispatcher.
Use an address or a nonempty list of addresses. Set `depth` in the same filter if needed.
Urgent work keeps its priority inside these roots. A wildcard or missing parent fails selection.
The default keeps the global urgent tier. Existing claims retain their original configuration.
