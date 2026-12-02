# Workflows

Planned home of task scenarios and stage definitions.

## Responsibilities

- Define stage order, inputs, outputs and acceptance criteria.
- Describe which agent roles and evaluation steps a stage needs.
- Define retry, escalation and human-decision points.
- Start with sequential routes; express dependency graphs when parallel
  scheduling is introduced.

## Collaboration

Definitions follow contracts in [core](../core/README.md).
[Orchestration](../orchestration/README.md) executes them,
[evaluation](../evaluation/README.md) checks their criteria, and
[policies](../policies/README.md) constrains execution.

Workflow definitions describe the route; per-task progress belongs to
[state](../state/README.md).
