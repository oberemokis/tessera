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

Record the revision, environment, commands, observed outcomes and sanitized
artifact references by criterion in the task's report. Populate `completion_report`,
`verified_revision` and `evidence` when verified. A failed, inconclusive or
unrun mandatory check blocks acceptance. Retain the original evidence when a
changed candidate requires another check. GitHub closure alone proves nothing.

A comparative experiment may produce a negative result. Adoption requires a
decision. The four `proposal` issues do not block I-04. The other tasks describe
target outcomes, not claims that all mechanisms in the design are final.

Product run statuses, private workspace settings, logs and raw session data
stay outside the backlog and Git. These issues track development of Tessera,
not the jobs that Tessera will execute.
