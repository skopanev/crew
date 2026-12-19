# Open work for AC completion

## Verify the commit of each passing result

This check is not implemented. `passingTests` in `acceptance.mjs` requires at least one current Test.
It checks the green status, the passing result and the format of the commit.
An earlier commit can satisfy all three checks.

## Proposed interface

Give `completeACs` a read-only function named `resolveTestEvidence` in its options.
Call the function during the initial inspection and during confirmation.
Pass the AC address, the read revision and the current Tests with their addresses and revisions.
Include the checked delivery identity when it exists. Maintenance can run without a delivery.

The caller supplies one record for each Test.

| Field | Required evidence |
| --- | --- |
| `address`, `revision` | Exact Test under inspection |
| `repository`, `commit` | Repository and full commit that the current Test must cover |
| `receipt` | Verified build record that binds this Test revision to that repository and commit |

The caller must derive the expected commit from the checked source and build records independently of the reported result.
A delivery can involve multiple repositories. Do not copy one target SHA to all Tests.

## Completion criteria

1. Check that the proof covers all current Tests exactly once. Require a fully bound run with `unbound: []`.
2. Compare each passing result with its verified repository, commit and Test revision.
3. Defer closure if evidence is missing, ambiguous or stale. Preserve the existing results and report the affected Tests.
4. Repeat the check after a write and during recovery. Use the existing revision guards and preserve concurrent owner edits.
5. Exercise the landing and maintenance paths with current, changed and missing evidence. Require the same check for other closure paths.

Keep human acceptance with the owner. This proposal introduces no new status or configuration key.
