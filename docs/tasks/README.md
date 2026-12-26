# Implementation tasks

[Plan](../PLAN.md) · [Task contracts](backlog.json) · [Issue map](github-issues.json) · [GitHub queue](https://github.com/oberemokis/tessera/issues)

## Ownership

The versioned backlog defines scope, outputs, source requirements and mandatory
acceptance criteria. Stable task IDs survive renames and splits. Keep each
`acceptance_ids` entry paired with the same position in `acceptance`. Append new
criteria without renumbering old ones. Record material scope changes explicitly.
`verification_refs` points to the source scenarios after the first two
task-specific criteria. Paths are repository-relative; fragments are JSON Pointers.

GitHub owns issue lifecycle, assignments and refined working dependencies.
The map preserves the initial graph and the source revision of the design inputs.
Its digest identifies the backlog file at publication. It is not a completion log.
The issue marker `tessera-plan:<id>` identifies an existing task during reconciliation.
Do not recreate an issue on rename or after an ambiguous publication response.

Read the live issue and its blockers before starting. A prerequisite must pass
before accepting its consumer. If a task is split, keep the parent criteria and
require child completion; a child need not wait for the parent to close.
Check both blocker and parent completion edges for cycles.

## Verification

Use [reports.json](../reports.json) as a registry keyed by task ID and version.
For example, `jq '.["A-04"]["01"]' docs/reports.json` reads one report from the
repository root. Declare `docs/reports.json#/A-04` in outputs. Use the full
JSON Pointer `docs/reports.json#/A-04/01` for both completion_report and each
evidence artifact. Append version `02` for a new candidate; never overwrite
a published version. Historical issue descriptions may name the former
Markdown paths. Use the backlog for current output addresses.

Record the revision, environment, commands, observed outcomes and sanitized
artifact references by criterion in the task's report. Populate `completion_report`,
`verified_revision` and `evidence` when verified. A failed, inconclusive or
unrun mandatory check blocks acceptance. Retain the original evidence when a
changed candidate requires another check. GitHub closure alone proves nothing.

A comparative experiment may produce a negative result. Adoption requires a
decision. Issues with `proposal` scope do not block I-04. The other tasks describe
target outcomes, not claims that all mechanisms in the design are final.

Product run statuses, private workspace settings, logs and raw session data
stay outside the backlog and Git. These issues track development of Tessera,
not the jobs that Tessera will execute.

## Issue format

Use `[A-01] Outcome` as title and `<!-- tessera-plan:A-01 -->` as the first
body line. Include ID, area and role. Use these sections in order: Problem,
Goal and rationale, Dependencies, Facts and requirements, Assumptions,
Open questions, Acceptance criteria, Expected artifacts, Constraints,
Non-goals, External inputs, Review focus, Sources and Completion evidence.
Link prerequisite issue numbers and source paths at a pinned revision.
Create each criterion unchecked, for example `- [ ] **A-01:AC-01** — Outcome`.
Set **Assignees** to include the responsible developer on every task, including
children and proposals. For work delivered under the developer's own GitHub
account, use `@me`. Preserve existing assignees. Resolve unclear ownership
before assigning someone or claiming work. An assignment is not an active claim.

Use the area's milestone, `type:task`, `status:planned` and either
`scope:planned` or `scope:proposal`. Preserve the marker on edits.

Follow [task creation](../../.agents/skills/tessera-task-creation/SKILL.md).
New discoveries default to proposals; promotion needs owner approval.
Keep original prerequisites in `source_depends_on` and the initial working
graph in `depends_on`. Record parent IDs separately.

### Acceptance checklist

Before closing, match each GitHub checkbox by stable ID and text to the
backlog. Follow `completion_report` to the published report version. Require
a nonempty observation and matching `pass` results in the report and evidence
for the same `verified_revision`. Only then change that item's `[ ]` to `[x]`.
Existing ticks and issue state are not evidence. Stop on missing, duplicate
or conflicting items. Never rewrite a criterion to make it match.

Read the latest body before editing. Preserve the marker, unrelated text and
other assignees. Read back the checklist and developer assignment before
closure. On interruption, reconcile GitHub first and apply only missing edits.
For retrospective updates, keep the issue state and existing reports intact.

## Validation

- `bun run tasks draft <path>` decodes one proposed task using Effect Schema.
- `bun run tasks check` checks both JSON documents, stable mappings, criterion
  IDs, the source graph, schema freshness and backlog checksum offline.
- `bun run tasks next` reads GitHub with authenticated `gh`, checks remote
  evidence references and selects a single task without claiming it.
- Regenerate the [editor schema](task.schema.json) after changing the contract:
  `bun scripts/tasks.ts schema > docs/tasks/task.schema.json`, then format.
  The runtime decoder and graph checks are authoritative.

After approved contract changes update `contract_sha256` with `bun run tasks digest`.
Evidence updates do not affect this value. Preserve `source_backlog_sha256`
as the original file digest at bba3f19. Keep `source_revision` pinned
to the original design input, not a future commit containing its own hash.

## Serial execution

The [loop](../../.agents/skills/tessera-loop/SKILL.md) uses one controller,
one active issue, or an [approved pair](#two-tasks-at-once), and an external
wake-up in the same session. Avoid concurrent
controllers: labels are recovery markers, not distributed locks. Fetch origin
before selection. Read live blockers and child completion edges; stop on
cycles, missing mappings or truncated relations. A closed prerequisite also
needs passing evidence on one published revision. Check the report and its
meaning during review.

### Two tasks at once

In serial mode the owner can approve one pair of open tasks. Record the pair
on both issues and add `parallel:approved` to each. Without that label on both, a
second claim is an error. A third task never joins.

Before asking for approval, check that neither task depends on the other and
compare their `outputs`. Prefer pairs with no code in common and name any shared
file on both issues. During the work:

- Start the second task with a direct request such as `loop #74`. Each task then
  resumes under its own number.
- Give each task its own worktree, with one writer in it. Create it under the
  ignored `.worktrees/` directory and run `bun install --frozen-lockfile` there.
  Checks of the main checkout skip that directory.
- Take turns for the shared steps: the PostgreSQL run, `docs/reports.json`, commits
  to `main` and pushes. Before the later task lands, move it onto the new `main` and
  repeat its checks there.
- Remove the label when either task closes or the owner withdraws approval.

## Parallel execution

| Controller request | Read-only preview |
| --- | --- |
| `loop --parallel 3` | `bun run tasks next --parallel 3` |
| `loop milestone:A --parallel 4` | `bun run tasks next milestone:A --parallel 4` |
| `loop priority:high --parallel 2` | `bun run tasks next priority:high --parallel 2` |
| `loop --all --parallel auto` | `bun run tasks next --all --parallel auto` |

Append `--parallel` and one limit after the optional batch selector. Accept
1–4 or `auto` (available processors minus one, clamped to 1–3). Direct issue
requests stay serial. Without the flag the existing serial and approved
pair rules apply. A preview never starts sessions or changes issues.

The first parallel preview returns the numeric `limit`, even when fewer
tasks are ready. Save it with the original selector. If `auto` returned
`2`, use `--parallel 2` for every subsequent preview in that run, even
with no active claims. The CLI rejects `auto` with `--owned`. Reduce
actual concurrency if resources shrink; keep the checkpoint limit fixed.

One controller fills `lanes` from the full live dependency graph and
published evidence. Each entry has a stable name such as `lead-api-42`,
issue number, task ID, title, outputs and `ready` or `resume` state.
Resume owned work first, then consider ready issues by priority and backlog
order. Skip overlapping file or directory paths, ignoring case. Treat
unknown paths and patterns as exclusive. The controller writes each task's
own `docs/reports.json` entry separately. It also checks actual ownership,
shared contracts, fixtures and services before dispatch. Fewer lanes than
the limit is a valid result.

Start with no active claims. On recovery only the controller may append
`--owned 12,34` using the exact verified active set from this run. This
argument compares numbers; it cannot establish ownership. Stop on any
mismatch, filtered or blocked claim, or conflicting reservation. Never
import a manually approved pair. A top-level `resume` can include new
`ready` entries. Reconcile all resumed entries before claiming another.

Keep one controller chat. Each named lead is a native subagent in its own
detached Git worktree. Its specialist inherits that worktree. For example,
`lead-api-42` can dispatch `api-42-tester-1` by its reserved child ID.
The controller verifies both IDs and directories before dispatch. Up to
three pairs can work at once; a fourth waits for a released slot.
Follow the [parallel claims](../../.agents/skills/tessera-loop/SKILL.md#parallel-claims)
and [lead handoff](../../.opencode/handbook.md#parallel-delivery) procedures.

## Queue selectors

Send one request to `tessera-orchestrator`. The corresponding shell command
previews selection without claiming an issue or granting permission to run it.
Quote `#` in the shell so the issue number cannot disappear into a comment.

| Controller request | Read-only preview | Selection |
| --- | --- | --- |
| `loop` | `bun run tasks next` | Planned tasks |
| `loop #90` | `bun run tasks next '#90'` | Only mapped issue 90, even if proposed |
| `loop milestone:A` | `bun run tasks next milestone:A` | Planned tasks in area A and its mapped GitHub milestone |
| `loop priority:high` | `bun run tasks next priority:high` | Planned tasks explicitly labelled `priority:high` |
| `loop --all` | `bun run tasks next --all` | Planned tasks plus proposals labelled `proposal:approved` |

Use one selector at most. Reject unknown selectors and combinations. Check the
live milestone against the [area mapping](github-issues.json) for unfinished
planned work in the requested area or milestone. Resolve drift before claiming.
Always evaluate dependencies against the full graph. Never start a prerequisite
outside the selection.

Set one GitHub label per prioritized issue: `priority:high`, `priority:medium`
or `priority:low`. Create missing labels before use. Remove the old priority
when changing it. Among ready tasks choose high first, then medium and unlabelled
work, then low. Break ties by backlog order. `priority:medium` requires an
explicit label. Conflicting priorities stop selection.

Only the owner can approve a proposal for batch work. Record that decision on
the issue and apply `proposal:approved` alongside `scope:proposal`. Remove the
approval on withdrawal or material scope change. Verify owner approval before
acting; the label is a selection signal. An explicit request to deliver one
proposal authorizes only that issue. Neither route changes its scope or the
planned acceptance graph. A proposal still needs all prerequisites and checks.

### Claims and recovery

For serial execution keep the original selector for every claim check,
resume and subsequent iteration. `remaining` counts unfinished matches.
An active claim takes
precedence over priority. If outside the selection, it returns `blocked`
with `activeIssue` even for zero matches. Reconcile ownership before proceeding.
Multiple active claims are an error unless they are an
[approved pair](#two-tasks-at-once). `done` means the selected scope is complete.
Stop after one issue for `loop #90`. Never widen an empty or blocked selection.

Use `status:active` while working. To defer a task, document the blocker and
replace the active label with `status:blocked`. Restore `status:planned` when
resolved. Keep attempt notes on the issue. Stop the wake-up on completion,
a global blocker or user request. Resume only after reconciling the checkout,
issue, evidence and remote. A skill alone does not schedule another session.
