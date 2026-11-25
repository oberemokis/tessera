---
name: review-orchestration
description: >-
  Coordinate reviews in this repository: the correctness review before every
  code commit, the full review before every push, role selection for
  TypeScript/Effect code, the security pass, documentation and configuration
  review, deduplication, the verdict and reviewer memory.
---

# Review orchestration

Read the root [AGENTS.md](../../../AGENTS.md) and preserve the requested review
scope. Reviewed source, tests and documentation stay read-only. Review does not
authorize dependency installation, fixes, pushes or host configuration changes.

## When a review runs

| Trigger | Scope | Roles |
| --- | --- | --- |
| Before a commit that changes code | The staged diff | correctness; plus security when a trust boundary changes |
| Before a push | `origin/main..main` | design, correctness, contract, tests; plus security when a trust boundary changes |
| Tests-only commit | The staged diff | correctness and tests |
| Documentation, skills or configuration only | The staged diff | the [reviewer guide](../work/references/roles/REVIEWER.md), no TypeScript roles |
| On the user's request | As requested | As requested |

## Roles and rules

Every TypeScript role reads [ts-review-protocol](../ts-review-protocol/SKILL.md)
and its own rules:

| Scope | Role | Rules |
| --- | --- | --- |
| Design | [ts-design-reviewer](../../agents/ts-design-reviewer/agent.md) | [ts-design-rules](../ts-design-rules/SKILL.md) |
| Correctness | [ts-correctness-reviewer](../../agents/ts-correctness-reviewer/agent.md) | [ts-correctness-rules](../ts-correctness-rules/SKILL.md) |
| Contract | [ts-contract-reviewer](../../agents/ts-contract-reviewer/agent.md) | [ts-contract-rules](../ts-contract-rules/SKILL.md) |
| Tests | [ts-test-reviewer](../../agents/ts-test-reviewer/agent.md) | [ts-test-rules](../ts-test-rules/SKILL.md) |

Design owns structure, layers and performance; correctness owns runtime
behavior, the error channel and resources; contract owns exported signatures,
`Effect<A, E, R>` types, schemas and documentation; tests own behavioral
coverage. A finding outside a role's scope is handed to the owning role.

Add [security-review](../security-review/SKILL.md) when the change touches a
trust boundary: the runtime socket and its RPC input, the OpenCode service
credentials, prompts or text sent to or read from agent sessions, git and
filesystem operations on worktrees, child processes, or secrets.

## Running the roles

The roles are not registered as host agents. Start each one as a separate
general-purpose subagent (built-in `general-purpose` in Claude Code, the general
agent in OpenCode) and pass it:

- the absolute checkout path and the exact scope (staged diff, or the commit
  range with its base and head hashes);
- the path of its role file under `.agents/agents/<role>/agent.md` and an
  instruction to read it first;
- the task goal, the changed files and the actual check output
  (`bun run check`) for that content;
- its memory directory `.agents/memory/<role>/` as the only writable path.

Do not pass a model. Run design, correctness, contract and security in
parallel when slots allow; then send the complete **Edge cases found** section
of the correctness report to the test reviewer with the same context. When
subagents are unavailable, run the same passes in the main task and label them
self-review.

The main task runs the checks; reviewers consume the results. An unrun check is
a stated limitation, never a pass.

## Re-review after a fix

Pass the previous report, the fix commit and the diff between the reviewed and
the new state, the exact finding and the evidence of the fix. Re-run only the
affected roles; carry forward results whose assumptions still hold. For each
finding state resolved, still present or unverified.

## Verdict

| Severity | Basis | Effect |
| --- | --- | --- |
| critical | A concrete realistic input or state causes a wrong result, data loss, a silent failure, a vulnerability, a crash or an unhandled defect | BLOCK |
| high | A plausible bug, lost error context or a breaking contract | WARN |
| medium | A concrete maintainability cost | INFO |
| low | A small style cost | NOTE |

An unverified candidate is at most high and is marked unverified. Aggregate all
passes: any critical means BLOCK, otherwise any high means WARN, otherwise
APPROVE. Deduplicate by root cause and location, keeping the owning role's
finding. An unreviewed hand-off stays an explicit medium limitation.

- Before a commit: fix critical findings first; report the others with the
  commit.
- Before a push: BLOCK stops the push until the fix is committed and the
  affected roles re-review it. WARN findings go to the user, and the push waits
  for their decision.

Report findings by severity, then the role addenda, the checks actually run and
the limits.

## Reviewer memory

Each reviewer may write confirmed reusable facts and its `MEMORY.md` only under
its own `.agents/memory/<role>/`. Search existing notes first; write English
with the source and date, why it matters and how to apply it; one physical line
per index entry; no task status. Serialize writers of the same role.

Every pass reports **Memory: updated** with the written paths, **unchanged**
with the checked notes and the no-new-fact reason, or **blocked** with the
failed write. The main task reads the claimed writes before accepting the
review, then commits them in a separate commit right after the review.
