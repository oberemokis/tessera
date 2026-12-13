---
name: tessera-refactoring
description: "Restructure existing Tessera code for readability or maintainability while preserving its observable contract."
---

# Refactoring

List callers, outputs, errors, resource ownership and ordering. Establish a behavioral baseline for risky paths. Isolate intentional behavior changes from structural edits.

Make one transformation at a time: rename concepts, flatten control flow, extract pure decisions, then simplify composition. Preserve laziness, cancellation, transaction and scope boundaries.

## Verify

Compare the before and after results, especially failure identity, effect counts and cleanup order. Remove unused paths. Reject extra indirection with no concrete benefit.

## Example

Moving an Effect acquisition outside a retry changes its lifetime. Verify acquisition and release on a failed attempt before accepting that extraction.
