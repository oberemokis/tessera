# Core

Shared domain model and pure decision logic.

[Version 1 contracts](vocabulary.ts) decode unknown commands, events and
failures as Effect Results. Use the strict decoders at boundaries. ID prefixes
distinguish wire values; brands distinguish decoded references. The command
actor must come from a trusted caller. Decoding does not grant permission.

[Sequential replay](sequential.ts) checks a single execution's ordered facts
for one attempt. A request fixes the approval scope; a grant references it
once. Success requires the same candidate and an evidence reference. Failure
or cancellation can end unfinished work. No transition follows a terminal
result. [Executable histories](sequential.test.ts) show success and a rejected
late success after cancellation. Verification of evidence, policy checks,
dispatch and reconciliation of late observations belong outside this replay.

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
