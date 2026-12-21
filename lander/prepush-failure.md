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
