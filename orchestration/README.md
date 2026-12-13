# Orchestration

Resolves run settings before coordination and dispatch.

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

## Private run settings

[resolveRun](settings.ts) takes the ordered files from
[resolveConfiguration](../workspace/configuration.ts) with trusted layer kinds
and logical roots supplied by the caller. Supply one developer's global `user`
defaults and `personal` overrides, and their `private` files for the registered
project. Use root-relative source names, never credentials or absolute paths.
Equal scopes retain import order. Resolution reads and writes no files.

Declare the [18 groups](../core/settings.ts) at file level or inside a named
profile's `settings`. Select a complete route by explicit choice, then a
`byTaskType` entry, then `defaultProfile`. A mapping key declares the task
type. Missing choices and unresolved selections block launch. Profile settings
follow harness settings and precede the selected agent's presentation, model,
agent and context preferences. Personal, private, parent and run layers follow.
A same-name definition replaces the ordered route. Its settings still merge
with earlier definitions; coordinator ceilings and approvals remain binding.

Scalar preferences override; maps and harness options merge by ID. Edit
ordinary lists with `{"replace":["a"]}` or `{"extend":["b"]}`. Requirements,
checks, approvals and denials accumulate; permissions and data access narrow.
Resource, tool, composition and retry ceilings take the minimum. Inspect
`values`, `origins` and `rejected` together. The snapshot masks runtime
connections, instruction variables and skill options. Other strings must be
non-secret identifiers or public content. Keep the frozen result private.

`paths` replaces a binding at a time. Relative paths start at the declaring
file; an `@alias` uses its definition's root. The result names logical project,
module, user or workspace locations. Filesystem grants, route dependencies,
durable storage and live policy enforcement belong downstream. A snapshot
is a launch preview, not authorization.
