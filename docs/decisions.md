# Decisions and open questions

Updated: 2026-12-02.

## Accepted

| Decision | Consequence |
| --- | --- |
| Keep the existing 13 flat functional modules | Contracts and implementations live in their owning module; the former six-package plan is superseded |
| Compose the harness as a modular monolith | A folder is not a process or deployment unit |
| Separate pure domain decisions from I/O | Core remains pure; orchestration coordinates capabilities |
| Use TypeScript and Effect | Schema, Context.Service and Layer are the common modeling and composition tools |
| Start with OpenCode | Other execution engines are future extensions, not an immediate abstraction exercise |
| Coordinate task sessions and worktrees outside OpenCode | OpenCode owns execution inside its sessions |
| Establish a sequential workflow first | Recovery and verification are baseline concerns; DAG scheduling comes later |
| Keep architecture in product documentation | Contributor instructions link here instead of describing the file structure |

These are design decisions, not a list of implemented features.

## Open

| Question | Current position | Evidence or decision needed |
| --- | --- | --- |
| Local-first tool or standalone server? | The current integration starts from OpenCode chat; broader deployment remains open | Intended users, installation model, remote access and expected load |
| Node 24 or Bun for the harness process? | Bun is selected only for development tooling | User choice and compatibility checks for the selected adapters |
| SQLite/libSQL/PGlite or PostgreSQL? | No storage backend or driver is selected; the former SQLite assumption is not binding | Deployment choice, transaction needs and concurrency requirements |
| DBOS or custom recovery? | DBOS is a candidate from the external design | PoC of Effect integration, checkpoints, retries, cancellation and ambiguous external outcomes |
| What does the OpenCode API guarantee? | Target OpenCode 2.4.x; historical memory is evidence to recheck | Real-service validation of session creation, correlation, observations and cancellation |
| What are the exact domain and API schemas? | Responsibilities are agreed, signatures and state machines are pending | Specify run/task/attempt lifecycles, event ordering, transport and compatibility rules |
| What requires approval or sandboxing? | Policy and workspace responsibilities are separated | Threat model, allowed capabilities and required enforcement |
| Which budgets are hard limits? | Observed usage is not an enforcement mechanism | Supported executor/provider controls and explicit limit semantics |

Do not choose platform packages or database drivers before the platform and
storage decisions are made.

## Relationship to the external design

*Agent Harness Architecture Design v0.1* proposes PostgreSQL and DBOS for a
server MVP, and a `domain/application/ports/adapters/layers` directory layout.

We retain the separation of concerns through the flat modules described in
[architecture](architecture.md), rather than adopting that directory layout.
PostgreSQL and DBOS remain conditional proposals. If selected, their adapters
can live in `state` and `orchestration` respectively.

Reconciliation and worktree handling are part of the initial vertical slice,
rather than postponed until after an MVP that already promises recovery.

## Implementation sequence

1. Decide deployment, harness host and storage/durable-engine candidates.
2. Specify the minimum service contracts and state transitions for one route.
3. Update tooling for flat source paths and dependency boundaries.
4. Prove the [execution and recovery scenarios](execution.md) against OpenCode
   and the selected infrastructure.
5. Record verified guarantees and build the sequential workflow.

Parallel DAG execution, richer memory, multi-runtime support and distributed
messaging follow demonstrated needs. The existence of their module directories
does not require implementing them in the first slice.
