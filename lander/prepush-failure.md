# Stop a repeated prepush failure

Set these options on a single Lander repository. Use a persistent cache outside the checkout and run folders.

~~~json
{
  "redCandidateCache": "/var/lib/runner/rejections.json",
  "prepushFailure": {
    "version": "1",
    "exitCode": 2,
    "pattern": "source check failed\\s+validation finished rc=1$"
  }
}
~~~

Use at least two gate commands. Run the tests before the last command.
Configure a JUnit `testReport`.
Keep the review folder option off for this policy.
Select the normal refusal exit code from 2 through 123.
For a refusal in the last command, configure either `retryFailedFileFirst` or `gateResourceIndex`.
Match a specific diagnostic and the final failure marker with a JavaScript regular expression.
The matcher strips terminal colors and trailing whitespace.

The last command must finish on the checked commit and tree.
All earlier commands must pass. The original test report must have a pass and no failures.
Lander verifies the logs and report against their digests.
An interruption or incomplete evidence cannot create a prepush cache entry.

For a first command check, add an `early` object to the policy.
Plain gates support only this first command check. They require `early` and can omit `pattern`.
The policy does not change command timeouts, retries or the handling of exit 125.
Set its `marker` to `SOURCE_LIMIT` and its `phase` to `size-check` for this example.
The first command must exit with the configured code before it requests resources or writes a report.
The log must contain one marker. Its last two lines must match this format.

~~~text
[lander] SOURCE_LIMIT head=<commit> tree=<tree> base=<target commit> files=2
[lander] size-check finished in 1s (rc=1)
~~~

Use the full hashes and a positive file count. A missing resource alone cannot prove a refusal.
The dispatcher tries another anchor first. If necessary, it can omit one whole branch when the remaining batch is ready.
All checks still apply to that new batch.

`PREPUSH_FAILED` leaves the batch pending. The refusal supplies no Task failure and never permits a push.
The dispatcher checks the remote target, sorted delivery heads and repository settings before a new claim.
A change to any input permits a fresh check. Increment `version` after external tool or policy changes.
The cache does not import historical runs.

## Avoid repeated size failures before a claim

Use the phase `early-max-lines` for an ESLint check that skips comment lines.
Keep the original receipt and first log. Lander verifies their hashes and the exact cache entry.
It reads the file name, measured size and limit from each complete ESLint diagnostic.
Only the original gate records a refusal. Queue reads do not write new refusals.

Lander checks that the target file fits the limit. It uses a conservative line estimate for JavaScript and TypeScript.
It compares each delivery head with its merge base. A rename changes both paths.
A missing object or uncertain baseline prevents a wider match.
A match requires the same contributors for a file. Another head that changes that file permits a new check.

Lander keeps the anchor and urgent branches. It defers a whole branch that covers the most failing sets.
It breaks ties by ascending sorted head hashes. This order selects work and assigns no fault.
A smaller batch must satisfy the configured start rules. It still needs its own gate.

A new target clears a group match. A single contributor can remain deferred across unrelated target changes.
This requires the same head, target file entry, merge base and policy.
The diagnostic lists the Task, head, file, count, limit and both targets for operator review.
A queue hint leaves the Task pending. A group failure cannot establish a single contributor after other branches land.

After a pair lands, the target file changes. The remaining head must receive a fresh refusal before deferral.
When the dispatcher reports a single contributor, it saves a private JSON file beside the cache.
The directory name is `<redCandidateCache>.size-refusals`. The file name is the SHA-256 digest of the JSON array
`[base, path, head]` followed by `.json`. A rename publishes the complete record in one step.
The report is historical. It cannot authorize a return or block a new batch.

The dispatcher tries the next anchor if it cannot reduce a batch with the current anchor.
If every contributor is urgent, it must find a different valid batch or wait.

## Return a single contributor after release

For `max-lines-1` with `early-max-lines`, the Lander can return one delivery for repair.
This requires retained deliveries and a shared `repair_budget` with a pinned dispatcher that provides `repair:group`.
Only the original workflow can start this automatic return. Queue reads and historical reports cannot start it.

The workflow first confirms shutdown and observes that it holds no claims.
Lander checks the claim, release and Task revision against the original batch.
Every diagnostic must identify the same single contributor on the checked target.
The dispatcher previews the return and checks the evidence again before it applies the digest.
It verifies the remote target and delivery head. The batch guards the parent and Task revisions.
The returned delivery still requires a new Tester run. The original Lander result stays blocked.

Check `artifacts/size-return.json` for the confirmed return.
If only `artifacts/size-return-request.json` exists, inspect its request ID and the Task before any manual action.
The workflow never automatically retries an uncertain write. Keep the original receipts and logs.

The file checks, preview and apply share 30 seconds. A shorter inherited timeout still applies.
Each CLI receives the remaining time. Its connector reserves five seconds for cleanup.
A timeout stops the process group. The workflow allows up to one more second before a forced stop.
If the preview leaves five seconds or less, apply does not start.
If the workflow saved a request but could not start apply, it reports `SIZE_RETURN_NOT_STARTED`.
A saved request blocks a second attempt.
If apply starts without a confirmed receipt, check the Task and request ID before any action.
The workflow logs `SIZE_RETURN_UNCONFIRMED` and saves the warning for the configured `repeatNotify` channel.
The workflow saves a local warning before it waits for the notification lock.
The sender or the next run adds this warning to the pending list when the lock becomes available.
A separate process delivers pending alerts. Delivery failure leaves the alert for the next run on that target.
Only the notification can repeat. The workflow keeps the original write request.
