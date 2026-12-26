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

## Modular configuration

[Configuration](configuration.ts) defines the v1 project file and its
[editor schema](tessera.schema.json). Every file declares `version: 1`.
The initial fields cover `imports` and the [project example](../docs/specs/configuration.json#/design/example).
Comments and trailing commas are allowed. Regenerate the schema from the repository root:

```sh
bun -e 'import {editorSchema} from "./core/configuration.ts"; console.log(JSON.stringify(editorSchema))' > core/tessera.schema.json
bun run format core/tessera.schema.json
```

Pass [resolveConfiguration](../workspace/configuration.ts) a map of approved
project-relative file names to text. The caller verifies filesystem identity
and grants before constructing the map. Starting at `tessera.jsonc`, each
`imports` array names relative `.jsonc` files. Dependencies precede importers,
shared files appear once and at most 128 files can be active on a path.
Each layer retains a `locate` function for value paths (one-based line and
UTF-16 column). Stop on failure before setup. Successful decoding provides
ordered layers for later merging and preflight, never execution permission.

The optional key `triggers` declares up to 50 [rules](trigger.ts) for the events
of a repository host in a checked form. Loading a file activates none of them.
The trusted host decides which rules are active and supplies them to the session.
A rule is no preference, so a profile cannot carry one and layers never merge
them. [Triggers](../orchestration/README.md#triggers) describes what a rule does.
