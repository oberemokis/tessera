# Architecture

Status: accepted flat module organization; implementation pending.

## System boundary

The target integration is OpenCode 2.4.x in service mode. A user directs work
from the main OpenCode chat, while a separate long-lived harness process
coordinates task sessions, workspaces, human decisions and recovery.
The OpenCode plugin is loaded by directory path from the user's global
OpenCode configuration.

```text
User / OpenCode client
          |
     Harness API
          |
    Orchestration
     /    |     \
  State Runtime Workspace
          |       |
   OpenCode service
          |       |
     Task session + Git worktree
```

The harness is a modular monolith: logical modules are composed into the
harness process, not deployed as one service per directory. OpenCode remains
an external execution service. The deployment model and any required storage
service are still [open decisions](decisions.md).

OpenCode owns in-session agent execution, tools and context. The harness owns
cross-session coordination. `runtime` means the execution adapter module;
it does not contain the entire harness process.

## Flat modules

Keep the existing directories at the repository root. They are functional
modules, not separate published packages. This supersedes the former
six-package layout.

| Module | Owns |
| --- | --- |
| [core](../core/README.md) | Shared domain schemas, identifiers, commands, events and pure state transitions |
| [orchestration](../orchestration/README.md) | Planning coordination, scheduling, stage progression, retries and reconciliation |
| [runtime](../runtime/README.md) | Execution service contract and OpenCode adapter |
| [state](../state/README.md) | Storage service contract and durable domain/recovery records |
| [memory](../memory/README.md) | Reusable knowledge, provenance and cross-session context |
| [policies](../policies/README.md) | Permission decisions, resource limits and approval rules |
| [workspace](../workspace/README.md) | Workspace service contract, Git worktrees and artifact references |
| [events](../events/README.md) | Notification delivery and subscriber lifecycle |
| [evaluation](../evaluation/README.md) | Acceptance checks and structured evidence |
| [observability](../observability/README.md) | Logs, metrics and traces |
| [agents](../agents/README.md) | Product agent roles and execution profiles |
| [workflows](../workflows/README.md) | Stage definitions, criteria and routes |
| [api](../api/README.md) | External commands, queries, human responses and client integration |

Ports and adapters live beside each other in their owning module. No separate
top-level `domain`, `application`, `ports`, `adapters` or `layers` hierarchy is
required.

Example file placement, not existing implementation:

```text
runtime/
  runtime.ts          AgentRuntime service contract
  opencode.ts         OpenCode implementation
  opencode.test.ts
state/
  store.ts            StateStore service contract
  postgres.ts         only if PostgreSQL is selected
workspace/
  workspace.ts        Workspace service contract
  git.ts              Git implementation
main.ts               harness dependency composition and startup
```

Keep files directly inside the owning module by default. Introduce deeper
grouping only when actual implementation needs it.

## Dependency rules

1. `core` depends only on Effect and its own pure code. It performs no I/O,
   reads no clock and knows nothing about SDKs, drivers or platform APIs.
2. Shared domain data belongs to `core`; capability-specific service contracts
   belong to the module that owns the capability.
3. A service contract may use core types and Effect, but must not import its
   concrete implementation or expose SDK/driver types.
4. `orchestration` uses pure decisions, workflow definitions, agent profiles
   and service contracts. It does not import OpenCode, database or Git
   implementations.
5. Implementations translate external data and failures into harness
   contracts. They may use other capability contracts when needed, but must
   not call back into orchestration or import other concrete adapters.
6. `api` validates external input and delegates to application operations.
   The OpenCode client/plugin side uses the transport contract, without
   importing harness process internals.
7. Agent profiles and workflow definitions describe execution; they do not
   start it. Policies return decisions; orchestration applies them and
   adapters enforce supported controls at the execution boundary.
8. Dependencies remain acyclic. Observations and return values carry results
   back to orchestration instead of reverse imports.

For example:

```text
orchestration → runtime/runtime.ts ← runtime/opencode.ts
orchestration → state/store.ts     ← selected storage adapter
orchestration → workspace/workspace.ts ← workspace/git.ts
```

These are architectural rules, not a claim of current automated enforcement.
The existing oxlint package overrides still target the removed layout.
Update import-boundary checks and TypeScript source inclusion when adding
implementation to the flat modules.

## Effect composition

Define capabilities with `Context.Service`, provide implementations with
`Layer`, and express failures as tagged errors in the Effect error channel.
Use Effect Schema for external inputs and domain contracts, not Zod.

Consumers require capabilities through the Effect environment. A composition
root such as `main.ts` selects implementations and supplies their layers.
Tests can supply fake layers through the same contracts.

Keep resource acquisition and cleanup scoped. Importing a module must not
start processes, connect to services or perform filesystem operations.
An in-process Fiber, Queue, PubSub or Ref is not durable state.

## Technology baseline

- Effect 4.1.5; verify APIs against the installed version.
- TypeScript 7.0.2 with `noEmit`, `erasableSyntaxOnly` and `.ts` imports.
- Bun 1.3.5 for package management and repository scripts.
- Vitest 5 with `@effect/vitest`; oxlint and oxfmt for lint and formatting.
- Direct TypeScript loading for OpenCode integration, without a package build
  step.

The harness execution platform (Node 24 or Bun), storage implementation,
drivers and durable execution engine remain undecided. Bun tooling does not
choose the harness host.
