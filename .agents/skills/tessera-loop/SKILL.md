---
name: tessera-loop
description: "Run or resume an explicitly authorized serial Tessera delivery queue. Excludes planning, issue creation and isolated tasks."
---

# Serial delivery loop

Use one controller session per checkout. A timer only wakes that session. Never
dispatch parallel writers. Before each iteration confirm authorization, branch,
origin, clean ownership and current remote refs. Stop on revoked authorization.
Read [queue rules](../../../docs/tasks/README.md#serial-execution).

Before selection, fetch origin, compare local commits with origin/main and
inspect the active issue. If a reviewed evidence commit is local only,
verify the implementation hash and report, review the entire outgoing range
and finish the authorized push before closing. If already published, reconcile
the [checklist and developer assignment](../../../docs/tasks/README.md#acceptance-checklist)
before closure without generating another report. Check Assignees on every claim
and resume. Assignment alone does not mean another writer is active. Stop on divergence or unknown edits.

Run `bun run tasks next`:
- ready: recheck the selected issue and use [task](../tessera-task/SKILL.md).
- resume: reconcile the active claim first. Never repeat an uncertain commit,
  publication, close or external operation. Do not take over another writer.
- blocked: report missing evidence, decisions or inputs and pause the scheduler.
- done: verify final acceptance, report totals and stop the scheduler.

Record each failed correction attempt with a short sanitized GitHub comment.
Count the same unresolved problem across restarts. Allow at most three correction
cycles. When exhausted or missing an external prerequisite, mark status:blocked,
remove status:active and continue independent work only with a clean checkout.
Stop for an owner decision, unresolved review WARN, unsafe state or missing access.
BLOCK forbids publication. Never silently substitute self-review for independent review.

After each task report ID, checks, revision and blocker briefly. Re-read the live
queue. In scheduled mode return after one task; the next wake continues. In direct
mode continue while eligible. Route newly discovered work through
[creation](../tessera-task-creation/SKILL.md) as proposals only.

Example: a closed prerequisite without evidence holds its dependents; an independent
ready task may proceed. An open proposal cannot keep the loop running.
