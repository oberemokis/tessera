# Core

Planned home of the shared domain model and pure decision logic.

## Responsibilities

- Define task, stage, attempt and execution identifiers and their relationships.
- Describe workflow contracts, domain events, commands and tagged failures.
- Validate state transitions and compute the next allowed actions from state
  and events.
- Express shared data contracts with Effect Schema.

## Collaboration

[Orchestration](../orchestration/README.md) applies these decisions, and
[state](../state/README.md) persists their results. Core stays independent of
I/O, clocks, processes and platform APIs; its only library dependency is Effect.
