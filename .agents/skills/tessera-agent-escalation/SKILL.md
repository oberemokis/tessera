---
name: tessera-agent-escalation
description: "Decide whether to retry, switch models or stop after a failed or uncertain stage. Handle owner extensions of exhausted correction limits. Excludes initial selection and product retry code."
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

## Correction budget

Start with three corrections per issue and root cause after the initial
candidate. Group duplicate findings by trigger and cause. Preserve the count
across stages, restarts, agents, reviewers and models. Reconcile unclear
history before proceeding. Reserve each cycle before editing. Record each
failure once in a sanitized issue comment with the cause, attempt/limit,
candidate and failing check. Reconcile a lost response before posting again.

After two failures, reproduce the problem and revisit the diagnosis before
the third attempt. At any exhausted limit, follow the
[blocked transition](../tessera-loop/SKILL.md#correction-limit). Report
the failed approaches, evidence and proposed change of strategy to the owner.

## Owner extension

Require an explicit decision from the owner in the authorized session for
this issue, cause and exhausted limit. Require a positive whole number of
extra cycles. A generic resume, issue comment, timer or agent reply cannot
grant an extension. On refusal, silence or ambiguity keep the task blocked.

Record the decision reference, scope, used count and old and new limits
in the issue history without private session data. Verify the record before
resuming. Apply each decision once: on replay recover the recorded ceiling.
Keep all prior failures. A new exhaustion requires a fresh decision.
An extension changes only the correction limit. Recheck ownership, inputs,
remaining resources and other blockers before resuming.

## Verify

After every correction, including an extension, rerun affected checks and
obtain fresh independent review of the exact corrected candidate before commit.
Apply [warning resolution](../tessera-review-coordination/SKILL.md#resolve-warnings)
before escalating unresolved risk. Never publish on BLOCK. For a task-local
blocker, follow [deferral](../tessera-loop/SKILL.md#defer-one-task).

## Example

Duplicate receipts persist at 3/3. The owner grants three more cycles
for this cause. Record 3/6 and reserve 4/6 before editing. A restart cannot
turn the same grant into 4/9. If 6/6 fails, block again.
