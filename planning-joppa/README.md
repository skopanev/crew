# Configured Joppa workflows

Run a configured workflow through the existing dispatcher:

```sh
sh lane-launcher/planner-joppa.sh /absolute/path/to/flow.json
sh lane-launcher/planner-joppa.sh /absolute/path/to/flow.json --item-id ac:example --dry-run
```

Set `workflow` to an existing absolute Medulla workflow path.
Set `mcp_command` to the OAuth connector command.
The legacy Requirement planner and worker token configuration are removed.

## Selection

`queue.nextConfiguredItem` reads native Joppa pages within one selection pass.
The server applies the configured kind, stage, assignee, tags, order, and local dependency filters.
`blocked:false` applies only when `wait_for_dependencies:true`.
Dolber always requests `blocked:false`.
The current planner and Lander configs do not request this filter.

The dispatcher starts the first available items within its free capacity.
Local run history prevents duplicate starts.
Each pass starts without a cursor. Rejected or reserved rows do not consume free capacity.
A changed snapshot restarts paging within the same pass.
A full pool does not discover candidates.
Configured admission runs before a candidate consumes capacity.
`configured-selection.configuredSelection` also checks the configured direct child filters through native lists.
It skips an excluded object on every pass and can select it after its children change, without a parent revision change.
Other configured context checks still run during preparation.

`urgent.normalizeUrgent` combines compatible Writer stages into one native query.
`configured-selection.configuredSelection` shares native pages across compatible Lander repository slots during one pass.
Each slot starts at most one run.
Overlapping slots cannot start the same selected object twice.
A batch counts complete branch units and retains its configured minimum and age checks.
Selection reads complete branch membership before admission.
Preparation reads the selected branch members again before its atomic claim.
Repository slot displays use `native-availability.availableCounts` to read one aggregate per tick.
The query preserves the native queue filter, including unassigned items, dependencies, urgent tiers, and excluded tags.
The display counts pending items. Batch selection still counts branch units and keeps its admission checks.
Local claim recovery does not hide a valid server count. Failed aggregate reads still show `unknown`.
Flows without slots retain the discovery-based queue display.

## Preparation

`flow_context.load` reads and validates the selected item and its configured context.
It applies `admission_module`, `exclude_children`, references, and related context before the claim.
`flow_stages.prepare` records `ADMISSION_SKIP` when admission refuses the selected item.
It uses the same result when excluded children appear before preparation.
It emits `SKIPPED` without a claim, model call, or failure escalation.
The operator workflow must route `SKIPPED` to `__exit_ok__`.
The next tick can select another item.
A transport error or invalid admission response remains a technical failure.

An admission module exports `admission(row, effectiveProfile, read)` and returns a boolean.
Its reader permits workspace reads only.
Each preparation has a fresh reader and a 30-second admission deadline.
Input profiles preserve their context and publication permissions in the run snapshot.

`joppa-claims.claimTask` validates the selected Dolber Task before repository execution.
It checks parent state, Task contract, dependencies, remote links, and publication evidence.
Dispatch preflight reads Joppa without mutations. It reports an archived prerequisite without a commit as a required consumer return.
The ordinary worker returns that selected consumer for replanning before its claim or model calls.
The revision guard prevents that return from overwriting another claim.
Git ancestry and remote dependency checks remain client checks.

## Publication and recovery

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
