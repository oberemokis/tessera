---
name: tessera-testing
description: "Design or change Vitest and @effect/vitest coverage for behavior, races, failures or recovery."
---

# Testing

Derive expected outcomes from the contract. Choose the smallest real path that would fail on a regression. Use plain tests for pure logic and it.effect for Effect programs. Substitute external boundaries only where needed.

Control Effect time with TestClock and concurrency with gates. Use isolated temporary files or databases. Assert state, error identity, persisted receipts and side effects, not only mock calls. Restore globals and close resources on failure.

## Choose a test procedure

- Map risks and missing cases with [coverage](../tessera-coverage/SKILL.md).
- For new behavior or a reproducible defect, use [test first](../tessera-tdd/SKILL.md).
- Keep pure decisions in table tests. Exercise real service and persistence
  boundaries with [integration testing](../tessera-integration-testing/SKILL.md).
- When assessing changed tests, use [test review](../tessera-test-review/SKILL.md).

## Verify

Run the focused suite and required project checks. Report untested integrations. Use [Effect test examples](../tessera-effect/references/testing.md) for virtual time.

## Example

Race two commands with the same key: assert one external operation and equal receipts, then reject the same key with a different payload.
