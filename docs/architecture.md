# Architecture

Status: accepted flat module organization; implementation pending.

## System boundary

The [engineering platform](specs/harnesses.json) composes specialized harnesses
behind an API. Keep domain contracts independent of the client, model provider
and runtime. Configuration, skills, tools and project knowledge are logical
capabilities within the flat architecture, not new deployment units.

A [workspace profile](specs/configuration.json) selects the coordinator and
workflow. An [execution workspace](specs/workspaces.json) holds working files.
Specialized harnesses compose existing module responsibilities: workflows
describe the procedure, tools collect measurements, evaluation checks evidence
and domain rules decide whether the result meets the objective.

The first agent integration targets OpenCode 2.4.x in service mode. In this route a
user directs work from the main OpenCode chat, while a separate long-lived
Tessera process coordinates task sessions, workspaces, human decisions and recovery.
The proposed plugin loads by directory path from the user's global OpenCode
configuration. Orca is another client target for the same API. The diagram
shows the OpenCode route; deterministic stages need no agent session.

```text
User / OpenCode client
          |
     Tessera API
          |
    Orchestration
     /    |     \
  State Runtime Workspace
          |       |
   OpenCode service
          |       |
     Task session + Git worktree
```

Tessera is a modular monolith: logical modules are composed into the
Tessera process, not deployed as one service per directory. OpenCode remains
an external execution service. The initial deployment runs locally: Node 24
hosts Tessera, and Docker Compose hosts PostgreSQL. DBOS runs inside the
Tessera process; it does not require a separate server or cloud account.
See [local setup](development.md) and [decisions](decisions.md).

OpenCode manages its live session, including native tools and compaction.
Tessera owns mandatory inputs, durable context references, checks and
cross-session coordination. A session transcript cannot replace those records.
`runtime` means the execution adapter module, not the entire Tessera process.

[Project MCP and agent context](mcp.md) defines external information gathering:
OpenCode owns project MCP connections, research agents collect evidence, and
memory assembles cross-session context under harness workflow control.

## Integration boundaries

- [Configuration](specs/configuration.json) selects trusted implementations.
  Orchestration resolves bindings and checks [runtime capabilities](specs/runtime.json).
  [Policies](specs/security.json) decide what is permitted; adapters enforce it.
- Memory assembles [context](specs/context.json) from authorized sources,
  including lean-ctx. State retains the references needed for recovery.
- The [API](specs/api.json) exposes commands and queries through Effect HTTP
  API with OpenAPI. Events delivers SSE notifications backed by the state
  journal. CLI and MCP clients use the same application operations.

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
  postgres.ts         PostgreSQL implementation through Effect SQL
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
   importing Tessera process internals.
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

The root TypeScript project includes all thirteen module directories. Oxlint
and Vitest discover sources and colocated tests from the repository root.
Oxlint restricts static imports in production core files to Effect and local
downward paths. Keep core peers together; parent-relative imports are blocked.
Orchestration also rejects direct imports of selected SDKs and the example
concrete adapters above. The composition root can import implementations.
Review dynamic imports, semantic purity, service boundaries and cycles separately.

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

- Effect 4.2.1; verify APIs against the installed version.
- Node 24 for the Tessera process, with `@effect/platform-node` 4.2.1.
- TypeScript 7.0.2 with `noEmit`, `erasableSyntaxOnly` and `.ts` imports.
- Bun 1.3.5 for package management and repository scripts.
- Vitest 5 with `@effect/vitest`; oxlint and oxfmt for lint and formatting.
- PostgreSQL 18.7 with `@effect/sql-pg` 4.2.1; shared SQL APIs live in
  `effect/sql`, without a separate `@effect/sql` package.
- DBOS SDK 5.7.0 for durable execution.
- OpenCode SDK and plugin 2.5.1; keep their Effect 4.1.0 values behind the
  integration boundary instead of mixing them with the harness's Effect 4.2.1.
- Effect tracing through `@effect/opentelemetry` 4.2.1 and compatible
  OpenTelemetry 3.x packages.
- Direct TypeScript loading for OpenCode integration, without a package build
  step.

These dependencies and local infrastructure are installed, but the harness
and its adapters remain to be implemented. The stack smoke check establishes
basic interoperability, not crash recovery or remote-session guarantees.
