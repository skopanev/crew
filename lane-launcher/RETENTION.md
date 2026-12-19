# Run retention

Planner, Dolber and Lander use the same optional configuration:

```json
{
  "retention": {
    "successHours": 24,
    "failedHours": 72,
    "maxRuns": 200,
    "maxRemovals": 25
  }
}
```

These values are the defaults. Set `retention: false` to disable removal.
The folder limit can remove older terminal runs before their time limit expires.
Active runs and unresolved claims or publications remain protected. They can exceed the folder limit.
Retention also keeps a run if any attempt or backup in its folders contains a nonempty `recovery.patch`.
The first scan checks the artifacts of each attempt. Only removal candidates need a full directory scan.
This scan runs after the writer checks and before archival. An empty regular patch does not block removal.
Retention keeps ambiguous patch entries and skips runs it cannot inspect. It does not infer a backup from a history record.

A background process checks each dispatcher at most once per minute.
A completed worker also starts a check. An older dispatcher needs a restart for idle checks.
Each check removes at most `maxRemovals` folders. Further checks clear a larger backlog.
Rendering and selection do not wait for filesystem removal.
The janitor runs in a separate process group and survives a worker tab closing.
The latest cleanup report is `runs_folder/.retention-last.json`.

Before removal, the engine saves and syncs a compact JSON summary in `history_folder`.
The default location is `runs_folder + "-history"`. Dolber uses its dispatcher `runs` folder.
The history folder must be outside the run folder. Dashboards read the saved summaries.
Summaries keep identity, result, reason code, start, end and engine version.
New planner runs also record the selected title before a workflow removes its working input.
Older runs without title evidence show their object address.

The engine checks saved PIDs, host process directories, command arguments and running Docker mounts.
It preserves a folder when it cannot confirm that its writers stopped.
`ps`, `lsof` and Docker must be available for removal. A dry run uses the same checks.
An unresolved test-result publication also prevents Dolber removal.

A nested Docker run can record a PID that a different process uses on the host.
The engine checks the host start time only for a plain, owned lock from the completed run.
The host process must start after the run ends. The launch process group must also be gone.
If the engine cannot verify these facts, it keeps the run.
It checks the lock again before archival. The host and Docker writer checks still apply.

Owned workflow copies and config snapshots expire with their run.
Each workflow copy contains the tracked definition project. It excludes ignored files.
A snapshot manifest or ownership receipt must link a copy to the terminal run.
Unlinked legacy snapshots remain protected. The engine does not scan unrelated runtime folders.

Lander removes its integration clone after claim release, saved history and confirmed writer shutdown.
The gate receipt can confirm a stopped timeout. Otherwise, the host and Docker checks must succeed.
The persistent candidate bundle and gate checkpoint remain separate from the clone.
A later run can restore the candidate after the clone has been removed.

A red branch needs its original Task contract and branch proof for repair.
The engine saves these small files under `history_folder/evidence` before removing a run.
Set `repairDelivery.historyFolder` when Lander uses a custom history folder.
The existing retained proof path stays available until its Task lands.
Old retained check logs can expire under the same time and count limits after a terminal history record exists.
The small proof directories remain outside the run count until their Tasks land.
Unknown legacy integration clones remain protected.

Inspect a configuration without changing its files:

```sh
node lane-launcher/run-retention.mjs /absolute/path/config.json --dry-run
```

The report lists removable folders, protected counts and errors.
A dry run does not write history, locks or retention receipts.

## Checkout recovery

Use a trusted private launch record for one stopped native run.
Keep the original checkout and its run. This command never issues a cleanup receipt or changes a claim.

1. Run `bun run checkout:recover /absolute/path/to/launch.json --dry-run`.
2. Check the original Task, checkout, base and HEAD in the plan.
3. Stop if the plan shows `kind: initial-clone`. This preview cannot prepare a bundle or authorize removal.
4. For a backup plan, run `bun run checkout:recover /absolute/path/to/launch.json --prepare DIGEST` with the preview digest.

The command verifies the recorded claim, clone proof, directory identities, Git origin and stopped writers.
An initial clone preview requires one confirmed infrastructure release and the original target at the recorded base.
Only the private Git directory can remain. The clone must have no index, setup marker or extra local branch.
Only this preview accepts an empty `config.worktree` in the source repository with `extensions.worktreeConfig` enabled.
It checks ownership, permissions and the configuration fingerprint twice. The checkout must have no worktree configuration.
Keep the checkout and the dispatch exclusion until the operator verifies the next action.

Two other cases permit a backup.

- A confirmed handoff lacks a cleanup receipt. Each Task must be archived in Joppa.
  The local remote-tracking target must contain the checkout HEAD. The command does not fetch.
- A released infrastructure failure lacks `.git/lane-base`.
  Only this backup can use the original host base when the marker is absent.
  The target branch must have one commit directly above the verified base.

Each preparation creates a private directory under `stateDir/checkout-recovery`.
The incremental Git bundle needs the recorded base. Keep that commit available.
Use only a complete `recovery.json` with its matching `source.bundle` and SHA-256.
The bundle preserves committed history. It excludes ignored files.
Inspect the changes before any restore. A failed setup commit can remove tracked files.
