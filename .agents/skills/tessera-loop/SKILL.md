---
name: tessera-loop
description: "Run or resume an authorized serial or parallel Tessera queue. Excludes planning, issue creation and isolated tasks."
---

# Delivery loop

Use one controller session per checkout. A timer only wakes that session. Never
dispatch parallel writers to one worktree. Without an explicit parallel
request, work on two tasks at once only as an
[approved pair](../../../docs/tasks/README.md#two-tasks-at-once). Before each iteration confirm authorization, branch,
origin, clean ownership and current remote refs. Stop on revoked authorization.
Read [queue rules](../../../docs/tasks/README.md#serial-execution).
Record [queue authorization](../tessera-git/SKILL.md#queue-authorization)
once and revalidate it before each commit and push. Keep the original
scope and cumulative time and cost limits across tasks and resumes.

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

## Parallel claims

Use [parallel delivery](../../../.opencode/handbook.md#parallel-delivery)
only on an explicit `loop [batch selector] --parallel 1..4|auto`. Reject a
direct issue, unknown flags or caller-supplied `--owned`. Keep the original
selector and limit across wakes. Never silently adopt a serial claim.

1. Record a private checkpoint with run and controller identity, grants,
   selector, capacity, budget, base and each lead's issue, worktree, lead and child IDs,
   stage, writer, reserved paths, costs, attempts, checks and operation IDs.
   Record intent before effects and observed outcomes after them. Reconcile
   on every wake; never infer ownership from a label or matching number.
2. Preview with the requested arguments after `bun run tasks next`. Start
   without `--owned`. Save the returned numeric `limit` before claiming.
   Replace `auto` with that number on every later preview, including
   wakes with no claims. Stop if the saved limit is missing. On recovery
   verify each recorded claim against the live issue, assignee, run
   record, worktree and outstanding operations. Append
   `--owned` and the comma-separated verified numbers only when nonempty.
   Stop the run on missing or foreign claims or an uncertain result.
3. Verify [base support](../../../.opencode/handbook.md#reserve-and-dispatch)
   before claiming. Reconcile every `resume` lane first. Check each `ready`
   lane for shared contracts, resources, output aliases, ownership and
   current approvals.
   Defer competing work. Claim **one** issue at a time, recording the run
   and lead on the issue. Verify the update, include that number in the
   checkpoint and preview again. Require the same lead and issue as
   `resume` before dispatch. Recompute free slots after every transition.
4. Follow [reserve and dispatch](../../../.opencode/handbook.md#reserve-and-dispatch).
   Prepare and verify up to three pairs, each in a distinct detached
   worktree. Dispatch by native subagent ID at both levels. Reconcile
   each result, then verify and release that pair before reusing capacity.
   A fourth waits for a successful release and a fresh check. Stop on
   failure or uncertainty. Apply all stage, correction and
   evidence rules per issue. The controller alone
   serializes integration and shared writes. After verified closure remove
   just that number and refill from fresh selection. For a safe deferral
   apply the clean checkout and release checks to that lane; every other
   claim must still reconcile. A global blocker stops new dispatches.
5. On a scheduled wake reconcile all lanes, advance only the authorized
   round and checkpoint before returning. Report each lead, issue, checks,
   revision, pending effects and blockers. Never race another wake.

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
independence and [resolve warnings](../tessera-review-coordination/SKILL.md#resolve-warnings)
within scope without a prompt. On failed or uncertain delegated work,
[reconcile before escalation](../tessera-agent-escalation/SKILL.md).

## Correction limit

Apply the [correction budget](../tessera-agent-escalation/SKILL.md#correction-budget)
to each root cause, including on resume. The initial limit is three corrections.
On exhaustion, [defer the task](#defer-one-task) pending an owner decision.
Never schedule another attempt for that cause automatically.

Only a verified [owner extension](../tessera-agent-escalation/SKILL.md#owner-extension)
can raise an exhausted limit. Preserve all prior attempts. Once all blockers
are resolved, restore `status:planned` and repeat normal selection and claim
checks with the original selector. Require fresh checks and independent review
of each corrected candidate, including after an extension.

## Defer one task

A missing task input, exhausted correction limit or unresolved owner
decision can block just the current issue. Keep WARN, BLOCK and pending
reviews unpublished. Never substitute self-review for independent review.

1. Reconcile all operations and stop the writer. Verify current authority,
   access and ownership of the active claim before changing GitHub.
   Record the blocker, evidence, attempt history and next decision on the
   issue. Replace `status:active` with `status:blocked` and verify the live
   result. Never release a foreign claim or retry an uncertain update blindly.
2. Before moving on, require a clean checkout, no unpublished commits,
   a verified matching remote base, no active claim or pending effects,
   current access and remaining queue budget. Preserve unfinished work.
   Never reset, stash or publish it to clear a blocker.
3. For a batch, rerun normal selection with the same selector and fresh
   dependencies. Proceed only on a different independent `ready` issue.
   In scheduled mode wait for the next authorized wake. Report deferred
   issues separately from completed work. A direct issue request ends here.

Stop the queue on a global blocker, conflicting ownership, unknown outcome,
lost access, unsafe isolation, exhausted run budget or failed verification.
A selector returning `blocked` is a stop, never permission to skip an
active issue, widen the filter or poll. Reconcile any `resume` first.

## Next iteration

After each task report ID, checks, revision and blocker briefly. Re-read the live
queue. In scheduled serial mode return after one task; the next wake continues. In an unscheduled
batch continue while eligible. Route newly discovered work through
[creation](../tessera-task-creation/SKILL.md) as proposals only.

Example: a closed prerequisite without evidence holds its dependents; an independent
ready task in scope may proceed. Unapproved proposals stay outside the batch.
