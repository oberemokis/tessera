# Orchestration

Planned home of task coordination from submission to completion.

## Responsibilities

- Turn a task and workflow into executable stages.
- Validate proposed plans, select agents and schedule eligible work.
- Coordinate execution, evaluation, human decisions and bounded retries.
- Reconcile persisted attempts with execution engines after interruption.
- Begin with sequential routes; extend scheduling to dependencies and parallel
  work when required.

## Collaboration

Uses [core](../core/README.md) decisions and
[workflows](../workflows/README.md) definitions to coordinate the other layers.
[Policies](../policies/README.md) constrain actions before they are dispatched
through [runtime](../runtime/README.md). LLM-generated proposals pass
deterministic validation before changing execution state.
