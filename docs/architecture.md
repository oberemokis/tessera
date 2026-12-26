# Architecture

Status: accepted module boundaries and capability contracts. The [plan](PLAN.md)
tracks delivery.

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

The [OpenCode plugin and Tessera CLI](../api/README.md) call the same API.
Orca is an agent development environment (ADE). Its [terminal bridge](../api/orca.ts)
checks the worktree and calls the CLI. The worktree can remain externally
owned. Neither the client nor the workspace owner selects an executor.
Tessera coordinates sessions, workspaces, decisions and recovery.
The OpenCode service or [Claude Code](../runtime/README.md#claude-code) executes
agent work; deterministic stages need no session.

```text
OpenCode plugin or Tessera CLI (standalone or in Orca)
          |
     Tessera API
          |
    Orchestration
     /    |     \
  State Runtime Workspace
          |       |
   OpenCode service or Claude Code
          |       |
     Task session + Git worktree
```

Tessera is a modular monolith: logical modules are composed into the
Tessera process, not deployed as one service per directory. OpenCode remains
an external execution service. The initial deployment runs locally: Bun 1.5.0
hosts Tessera, and Docker Compose hosts PostgreSQL. DBOS runs inside the
Tessera process; it does not require a separate server or cloud account.
See [local setup](development.md) and [decisions](decisions.md).

OpenCode manages its live session, including native tools and compaction.
Tessera owns mandatory inputs, durable context references, checks and
cross-session coordination. A session transcript cannot replace those records.
`runtime` means the execution adapter module, not the entire Tessera process.

The [guided](../guided.ts) and [nested harness](../harness.ts) hosts receive a
registry of trusted executors. Launch selects one for each agent stage and saves
the choice with the run. [Restore](../state/restore.ts) reads operation records
through one reader per adapter. OpenCode and Claude Code are the production
executors; the controlled runtime is a test fixture. The [binding rules](specs/runtime.json)
allow a different runtime to review an authorized artifact from an OpenCode
stage. Switching clients reconnects to the same run; it never transfers an
executing session.

[Project MCP and agent context](mcp.md) defines external information gathering:
OpenCode owns project MCP connections, research agents collect evidence, and
memory assembles cross-session context under harness workflow control.

[Git hosting](git-hosting.md) applies the same capability rules to GitHub
and GitLab. Keep local Git delivery, remote publication and event intake
independent. Each remote operation needs its own authorized binding.

## Integration boundaries

- [Configuration](specs/configuration.json) selects trusted implementations.
  Orchestration resolves bindings and checks [runtime capabilities](specs/runtime.json).
  [Policies](specs/security.json) decide what is permitted; adapters enforce it.
- Memory assembles [context](specs/context.json) from authorized sources,
  including lean-ctx. State retains the references needed for recovery.
- The [API](specs/api.json) exposes commands and queries through Effect HTTP
  API with OpenAPI. Events delivers SSE notifications backed by the state
  journal. CLI and MCP clients use the same application operations.

## Capability contracts

The [decision](decisions.md#accepted) applies to each operation a stage
needs. A workflow declares the outcome and required controls. A trusted
composition root registers implementations of small, typed services. An
adapter translates one service to a particular host or protocol. A product
can supply several services; selecting one never selects the others.

| Responsibility | Contract owner | What can vary independently |
| --- | --- | --- |
| Submit a command or answer a question | `api` | CLI, OpenCode plugin, host-specific input |
| Execute and observe agent work | `runtime` | Agent service and supported native extensions |
| Run a browser check | `runtime` for browser operations, `orchestration` for the required check | Attached host or explicitly selected automation backend |
| Allocate, identify and release a checkout | `workspace` | Managed worktree or external owner |
| Inspect a hosted change or request a remote action | `runtime` for host operations, `workspace` for Git refs, `evaluation` for verdicts | GitHub or GitLab service for the registered repository |
| Import and verify an output | `state` for protected objects, `evaluation` for verdicts | The adapter that reads the producer's output |

### Binding a stage

1. **Register.** Declare a stable adapter identity and the contracts and
   versions it implements. Keep SDKs, host handles, credentials and error
   translation inside the adapter. Use the existing service and schema for
   each operation. Reject duplicate registrations. Loading a profile cannot
   execute project code.
2. **Select.** Resolve each requested capability from trusted configuration.
   Report the source of the choice and any missing optional feature. A
   required capability, approval, budget or isolation guarantee must be
   enforceable for the whole operation. An advertised feature grants no
   access. Follow [runtime admission](specs/runtime.json) for checks that
   need an authorized, isolated session. If a harness launch cannot choose an
   executor or a tool, it answers `HarnessBlocked` with `reason: "Invalid"` and
   `stage`, the ID of the first stage without a usable choice.
3. **Record and execute.** Freeze the non-secret choices and requirements
   at launch. Record intent before effects and bind each external operation
   to its adapter, target and lease. A client can reconnect without owning
   these bindings. Recheck current policy before use and release of results.
4. **Recover.** Resolve the original binding before interpreting provider
   records. An adapter reports observations; Tessera decides whether to
   continue. On missing identity, incompatible state or an uncertain effect,
   block affected work and retain its resources. A new default cannot
   redirect pending work.

### Adding an adapter

For an existing capability, the implementation change belongs in the
adapter, its registration and tests. Run the same contract tests against
each implementation, then check the actual host, including lost responses
and revocation. Keep workflow steps, permission decisions, recovery rules,
evidence formats and acceptance criteria unchanged. Reuse an existing Git,
CLI or MCP operation when it enforces the required controls. Give a genuinely
new operation a contract in its owning module. A native-only feature can
use a typed, namespaced extension with explicit support checks.

An agent executor registers its adapter ID, contract version, declared support,
non-secret service identity and implementation in the
[adapter registry](../runtime/adapters.ts). [Saved bindings](../core/binding.ts)
record the choice. An executor that keeps operation records also supplies a store
with its tables, migration, schema check and reads. Launch checks only the
selected executor's store. Restore inspection needs a reader for every installed
store. [Installation](../api/install.ts) sets up only the OpenCode store. A host that
registers Claude Code [runs `claudeStore.migrate` itself](../runtime/README.md#migrate-the-store).

For example, consider the proposed [browser check](native-capabilities.md).
A CLI in Orca may start an OpenCode stage on an external worktree. A
separately selected browser adapter opens or attaches to a page, navigates,
inspects, interacts, captures and releases owned resources. It translates
Desktop focus rules or Orca page handles. The same check verifies the
target, imports a protected capture and evaluates an assertion. A headless
adapter such as Playwright would implement that contract too. Its absence
cannot trigger a switch to a user's signed-in browser.

The [delivery plan](PLAN.md#capability-adapters) separates these contracts
from proving a second real executor. That executor is
[Claude Code](../runtime/README.md#claude-code). Concrete browser providers
remain delivery choices.

### Binding a repository

The [repository host](../runtime/repository-host.ts) verifies which repository, account
and change a reference means. The adapter choice follows
[Binding a stage](#binding-a-stage). No production workflow calls the lookup yet.

- **Trust.** A host lists installations in a [directory](../core/repository.ts): web
  origin, API root, API version, tested releases and SSH hosts. It maps each alias to an
  installation, a path, a repository ID and an account ID. Two aliases on one
  installation cannot name the same path or repository ID. A project file can only name
  an alias. An alias, a change link or a Git remote selects a mapping and never becomes
  an address for a request.
- **Order.** [Current access](../policies/repository-access.ts), adapter, budget and
  transport are checked before the secret is read. The registered adapter must be of the
  provider that the binding records, and built for the addresses and API version in the
  directory. Then the release has to match the installation's list, and the account and
  repository have to match the mapping. The change is read last. It has to carry the
  requested number and name the configured repository as its target. Access is checked
  again after each answer, before the answer is judged, and before a result or a failure
  is released. A failure never leads to another adapter.
- **Recovery.** The saved binding names the project, alias, installation, addresses, API
  version, release, repository, account and change. It holds no secret. A confirmation
  repeats the checks and takes no new reference. A moved project with the same IDs is
  accepted once the mapping has the new path. Until then a redirect or a missing old
  path blocks. Another provider, repository, account, source fork, address or API
  version blocks.
- **Third adapter.** It needs an implementation, a registration and tests. An optional
  operation such as a usage report is a capability of its own, which neither GitHub nor
  GitLab declares. The host can account for calls and tokens. A limit on cost or
  duration stops the lookup before the secret is read.
- **Limits.** The lookup only reads. HTTP works only on the loopback. A loopback address
  can be a tunnel to a real server, and the host cannot see that. A proxy variable, any
  nonempty value of `NODE_TLS_REJECT_UNAUTHORIZED` or Bun's printed requests
  (`BUN_CONFIG_VERBOSE_FETCH`) stop the lookup. Additional certificate authorities, such
  as `NODE_EXTRA_CA_CERTS`, stay the operator's decision and are not inspected. The
  token's own scopes are not checked, so the operator supplies a read-only one. GitLab
  below a path of its web origin is not supported, because a configured origin has no
  path. A change from a deleted fork is refused, and so are links to pages below a
  change or with a query or fragment. The result is a verified identity, not permission
  to write.
- **State of the routes.** An adapter declares its evidence per installation. GitHub's
  own service declares the live check, whose receipt belongs in the
  [reports](reports.json). The check covers the API versions `2022-11-28` and
  `2026-03-10`. Any other version of that service counts as controlled and is refused.
  GitLab and GitHub Enterprise Server declare only controlled fixtures, so the host
  refuses both outside the loopback. The GitLab record repeats the configured API
  version, which nothing compares with the API root.
  [G-20](https://github.com/oberemokis/tessera/issues/95) owns that check and GitLab's
  live route.
- **Open before the first production caller.**
  - `AccessDenied` and every `ReferenceRejected` reason (`Unregistered`, `Conflict`,
    `Malformed`) can tell a caller without rights which repositories or installations
    are configured. Until access is confirmed, a client must get one common denial for
    all of them.
  - The call limit counts one lookup or confirmation. The caller has to pass what the
    stage has left.
  - The caller has to pass the unchanged result of
    [`inspectHostBudget`](../orchestration/preflight.ts) for its limits. The host does
    not recompute it.
  - Stage and gaps of a saved record are only as trustworthy as its storage. Policy
    checks actor, project, action and alias. A lookup records the stage as its caller
    states it, so the caller has to pass the stage of its own scope.

### Inspecting a change

The [inspection](../runtime/change-inspection.ts) turns a pull request or a commit into one
record that a [shared gate](../evaluation/change-gate.ts) can judge. Only
[one adapter file](../runtime/github-changes.ts) knows GitHub's routes and spellings. No
production workflow calls either of them yet.

- **Identity.** Every read runs behind the lookup of
  [Binding a repository](#binding-a-repository) and shares its call limit. The host is
  asked for the change itself, for the tip of the target branch and for the merge that it
  prepared. The base commit that GitHub stores with a pull request can be old, so it is not
  used as the tip.
- **Evidence.** Files, reviews, discussions, comments, checks, commit statuses, runs and
  jobs each carry a citation and a coverage of their own: `complete`, `truncated`,
  `forbidden` or `unavailable`. A list counts as complete only after its last page, without
  a repeated ID and with the count that the host reports. Checks and jobs of every attempt
  stay, so a retry does not hide the failure before it.
- **Moving targets.** The list of files names no commit, so the change is read again right
  after it. If the head, the target branch or the time of the last update moved, the files are
  `truncated`, even if the head has returned. Once everything that the gate judges is read, the
  change, checks, statuses and runs are read once more. `comparedAt` records the time directly
  before this second look, and a check or run that moves after it is not noticed. The
  discussions follow until 40 seconds after the start of the collection, and one more read of
  the change confirms them. A new head empties every part. A new target branch or tip empties
  the files and the workflow files and removes the origin. Another prepared merge empties only
  the workflow files. After a change of the target branch the record names no target, and the
  gate judges nothing. A new attempt or conclusion empties checks, runs and jobs. An edited
  discussion lowers its coverage. No list is collected a third time.
- **Workflow files and origin.** For a change the record has two more parts. `workflows` holds
  the content identifier of each workflow file that a listed run used, at the head, at the
  target tip and at the prepared merge if it is known. `origin` holds what ties a run to the
  change: its number, its source branch, the time it was opened, the last change of its target
  branch and the other changes with the same head. It is read only if a run can have tested
  another commit than the listed one, and it is absent if one of its reads fails.
- **Gate.** A project declares the candidate (`head`, `merge` or one merge group), and each
  required check with its app or account, its name and optionally its workflow and event. A
  result counts only for the exact commit. Checks, runs and jobs must be complete for every
  required check run, and the files too if it names a workflow. A requirement without a
  workflow accepts only checks that no run produced. A check of GitHub Actions whose run is
  not listed leaves the evidence incomplete. Every run of a named workflow has to supply its
  check in the newest attempt, also a run that has just started. Anything missing, pending,
  skipped, contradictory or not completely read gives `inconclusive`, never a pass. A policy
  without checks gives `missing`.
- **Reasons of the workflow and the run.** `workflowDiffers` means that two commits of the
  candidate have different versions of the required workflow file, or that only one has it. A
  success is `contradictory` if its job completed with another conclusion, and `wrongWorkflow`
  if a named workflow has to supply it but the check names no run. A run that can have tested
  another commit, such as one of `pull_request`, counts for a change only with a proven origin:
  - `runOriginUnknown`: the origin of the change or of the run is not known.
  - `otherChange`: the run is older than the change or has another source branch, or another
    change has the same head.
  - `targetChanged`: the run is not newer than the last change of the target branch. A rerun
    keeps the creation time of its run, so it does not help.

  Runs with one of the last two reasons are ignored if a run without any of the three supplies
  the check. A run of unknown origin is never ignored.
- **Caveats.** They name known limits of the counted evidence and do not change the status.
  `testedCommitUnknown` means that a run is not known to have tested the listed commit.
  `workflowUnverified` stays until a complete record shows the same file of the required
  workflow at the head, at the target tip and at the prepared merge if it is known.
  `producerUnproven` means that a commit status does not prove who produced it.
- **Producers.** A check names its app. A commit status names only an account, and whoever holds
  its credential can write one. The account proves its producer only if one producer alone holds
  the credential. No host confirms that, so the policy promises it with `exclusiveCreator`. The
  promise does not count for a status that the record marks with `sharedCreator`. The GitHub
  adapter sets this mark for `github-actions[bot]`, because the workflows of every repository
  share this account. It recognizes no other shared account.
- **Logs.** The logs of at most five failed jobs are read last, up to 10 MiB each, and shortened
  to 200 lines and 16 KiB around the lines that report an error. The download follows one
  redirect to the storage without the token. No log starts later than 50 seconds after the
  collection, so the lists are never lost to a slow log. The gate never reads a log.
- **Waiting.** The [observation](../runtime/change-observation.ts) is a record that the caller
  stores between polls. It is bound to one head, one target branch, one deadline and 60 polls,
  and it counts the requests of its polls. The policy, the awaited subject and two limits come
  from the rules of the caller and never from the record. `waitLimit` limits how far the
  deadline and the next poll can lie after the start of a step. `callLimit` limits the requests
  of all polls together.

  A record about another repository, change, head or target branch is refused before any
  request. A step checks the access before its sleep and after it, also without a request. Each
  poll and each release of a stored record then verifies the identity again. If the host gives
  no answer or the requests run out, a step can return the earlier inspection unconfirmed, so a
  caller shows it only after a release. Only an inspection of the same step can pass. A step
  without a poll left has no result, whatever the record contains, and one without a request
  left sends none.
- **Text from outside.** [Sources](../memory/change-source.ts) made from an inspection are
  quoted data without authority. They cannot give an instruction or a right. Known forms of
  credentials are replaced in reviews, discussions and comments before they enter the
  inspection, as in logs. Each of these texts is then limited to 16 KiB, and all of them share
  256 KiB in the order reviews, discussions and comments. A cut text makes its part `truncated`
  with the reason `limit`, but no entry disappears. The digest of a citation covers the original
  text. If that text hides a known credential, the digest needs a secret key, so that nobody can
  confirm a guess with it.
- **Limits.**
  - GitHub does not say which commit a run of `pull_request` checked out. Such a run usually
    tests a merge, but its check names the head. The origin excludes another change and an
    earlier target branch, but the merge can still contain an earlier tip of the same branch.
    The gate counts the run for the head if the project names this event, and adds the caveat
    `testedCommitUnknown`. A project that needs proof of the tested merge has to select `merge`.
  - The files show what the change edits since it left the target commit that the change names.
    That commit can be older than the target tip, so they cannot show that a head behind its
    target still has an older workflow file. Only the comparison of the workflow files does.
  - GitHub lists at most 3,000 files of a change. A list of that size counts as incomplete.
  - A commit without a change has no list of files, no workflow files and no origin, and the
    same holds for a merge group. A check of a named workflow therefore has the caveat
    `workflowUnverified`, and the origin of its run is not judged. The gate also does not prove
    that the commit belongs to the target repository, because GitHub serves commits of forks
    there too.
  - Whoever can alter a stored wait can lower its counts and move its deadline, which renews the
    wait. Each step still keeps to the limits of the rules. The requests of a step that fails,
    and those that verify the target after the last poll, are not counted.
  - Jobs of one workflow should have different names. The gate counts equal names of earlier
    attempts, but it cannot know a job that has not been created yet.
  - GitHub's REST interface does not tell whether a discussion is resolved. The record says
    unknown.
  - The redaction knows common forms of credentials. A secret in another form can stay in an
    excerpt, so the record needs the same protection as the log itself.
  - Logs of GitHub Enterprise Server can lie on another storage. Such a redirect is refused,
    and the excerpt is `unavailable`.
  - Access is checked before and after each request. If it ends right after the first check,
    that one request can still leave, but its answer is discarded.
  - Only the file of the required workflow is compared with the target. Scripts, local actions
    and reusable workflows that it calls are not.
  - The fork itself is not read. Its files come from the target repository.
    A change whose fork was deleted is refused, because its source cannot be identified.
  - Rules of the host such as branch protection are not read. The declared policy is the only
    source of required checks.

## Flat modules

Keep the existing directories at the repository root. They are functional
modules, not separate published packages. This supersedes the former
six-package layout.

| Module | Owns |
| --- | --- |
| [core](../core/README.md) | Shared domain schemas, identifiers, commands, events and pure state transitions |
| [orchestration](../orchestration/README.md) | Planning coordination, scheduling, stage progression, retries and reconciliation |
| [runtime](../runtime/README.md) | Execution services, the OpenCode and Claude Code adapters, the repository lookup, the inspection of changes and proposed Git hosting operations |
| [state](../state/README.md) | Storage service contract and durable domain/recovery records |
| [memory](../memory/README.md) | Reusable knowledge, provenance and cross-session context |
| [policies](../policies/README.md) | Permission decisions, resource limits and approval rules |
| [workspace](../workspace/README.md) | Workspace service contract, Git worktrees, verified ref updates and artifact references |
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
- Bun 1.5.0 for the Tessera process, package management and repository scripts,
  with `@effect/platform-node` 4.2.1 for Node-compatible APIs.
- TypeScript 7.0.2 with `noEmit`, `erasableSyntaxOnly` and `.ts` imports.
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

The stack smoke check covers basic interoperability. Consult the
[verification reports](reports.json) for the routes, revisions and recovery
scenarios actually tested.
