---
name: tessera-correctness-review
description: "Inspect a candidate for behavioral defects in error paths, resource lifetimes, races, retries and invariants. Excludes naming feedback and test-only review."
---

# Review correctness

Use the [review contract](../tessera-review/SKILL.md). Start with an invariant
and trace input, decision, effects and caller-visible result on the actual
candidate. Inspect callers and owners beyond changed lines when needed.

- Trace rejected, thrown and typed failures through cleanup. Check that callers
  can observe the required failures, including failed release after a failed use.
- Identify who owns each resource, promise, fiber, timer and transaction. Check
  early returns, cancellation, partial acquisition and shutdown.
- Enumerate competing transitions and identify the point each becomes durable.
  Check stale results, duplicate commands and crashes between dispatch and
  acknowledgement. For trust boundaries apply [security](../tessera-security/SKILL.md).

## Verify

Give a reachable trigger, ordered events, location, expected and actual
outcome, impact and focused regression check. For a race, specify the gate
that forces the interleaving and the final state to assert. Separate
demonstrated defects from unresolved assumptions. Keep the review read-only.
For Effect changes trace execution and scope using [Effect](../tessera-effect/SKILL.md).

## Example

Cancellation commits before a child finishes. Trace the late result to the
next dispatch. A retained receipt is valid; starting another stage violates
the terminal state. Propose a gate that forces that exact ordering.
