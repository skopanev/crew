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
Configure a JUnit `testReport` and either `retryFailedFileFirst` or `gateResourceIndex`.
Keep the review folder option off for this policy.
Select the normal refusal exit code from 2 through 123.
Match a specific diagnostic and the final failure marker with a JavaScript regular expression.
The matcher strips terminal colors and trailing whitespace.

The last command must finish on the checked commit and tree.
All earlier commands must pass. The original test report must have a pass and no failures.
Lander verifies the logs and report against their digests.
An interruption, an early refusal or incomplete evidence cannot create a prepush cache entry.

`PREPUSH_FAILED` leaves the batch pending. The refusal supplies no Task failure and never permits a push.
The dispatcher checks the remote target, sorted delivery heads and repository settings before a new claim.
A change to any input permits a fresh check. Increment `version` after external tool or policy changes.
The cache does not import historical runs.
