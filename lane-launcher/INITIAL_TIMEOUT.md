# Confirm a timeout before the initial checkout

Use this command only for a held host outcome after a timeout in `create_worktree`.
The original checkout must contain only the unpopulated clone. Keep the directory and all evidence in place.

1. Exclude the Task through a persistent string field in the active dispatcher's `joppa.filter.data_none`.
2. Confirm that the dispatcher has loaded this filter. Keep the exclusion active throughout recovery.
3. Check the original launch, checkout proof, claim, journal, timeout report and native outcome against the operator backup.
4. Use absolute paths and the name of the excluded field.

```sh
bun run outcome:initial LAUNCH.json CONFIG.json FIELD --dry-run
```

The preview checks the mutex owner, Task holder, claim revision, contract, checkout identity and writer state.
It rejects publication evidence, unexpected native steps, changed configuration and an exhausted infrastructure budget.
The digest binds the proposed save to the original evidence, dispatcher process and configuration.

Only after independent review and operator approval, replace `--dry-run` with `--apply DIGEST`.
The command takes the worker lock and saves the original launch, Task and request in a private `initial-timeout.json`.
It releases one claim and increments the infrastructure count once. It preserves the Task stage and any repair attempt.
A group repair also requires a matching infrastructure release receipt. Its prior target can be stale.
The receipt confirms the release only. It grants no permission to reuse a plan or dispatch a Task.

If the response is lost, inspect the saved request and current Task. Retry only the same digest with unchanged evidence.
Stop on any mismatch. Keep the exclusion until the operator verifies the checkout path and authorizes a separate retry.
This command never starts a worker, removes a checkout or edits the dispatcher configuration.
