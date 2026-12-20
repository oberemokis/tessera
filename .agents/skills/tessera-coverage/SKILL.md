---
name: tessera-coverage
description: "Choose regression scenarios and test boundaries from requirements and risk. Excludes explaining coverage tool output or reviewing existing assertions alone."
---

# Select coverage

Read acceptance criteria, changed decisions, callers and known defects. For
each material outcome record the risk, precondition, action, observable result,
existing evidence or gap, and the least costly credible test.

- Use tables for pure decisions, including both sides of important boundaries.
- Use [integration tests](../tessera-integration-testing/SKILL.md) for contracts
  between modules, transactions, cleanup and concurrent effects.
- Use a real process or service when installation, transport, restart or live
  compatibility is the guarantee. Keep unavailable checks visible.

## Verify

Trace each mandatory outcome to a case or explicit gap. Include denial with
zero effects, partial failure, cancellation, duplicate delivery and recovery
where reachable. Explain omitted combinations by equivalence or an invariant.
Use uncovered lines to find questions. A percentage cannot prove a contract.
Avoid duplicate cases that observe the same decision through the same path.

## Example

For command replay, cover equal input, a changed payload under the same key,
two concurrent callers and a restart after dispatch. Only the persisted receipt
and actual dispatch count establish the once-only effect.
