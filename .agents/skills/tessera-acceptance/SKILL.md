---
name: tessera-acceptance
description: "Verify acceptance criteria, publish evidence or reconcile GitHub checkboxes against published Tessera reports. Excludes generic code review."
---

# Accept one candidate

Compare every criterion against actual output at the exact implementation commit.
Require accepted dependencies and completed children. Distinguish fail, inconclusive
and not_run. A valid negative study can pass a comparison criterion; a mock cannot
establish live support. Never weaken a failed criterion.

1. Append a version in docs/reports.json under the task ID (01, 02, ...).
   Use title, revision, context and criteria keyed by acceptance ID with result
   and observations. Use the same pointer (docs/reports.json#/A-04/01, for
   example) for completion_report and each artifact. Record environment, commands, observed
   outcomes, review and limitations per ID. Exclude credentials and raw private logs.
2. Set completion_report and verified_revision on the task. Record one evidence entry
   per criterion with acceptance_id, revision, result, check and artifact. Keep earlier
   reports when revising a candidate. Verify the [digest](../../../docs/tasks/README.md#validation).
3. Recheck the backlog, report, reviewed implementation tree and working dependencies.
   Verify [commit authority](../tessera-git/SKILL.md#queue-authorization).
   Commit evidence separately so it can name the immutable implementation hash.
   If a product file changed, verify the new candidate instead.
4. Revalidate explicit push authority for this issue or queue. Require every
   criterion to pass. Review the outgoing range, push main and verify the
   remote hash and report availability. Recheck the live issue scope and
   apply the [acceptance checklist](../../../docs/tasks/README.md#acceptance-checklist).
   Match each ID and text to the backlog. Tick only published passes at the verified
   revision. Read back every checkbox and the responsible developer in Assignees.
   Stop on mismatch. Then comment with the report link and results, remove the
   active label and close. Verify state and next eligibility.

For a checklist backfill, use existing published evidence only. Preserve issue
state and unrelated edits. Reconcile lost responses before retrying. Never
infer acceptance from a tick or a closed issue.

Example: passing AC-01 on one revision and AC-02 on another is insufficient.
