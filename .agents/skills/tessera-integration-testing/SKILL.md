---
name: tessera-integration-testing
description: "Exercise real module boundaries, transactions, DBOS recovery or service adapters in isolated tests. Excludes pure decision tables and mock-only demonstrations."
---

# Test an integration

Name the boundary and the observable invariant. Enter through the narrowest
public operation that crosses it. Compose real project modules. Replace an
external process only when its behavior is outside the claim.

1. Check [local prerequisites](../../../docs/development.md). Use disposable
   resources and unique identifiers per run. Refuse shared or unknown databases.
   Register cleanup as resources are acquired, including on setup failure.
2. Exercise success and a meaningful failure. For contention synchronize on
   observable events. For [PostgreSQL](../tessera-postgresql/SKILL.md) use
   independent connections to observe committed state and rollback.
3. For [durable execution](../tessera-durable-execution/SKILL.md) record the
   operation ID, interrupt at a specific boundary, restart and reconcile.
   Inspect persisted receipts and actual effects before any retry.

## Verify

Run the focused suite. For the [opt-in PostgreSQL suite](../../../state/README.md)
verify the disposable target before using `TESSERA_TEST_POSTGRES=1 bun run check`.
Confirm the intended cases actually ran. Stop owned processes, release
connections and remove only owned fixtures. Preserve primary and cleanup
failures. Report skips, substitutes and untested live behavior separately.

## Example

A fake transport can demonstrate that a client sends one request. It cannot
establish that a real worker recovered the same operation after process death.
