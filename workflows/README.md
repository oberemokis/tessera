# Workflows

Defines stage order and validates bindings before execution.

## Responsibilities

- Define stage order, inputs, outputs and acceptance criteria.
- Describe which agent roles and evaluation steps a stage needs.
- Define retry, escalation and human-decision points.
- Start with sequential routes; express dependency graphs when parallel
  scheduling is introduced.

## Ordered harnesses

A [version 1 plan](../core/harness.ts) starts with a single check, agent or
sequence. Children reference a parent sequence by stage ID. Siblings run in
declaration order. `always` runs unconditionally; `selected` requires the
stage ID in the objective. A failed child blocks its parent unless its
failure route is `continue`.

A null input inherits the enclosing binding. A named input consumes the
checked output of an earlier, unconditional, blocking sibling. A sequence
names one such required child as its result. The output preserves the
producer, operation, objective revision and evidence reference.

[Validation](harness.ts) checks even inactive branches. A child can only
narrow its parent's grants. Siblings partition the parent allocation at
launch. A leaf spends one unit per attempt, including the first; unused
units cannot transfer. A `retry` passes the diagnostic to a new attempt.
Correction stops when a diagnostic repeats anywhere in that leaf's history,
the leaf runs out of attempts or units, or the tree runs out of retries.

The tree permits one active leaf, up to 64 descendants, depth 8 (root at
zero), 128 units, eight corrections and a one-day deadline.
These units count work attempts, not provider charges or tokens.

## Collaboration

Definitions follow contracts in [core](../core/README.md).
[Orchestration](../orchestration/README.md) executes them,
[evaluation](../evaluation/README.md) checks their criteria, and
[policies](../policies/README.md) constrains execution.

Workflow definitions describe the route; per-task progress belongs to
[state](../state/README.md).
