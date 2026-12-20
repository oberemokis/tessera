---
name: tessera-tdd
description: "Drive a behavior change or reproducible fix with a failing regression test, minimal change and cleanup. Excludes behavior-preserving edits."
---

# Test first

Start with one observable outcome from the contract. For a defect, first
[isolate the cause](../tessera-debugging/SKILL.md). Use the smallest real
[test path](../tessera-testing/SKILL.md) that can observe the failure.

1. Red: write one example with an independent expectation. Run it against the
   unchanged behavior. Record the command and expected versus actual result.
   A broken import, unavailable service or unrelated failure does not establish
   the regression. Repair the fixture or report the blocker.
2. Green: make the smallest production change that satisfies the contract.
   Rerun the same case and a nearby failure or success path. Keep the original
   assertion unless the contract itself was wrong and the discrepancy resolved.
3. Refactor: separate cleanup from the behavior change. Rerun the focused
   cases after cleanup and the required project checks before delivery.

## Verify

If the first test passes, check that it exercises the intended path. Look for
an existing guarantee or a missing precondition. Do not break working code to
manufacture a failure. Report any behavior you could not reproduce.

## Example

Set the test clock exactly to the grant expiry. Observe an unauthorized write
before the fix. Afterward verify denial, zero writes and success just before expiry.
