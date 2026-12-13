---
name: tessera-durable-execution
description: "Implement or assess DBOS workflows, Effect Workflow experiments, durable retries, cancellation and reconciliation."
---

# Durable execution

Read docs/execution.md and docs/specs/progress.json. Distinguish task, run, attempt, operation and external session identity. DBOS is selected; alternative engines need comparative evidence.

Keep [DBOS workflows](https://docs.dbos.dev/typescript/tutorials/workflow-tutorial) deterministic. Put I/O in steps. Persist intent before dispatch and reconcile an unknown outcome before retrying. Require external idempotency or block. Recheck permissions on resume.

## Verify

Inject crashes before dispatch and after external success but before saving. Restore the same run and compare receipts, actual effects and final state. Report untested windows.

## Example

A lost acknowledgement does not authorize another agent prompt. Recover the prior operation by stable ID or expose the blocker.
