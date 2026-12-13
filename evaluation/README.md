# Evaluation

Verify results against stage acceptance criteria.

## Responsibilities

- Run or collect the checks required by a workflow stage.
- Inspect produced artifacts and record supporting evidence.
- Distinguish passing, failing and inconclusive results.
- Return structured outcomes that can guide completion, revision or escalation.

## Collaboration

[Workflows](../workflows/README.md) define acceptance criteria;
[orchestration](../orchestration/README.md) decides the next action from the
evaluation outcome. Agent claims are inputs to verification, not sufficient
evidence that a task succeeded.

## Candidate evidence

[Evaluate](evidence.ts) a trusted harness snapshot. The workflow pins the
project, immutable revision and SHA-256 of all effective inputs (including
the check plan, tool versions, configuration and relevant environment).
Recompute that identity on change. Each criterion names its tool, distinct
planned trial IDs and an optional required metric with units in the name.

Only the harness assigns provenance, trial and observation IDs. Record
sanitized argv, nested error paths, structured check outcomes and report
references from validated adapters. Never accept this envelope from an agent.
Supply `verified` from current authorized, integrity-checked artifact reads
for this project. The evaluator checks owner and digest against those reads;
it performs no storage I/O and cannot authenticate the producer.

Persist the returned `records` as private JSON through the workflow's store.
On recovery replay them with the current plan and fresh artifact checks.
Do not reuse a stored verdict. An exact replay collapses; conflicting
observation IDs or malformed data throw before any verdict is returned.
Retries keep their trial ID and get new observation IDs. Counts use the
first supported pass per planned trial. Sample IDs link back to records.
Keep failed attempts: a verified failed check overrides passing retries.
A skipped check, missing report or failed required read cannot support a
pass. Only a passing verdict for each required criterion permits completion.
