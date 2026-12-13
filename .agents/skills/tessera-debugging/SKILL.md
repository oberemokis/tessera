---
name: tessera-debugging
description: "Diagnose a defect, failing check, hang or intermittent behavior before changing implementation."
---

# Debugging

Capture expected and actual behavior, revision, versions and a minimal safe reproduction. Isolate external state. Preserve the earliest failure and any cleanup failures.

Trace the first incorrect value across the boundary. Rank hypotheses and change one variable per probe. For hangs inspect blocked work, interruption, timers and resource ownership.

## Verify

Demonstrate the cause, fix the narrowest responsible layer, then rerun the reproduction and a nearby negative case. Do not hide failures with broader catches or retries.

## Example

If a shutdown error hides the failed operation, force each error alone and both together. Verify the original cause remains inspectable.
