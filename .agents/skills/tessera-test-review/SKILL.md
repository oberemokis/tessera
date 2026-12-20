---
name: tessera-test-review
description: "Review changed tests for false confidence, brittle coupling, isolation and sensitivity to regressions. Excludes authoring a new suite or planning coverage."
---

# Review test sensitivity

Follow the [review contract](../tessera-review/SKILL.md). For each material
assertion identify the promised outcome and a plausible wrong implementation.
Trace whether the test would fail for that defect.

- Compare expected values with an independent example, invariant or receipt.
  Look for production logic reused as the oracle, unchecked snapshots, swallowed
  failures, missing awaits and assertions that run only in optional branches.
- Check mock boundaries. A call count alone may miss rollback, duplicate
  effects or lost error identity. Verify externally observable state where needed.
- Check time, shared fixtures, database keys, ordering, races and cleanup.
  A test must still observe its target when run alone or after another test.

## Verify

Report the surviving defect, test location and smallest stronger assertion or
fixture. Distinguish an observed failure from a reasoned counterexample. Keep
review read-only. Ask the writer to demonstrate a failing probe when necessary.
Use [coverage](../tessera-coverage/SKILL.md) for missing scenarios.

## Example

A retry test checks only the last response. Two writes can return the same
receipt. Check the persisted operation count as well as both receipts.
