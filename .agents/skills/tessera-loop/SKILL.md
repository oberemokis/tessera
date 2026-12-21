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

Use the [selector table](../../../docs/tasks/README.md#queue-selectors).
Run `bun run tasks next` for `loop`. Pass the one validated selector unchanged
for `loop milestone:A`, `loop priority:high` or `loop --all`. Keep it for every
claim check, wake and recovery. Reject unknown or combined selectors. A direct
`loop #90` belongs to [one task](../tessera-task/SKILL.md) and ends there.
For `--all` verify the owner's current approval for each `proposal:approved`
issue before acting. Never infer approval from priority or assignment.
Recheck labels and prerequisites before claiming. On selection errors stop.
- ready: recheck the selected issue and use [task](../tessera-task/SKILL.md).
- resume: reconcile the active claim first. Never repeat an uncertain commit,
  publication, close or external operation. Do not take over another writer.
- blocked: report any conflicting `activeIssue`, missing evidence, decisions
  or inputs and pause the scheduler.
- done: verify acceptance for the selected scope, report totals and stop.

## Stage ownership

The controller owns queue state, GitHub changes, commits and publication.
Use only skills from this checkout's `.agents/skills/` for every role. Check
[project rules](../../../AGENTS.md) before dispatch. Stop a stage if its
required skill cannot be loaded from the project. Never substitute global skills.

On `ready` or reconciled `resume`, choose only the stages needed for the
contract. Keep routine checks local. For authorized subagents select a
[route](../tessera-agent-routing/SKILL.md) and [delegate](../tessera-delegation/SKILL.md)
bounded stages. Only one writer may edit the checkout at any time, including
the controller. Freeze the candidate before parallel read-only reviews.
Use [agent evaluation](../tessera-agent-evaluation/SKILL.md) only in a separately
authorized comparison outside the live queue.

## Candidate checks

When implementing or reviewing code or tests on a `ready` or reconciled `resume` task:

1. First load [tessera-code-quality](../tessera-code-quality/SKILL.md#write-or-assess-code)
   and the relevant references. Apply each `Approved` rule to the task's changes.
   A `Draft` neither blocks delivery nor requires a decision.
2. Check the exact diff, including tests, against those rules. In the
   [independent review](../tessera-review/SKILL.md) request, ask the read-only
   reviewer to load the same skill and references and cite the rule, location
   and impact of each violation.
3. Fix in-scope violations within the correction budget below. Rerun affected
   checks and request independent review of the corrected diff before committing.

Use [review coordination](../tessera-review-coordination/SKILL.md) to check
independence and resolve findings. On failed or uncertain delegated work,
[reconcile before escalation](../tessera-agent-escalation/SKILL.md).

## Correction limit

Apply the [correction budget](../tessera-agent-escalation/SKILL.md#correction-budget)
to each root cause, including on resume. The initial limit is three corrections.
On exhaustion or a missing external prerequisite, record the blocker, mark
`status:blocked` and remove `status:active`. Pause for the owner's decision
on exhaustion. Never schedule another attempt automatically.

Only a verified [owner extension](../tessera-agent-escalation/SKILL.md#owner-extension)
can raise an exhausted limit. Preserve all prior attempts. Once all blockers
are resolved, restore `status:planned` and repeat normal selection and claim
checks with the original selector. Require fresh checks and independent review
of each corrected candidate, including after an extension.

Continue independent work only with a clean checkout. Stop for an owner
decision, unresolved review WARN, unsafe state or missing access. BLOCK
forbids publication. Never substitute self-review for independent review.

## Next iteration

After each task report ID, checks, revision and blocker briefly. Re-read the live
queue. In scheduled mode return after one task; the next wake continues. In direct
mode continue while eligible. Route newly discovered work through
[creation](../tessera-task-creation/SKILL.md) as proposals only.

Example: a closed prerequisite without evidence holds its dependents; an independent
ready task in scope may proceed. Unapproved proposals stay outside the batch.
