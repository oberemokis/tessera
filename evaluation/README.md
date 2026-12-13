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

## Specification changes

[Propose](changes.ts) a batch against a complete captured specification
tree. Supply one edit per mapped document ID, with `expected` equal to
the SHA-256 of its original UTF-8 bytes and `patch` a decoded RFC 6902
array. Reject duplicate JSON keys at ingress. Use JSON numbers representable
by the runtime. Each intermediate document must exist and fit 4 MiB of
compact JSON. Successful edits format the affected documents with two spaces
and a final newline. Validate the entire resulting graph before review.

The harness owns the plan. Bind the project, immutable code revision and
effective input hash to one link per accepted criterion. Each link identifies
its requirement, decision, expected export, test, exact command, tool and
trials. Include all relevant documentation in the capture. The candidate
hash covers both trees and the plan, so even a formatting change invalidates
earlier evidence. Keep historical records separately.

`propose` returns a detached preview. To publish, the trusted writer supplies
a separate explicit approval for that candidate, a candidate-bound inventory
of observed exports and tests, and current verified evidence. `publish`
recomputes the batch from current sources and returns drift and a trace to
observation IDs. Invalid edits throw before any replacement is returned.
Only a passing batch returns the complete replacement tree. No observed
fact changes the plan or grants approval.

This is a pure publication gate. Hold the workspace writer lock from fresh
capture through atomic installation of the returned tree, or use one
compare-and-swap against the captured base. Never install individual files
from the preview. The caller owns Git I/O and authenticates all approvals,
inventories and reports.
