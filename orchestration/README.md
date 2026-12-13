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

## Read-only preflight

Pass the frozen result of `resolveRun` to [inspectRun](preflight.ts) with
current actor-scoped policy and the consumed attempt counts for stages about
to run. Include the initial attempt in each limit. Omit completed stages from
the pending counters. Repeat before setup and each dispatch, including retries.
A non-null `validation` blocks execution. Inspect `snapshot.values`, `origins`
and `rejected` for explanations. Supplying an earlier snapshot adds the names
of changed fields. Only the redacted projection participates in comparisons.

The trusted caller supplies inert manifests keyed by `orchestrator:ID`,
`harness:ID`, `tool:ID`, `agent:ID` or `decision:ID`, including all transitive
capabilities, implementation `use` for configured harnesses and certified
checks. Mark every candidate-changing component `mutates`; `write` implies it.
Checks must follow the final mutation. Human review requires a decision.
Disabled stages cannot supply inputs, approvals or checks. `enabled` defaults
to true. One producer owns each output. No reordering or implicit retries.

Supply the intersection of original and current grants. Setup requires the
`setup` capability and the exact approved command sequence. Logical path
grants pin canonical destinations under registered canonical roots.
Inspection resolves symlinks but never imports extensions or runs setup.
It does not lock the filesystem or grant authority: use stable trusted roots
and enforce current policy and confinement at the actual operation.

## Trusted extensions

[SDK 1](extensions.ts) accepts a self-contained UTF-8 TypeScript script with
erasable types, a local `run` binding and no runtime imports. For example:

```ts
import type { Extension } from "./extensions.ts";

const run: Extension = ({ text }) => text.trim();
```

Type-check separately. Node 24 strips types using its experimental API.
Only synchronous string results are supported. This is full host process
trust, not isolation. Admit only reviewed self-contained code; the digest
does not cover ambient resources or additional code loaded by the extension.

The trusted resolver supplies the canonical source identifier, component ID,
exact stable `major.minor.patch` version and numeric SDK version. Decode source
strictly as UTF-8 without normalization. Persist `lockExtension`'s frozen
SHA-256 identity with the run. Inspection and locking never execute code.

Before each `runExtension`, obtain an independent explicit current grant
for that exact identity and actor after preflight. Pass `undefined` on denial
or revocation. A new approval cannot update an existing run's lock. Only
SDK 1 executes. Compilation and invocation use the same checked string.
Failures retain the original lock without source, input or exception text.

## Typed tools

[Register tools](tools.ts) as groups of trusted descriptors bound to a
built-in Effect, fixed script runner or external AbortSignal adapter.
Use strict JSON wire schemas. Script stdout is a single JSON value.
Pass only approved implementations; the agent supplies an ID and JSON
input, never a command, transport endpoint or permission. The script owner
must confine execution, bound streams and terminate children on interruption.

Call `startStage` once per actor, project, revision, access scope and
environment. Supply a resolved role-specific optional list and mandatory
calls from trusted policy. Mandatory calls run in order before the optional
interface exists. Keep `results` with the harness; a completed operation
may report a failed check. Evaluation and dispatch gates consume that
evidence. Expose only `tools` and `invoke` to the agent.

`authorize` must check current authority over the exact request, including
the target resource. Denial blocks lookup and delivery. Cache only pure
optional observations within the stage, keyed by fixed binding and exact
JSON input. Never mark writes or live observations pure. Each execution
consumes one slot, including replays and cache hits. `bytes` caps each wire
payload; `timeoutMs` limits each call to the smaller stage or tool deadline.
Effect interruption is cooperative. An abort signal does not confirm remote
termination. Adapters own durable intent and reconciliation for external
effects; this runner does not retry.
