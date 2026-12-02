---
name: work
description: >-
  Work on a task in the OpenCode Orchestrator repository, from scope and
  context through implementation or validation, correctness review and a commit
  on main, to the full review that gates a push. Use for starting, continuing or
  completing repository work.
---

# Work on a task

Read the root [AGENTS.md](../../../AGENTS.md) first. This skill defines the task
workflow. Code-form paths are relative to the repository root. Merely reading
this skill does not start work on a whole plan; a push still needs the user's
explicit instruction.

## 1. Establish scope and current context

- Identify the requested output: analysis, a plan, a change, a review or a
  validation. A planning-only request ends with the plan; an implementation
  request requires the actual change and its checks.
- Inspect `git status`, staged and unstaged changes and the last commits on
  `main`. Preserve unrelated work; a dirty tree alone does not require cleanup,
  stashing or another approval.
- Read the owning sources for the area: `AGENTS.md`, `docs/`, the relevant
  module and its tests, and the relevant memory index (`.agents/memory/project/MEMORY.md`
  and, for review, the role's own index). A memory note is a past observation;
  check it against the source before relying on it.
- Ask the user only when a choice changes scope, contradicts an accepted
  boundary or cannot be undone. Otherwise decide routine details yourself.

## 2. Make the task executable

State in the chat only what the result needs:

| Field | Meaning |
| --- | --- |
| Goal | Observable behavior after the change |
| Facts | Confirmed requirements or observations with sources |
| Assumptions | Testable claims, how to check them, what breaks if false |
| Unknowns | Missing answers and the work they block |
| Non-goals | Explicitly excluded changes |
| Acceptance | Verifiable results that complete the task |

Empty rows are fine when accurate. A requirement is not an implemented
guarantee. Investigate concrete unknowns in the code and in the documentation
of the installed dependency version; separate documented behavior, observed
experiments, inference and assumptions. Do not run a generic research phase
for every edit.

## 3. Execute

1. Load only the needed [working mode](references/roles/README.md). Modes change
   focus, not permissions or models. Self-review is not independent review.
2. Deliver the smallest complete result within scope. A possible future need
   alone does not justify another service, layer or abstraction.
3. Respect the module boundaries and technology constraints in
   [architecture](../../../docs/architecture.md). Check actual lint coverage;
   do not assume legacy package rules enforce the flat module boundaries.
   Keep open infrastructure choices open until the user decides.
4. Run the [validation](references/validation.md) for the change and fix
   in-scope failures. A check that did not run is a stated limitation.
5. Record a confirmed reusable fact about the repository or its environment in
   `.agents/memory/project/` when you discover one (see `AGENTS.md`, Memory).

## 4. Review before the commit

Every commit that changes code first passes the correctness review, routed by
[review-orchestration](../review-orchestration/SKILL.md). A documentation- or
configuration-only commit uses the reviewer guide instead of the TypeScript
roles. Fix `critical` findings before committing; report the rest with the
commit. Commit the reviewers' memory notes separately, right after the review.

## 5. Commit

Apply [commit](../commit/SKILL.md): stage only the task's changes, check the
staged content and commit on `main`. One change per commit; split the work if
the subject needs "and".

## 6. Push only when asked

When the user asks to push:

1. List the unpushed commits (`git log origin/main..main`) and run the full
   review of that range through review-orchestration.
2. `BLOCK` stops the push. Fix, commit the fix, re-review the affected roles,
   then push.
3. `WARN` findings are listed for the user, and the push waits for their
   decision. `APPROVE` proceeds.
4. Push `main`, then read back `git status -sb` and report the pushed range.
   Force push and history rewrites need their own explicit instruction.

## 7. Report and hand off

Report in the chat: what changed, the checks actually run and their output,
the review verdicts, what remains unverified, the commit hashes and whether
they are pushed. Keep the brief and the report in the chat.

When the work moves to another session, write `.handoff/HANDOFF.md` from the
[handoff template](assets/HANDOFF.md) (the directory is ignored by Git). A
handoff records past observations, not current truth; on resumption recheck
the goal, the branch state and the inputs before continuing.

Read the [lean-ctx guidance](references/lean-ctx.md) when those tools are
available.
