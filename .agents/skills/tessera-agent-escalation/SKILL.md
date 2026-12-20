---
name: tessera-agent-escalation
description: "Decide whether to retry, switch models or stop after a failed or uncertain delegated stage. Excludes initial selection and product retry code."
---

# Escalate a failed stage

Identify the task, stage, attempt, operation, candidate and last verified
outcome. Check actual ownership, local changes and remote state on resume.

1. **Unknown outcome:** reconcile the existing operation and any effects first.
   Reattach if active. Recover completed work. If unresolved, stop and retain
   the identifiers. A timeout or cancellation request does not prove termination.
2. **Missing input, access, quota or owner decision:** report the prerequisite
   and follow the [loop stop rules](../tessera-loop/SKILL.md). A model switch
   cannot authorize a provider, relax a limit or bypass a review decision.
3. **Confirmed defect:** preserve a reproducer and name the missing capability.
   Return a bounded correction to the same writer if the cause is understood.
   Consider a [new route](../tessera-agent-routing/SKILL.md) only when it
   addresses the gap and the prior writer has relinquished the checkout.

## Verify

For the same unresolved problem count all correction cycles across sessions,
agents and models. In the loop allow at most three after the initial candidate.
Reserve the next cycle before editing. Record each failed correction once in
a sanitized issue comment. Reconcile a lost comment response before posting.
At exhaustion follow the loop's blocked transition. No fourth attempt.

Rerun affected checks and obtain independent review of the corrected candidate.
Keep an unresolved WARN for the owner and prohibit publication on BLOCK.

## Example

Two corrected candidates still duplicate a receipt. A qualified replacement
can attempt the third correction with the failing trace and the same limits.
