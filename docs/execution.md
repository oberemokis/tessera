# Execution and recovery

Status: the [guided route](../orchestration/README.md#guided-execution) runs
locally with DBOS, PostgreSQL, Git and OpenCode. The
[nested runner](../orchestration/README.md#nested-harnesses) composes checks
and agents within one execution. The [guided](../guided.test.ts) and
[nested](../harness.test.ts) tests cover recovery after a lost response.
The broader recovery model below describes intended behavior.

## Decision ownership

- The developer selects a [workspace profile](specs/configuration.json)
  directly or through configured rules and defaults. Show the resolved stages
  before launch. Persist the profile and evidence requirements with the run;
  recovery and client changes reuse that snapshot.
- LLMs propose plans, role selection and revisions within the selected workflow.
- Schema validation checks structure; domain rules check meaning and allowed
  transitions.
- Policies constrain permissions, concurrency, retries, time and usage.
- Orchestration coordinates the next operation.
- Runtime and workspace adapters perform external actions.
- Evaluation returns evidence; a pure domain decision determines whether the
  task may advance or finish.
- State stores authoritative progress and recovery records.

Tessera controls cross-session scheduling. An execution engine may use
internal agent capabilities, but must not independently compete for ownership
of the same task route.

## Initial vertical slice

Start with one sequential development workflow:

1. Accept and validate a task and its workflow.
2. Persist the task and the intent for its next external operation.
3. Create or recover the task's worktree and root OpenCode session.
4. Execute the stage using the selected agent profile and allowed capabilities.
5. Observe execution and persist correlated outcomes and artifact references.
6. Evaluate the stage against its acceptance criteria.
7. Advance, request a human decision, retry within limits, or finish.

This route exercises both Git and OpenCode. In other profiles provision only
required resources: a deterministic check can run without a session and a
report may use an existing authorized workspace. A task may originate from a
captured request such as a YouTrack brief without a committed task file.

Worktrees, bounded retries, cancellation and reconciliation belong to the
initial slice. DAG scheduling and parallel task execution are later extensions.

Workflows that need external information can begin with a research stage.
[Project MCP and agent context](mcp.md) defines its source requirements,
evidence checks, persisted artifacts and handoff to subsequent stages.

## Durable records and transitions

The [proposed status model](specs/progress.json) separates a versioned task
definition from each execution, its attempts and its integration outcome.
Persist local status for active and completed tasks under the root project,
outside Git. PostgreSQL owns execution progress; the proposed JSON and JSONL
projection can lag and must be repairable. This is the reverse of the
[specification index](specs/knowledge.json), where Git owns the JSON source.

The [workspace lifecycle](specs/workspaces.json) describes in-project worktrees,
shared root discovery, single-writer ownership and cleanup. Removing a worktree
must not remove the task's status or the only copy of unintegrated changes.

A run fixes the profile and configuration. Each task execution in that run
has stages; each stage can have several attempts and external operations.
A session is not an attempt identifier. Persist the relationships
needed to find ongoing execution after a restart.

Model transitions as pure functions over state and events. Persist accepted
transitions with a version check or equivalent transactional protection.
Reject stale updates and handle duplicate observations explicitly.

The proposed journal orders events within a run. Do not compare sequences
across runs. Define entity-specific transitions, schema versions and the
exact rules for resuming approvals before implementation.

Keep [authorization and approval history](specs/security.json) independently
of log sampling and event replay retention. A recorded approval applies
only to its original scope. Recheck current policy before acting.

Live notifications and logs support progress reporting, but do not replace
durable execution records. Memory stores reusable knowledge, not authoritative
task status.

## Proposed recovery boundaries

- **Client reconnect:** authorize the caller, return a consistent snapshot and
  replay from its run cursor. Enforce [stream access](specs/api.json) during
  replay and live delivery. A lost command response is retried with the
  same request ID. A new request must still match the expected version.
- **Pause or cancel:** stop scheduling new work. Pause at a confirmed safe
  checkpoint; waiting for approval is a separate state. Reconcile outstanding
  effects before releasing ownership. Cancellation does not undo a published
  change or authorize cancelling an independently owned pipeline.
- **Artifact storage:** write and verify immutable content before committing
  its reference. A crash may leave an orphan. Reclaim it only after checking
  live and retained references. Missing or corrupt evidence blocks dependent
  work; a hash alone cannot reconstruct an artifact.
- **Restore or upgrade:** check project identity, schema and workflow versions,
  retained artifacts, Git objects and external operations before resuming.
  A database restore may predate a dispatch. Reconcile the gap or block;
  neither an empty operation list nor a local status file proves safety.

## External operations and recovery

Persist an intent and stable operation identifier before dispatching an
external action. Save the external session identifier and outcome as soon as
they become known.

This does not make the external call atomic with the database transaction.
After a crash or lost response, reconcile persisted intent with the execution
engine and workspace before deciding whether to repeat the operation.

The runtime contract must support starting, locating, observing and cancelling
execution, as well as recovering its correlation identifiers. A method that
only returns a final result cannot be the entire recovery interface.

The PoC must establish how to locate a session created before the harness
saved its identifier. Do not assume the OpenCode API accepts an idempotency
key or supports lookup by an arbitrary operation identifier. When the result
cannot be established safely, surface the ambiguity for resolution rather
than blindly rerunning the action.

## Cancellation and retries

Interrupting a local Fiber or reaching a timeout does not prove a remote
session has stopped. Request remote cancellation, then observe and confirm
termination. Unconfirmed cancellation remains an explicit unresolved state.

Assign one owner to each retry policy. Distinguish safe transport retries
from a new task attempt; do not stack adapter, orchestration and durable-engine
retries without a shared bound.

With DBOS selected, define its checkpoint, retry and cancellation ownership
relative to Effect and domain state before integration. Using the same
PostgreSQL server does not itself make their transactions atomic.

## Verification and limits

Completion requires the workflow's acceptance evidence, not an agent's
self-reported success. Record passing, failing and inconclusive evaluations
and tie them to the artifact revision they checked.

For a [measurement workflow](specs/harnesses.json), distinguish the question
from the desired outcome. A valid comparison showing a slowdown can complete
“measure the difference” but fails “reduce latency by 10%”. Missing required
samples make the comparison inconclusive. A report-only task ends at its
verified artifacts without an integration step.

Git worktrees isolate working files, not process privileges. Permissions must
be enforced at supported tool or execution boundaries. Hard financial limits
require executor/provider support; usage estimates alone do not enforce them.

Correlate diagnostics with runs, tasks, attempts, sessions and workspaces.
Do not log credentials or full sensitive prompts.

## Infrastructure experiments

Evaluate the two choices independently. The current stack includes DBOS and
Effect. Neither experiment has established recovery guarantees.

1. **Domain state machines.** The [isolated probe](experiments/transition-replay.mjs)
   compared explicit transitions with `@typeonce/effect-machine` 0.48.0 on
   Effect 4.2.1. Both reproduced the same outcomes after process restart,
   including duplicate decisions, invalid transitions and both orders of
   cancellation versus completion. Keep explicit transitions: the planner
   still needs domain checks and unhandled events require interpretation.
   To reproduce from the repository root in a fresh directory:

   ```sh
   lab=dist/transition-probe
   mkdir -p "$lab" && echo '{}' > "$lab/package.json"
   bun add --cwd "$lab" --ignore-scripts @typeonce/effect-machine@0.48.0 effect@4.2.1
   cp core/vocabulary.ts core/sequential.ts docs/experiments/transition-replay.mjs "$lab/"
   (cd "$lab" && bun transition-replay.mjs && bun transition-replay.mjs restart)
   ```

2. **Durable execution.** Run `bun docs/experiments/recovery-probe.mjs`
   with installed dependencies and Docker. The [driver](experiments/recovery-probe.mjs)
   creates a disposable PostgreSQL 18.7 container and one database per engine
   and failure point. The [worker](experiments/recovery-worker.mjs) runs DBOS
   5.7.0 or Effect 4.2.1 ClusterWorkflowEngine with SingleRunner. Both reuse
   a committed intent and re-enter dispatch after process exit, whether it
   happened before sending or after success but before saving the session ID.
   One explicit restart, no application retry loop. Both end with one provider
   effect, one receipt and one pending approval per operation.

   The provider is a separately committed table with no operation uniqueness.
   Lookup by operation ID is authoritative in this single-writer model. If a
   real provider cannot establish the outcome, block for reconciliation.
   Neither engine alone prevents duplicate external work. Keep DBOS pending
   a separate adoption decision. Preserve DBOS workflow versions and step
   order; the unstable Effect cluster schemas, activity names and payload
   codecs may change. Test old pending records against new code in isolation
   before migration; stop on incompatible state.

## PoC acceptance evidence

Verify one end-to-end task, then inject:

- Process failure before dispatch and after dispatch but before outcome save.
- Lost connection and duplicate or missed observations.
- Cancellation while work is active.
- Restart with an existing session and modified worktree.
- Failed or inconclusive evaluation and retry exhaustion.
- A lost start response, competing decisions from two clients and a late
  completion after cancellation.
- A missing artifact, a stale database restore and an incompatible workflow
  version. Require a visible recovery blocker before any unsafe dispatch.

Demonstrate that recovery does not blindly duplicate execution, invalid
transitions are rejected, configured limits are respected at their declared
boundaries, and completion has inspectable evidence.
