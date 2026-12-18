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
