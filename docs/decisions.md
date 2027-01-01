# Decisions and open questions

Updated: 2027-01-01.

## Product direction

Tessera is the platform. A harness defines a task and its acceptance criteria;
an orchestrator coordinates execution. The OpenCode plugin and Tessera CLI
are clients. Orca can host the CLI.

The [platform specifications](specs/manifest.json) record the requirements and
design alternatives by topic. The following constraints guide the implementation:

- Prioritize [context continuity](specs/context.json) across compaction,
  restarts and handoffs. Missing mandatory inputs must be visible.
- Support private developer settings across projects and per project. Target
  the OpenCode plugin and the CLI in Orca for the same execution and context.
- Let developers define multiple [workspace profiles](specs/configuration.json)
  for the same project. They choose the orchestrator, stages and evidence by
  the nature of the work. The orchestrator neither estimates difficulty nor
  switches profiles during execution.
- Support research, experiments, benchmarks, statistics and evaluation as
  composable harnesses. A verified report, measurement set or comparison
  can satisfy a task without a code change.
- Compose standalone and nested engineering harnesses. Keep orchestration,
  model reasoning, deterministic tools and acceptance decisions distinct.
- Configure component dependencies and resource paths per project. Combine
  shared skills with technology, role and project-specific skills.
- Store project specifications as versioned JSON in Git and provide keyed
  access through tools. A JSONB knowledge index must be rebuildable.
- Place managed worktrees inside the project. Persist execution statuses,
  including completed tasks, in a hidden project directory excluded through
  `.gitignore`. Keep execution history out of versioned task definitions.

Exact field names, example paths, profiles and lifecycle states in the JSON
documents are proposals. They do not change this checkout's working practices.

## Accepted

| Decision | Consequence |
| --- | --- |
| Keep the existing 13 flat functional modules | Contracts and implementations live in their owning module; the former six-package plan is superseded |
| Compose the harness as a modular monolith | A folder is not a process or deployment unit |
| Separate pure domain decisions from I/O | Core remains pure; orchestration coordinates capabilities |
| Use TypeScript and Effect | Schema, Context.Service and Layer are the common modeling and composition tools |
| Use [lean-ctx for repository context](specs/context.json) | The Effect context engine owns completeness and recovery; retrieval providers are replaceable |
| Enforce [capability-based access](specs/security.json) | An Effect policy engine combines role grants and contextual restrictions. Deny by default, check each operation, retain approval and audit history and resolve secrets by reference |
| Use [modular JSONC configuration](specs/configuration.json) | Parse with jsonc-parser, validate with Effect Schema, generate JSON Schema and expose a TypeScript SDK for trusted extensions |
| Negotiate [runtime capabilities](specs/runtime.json) | Bind independent agent adapters by stage. Verify required controls before execution; ACP and native execution are later candidates |
| [Bind each capability independently](architecture.md#capability-contracts) | Register typed adapters in the owning modules and compose them at startup. Adding a provider of an existing operation preserves workflow, policy, recovery and evidence contracts. A client or workspace choice cannot silently select an executor or browser. |
| Apply the [capability contracts to Git hosting](git-hosting.md) | Share operations across GitHub and GitLab. Bind local Git, inspection, remote writes and event intake separately. Each action needs its own authority. The delivery routes remain proposals. |
| Expose a [common client API](specs/api.json) | Effect HTTP API and OpenAPI, SSE with PostgreSQL replay, Effect CLI and an MCP server adapter share application operations |
| Start with OpenCode as the execution runtime | The OpenCode service can execute work started from the plugin or the CLI, including in Orca |
| Coordinate task sessions and worktrees outside OpenCode | OpenCode owns execution inside its sessions |
| Establish a sequential workflow first | Recovery and verification are baseline concerns; DAG scheduling comes later |
| Keep architecture in product documentation | Contributor instructions link here instead of describing the file structure |
| Install the server stack from design v0.1 locally | Bun 1.5.0 hosts the harness, installs packages and runs scripts; PostgreSQL runs in Docker Compose. See [Bun as the only runtime](#bun-as-the-only-runtime) |
| Use PostgreSQL with Effect SQL | `@effect/sql-pg` owns database access; domain schemas and migrations remain to be designed |
| Use DBOS for durable execution | DBOS runs in the Tessera process; recovery, retry and cancellation integration still require a PoC |
| Use Effect tracing with OpenTelemetry | Compatible SDK packages are pinned; telemetry destination and retention remain open |
| Use OpenCode-owned project MCP for agent research | Native connections stay in `opencode.jsonc`; `tessera.jsonc` selects sources and capabilities; research results feed memory context assembly |

These are design decisions, not a list of implemented features.

## Open

| Question | Current position | Evidence or decision needed |
| --- | --- | --- |
| How are private settings and local state isolated? | Git ignores local files but does not control access | Define developer identity, trusted roots, executable grants and support for shared checkouts |
| How do upgrades affect in-flight work? | Recovery needs the original workflow, schemas and evidence | Prove compatible migration or stop with an explicit incompatibility; define backup and restore checks |
| How portable must project state be? | [Local status files](specs/progress.json) are required; a PostgreSQL-backed read projection is proposed | Decide whether to support rebuilding a new installation from a portable export; prove recovery of snapshots, artifacts and session ownership |
| How are changes retained and integrated? | [Managed worktrees](specs/workspaces.json) live inside the project | Choose branch, snapshot and cleanup policies; verify preservation of user edits and revalidation on target changes |
| How will remote deployment work? | The first server deployment is local to the developer's computer | Remote access, repository placement, authentication and expected load |
| When would a state machine library help? | Retain explicit pure transitions. The [sequential replay probe](experiments/transition-replay.mjs) matched outcomes with Effect Machine but still needed explicit identity, ordering and approval checks. | Reconsider if nested stages simplify without losing rejection reasons or replay determinism. |
| How will DBOS integrate with Effect and domain state? | Retain DBOS. Both engines replayed the unfinished step in the [crash probe](execution.md#infrastructure-experiments); application lookup prevented duplicate dispatch. | Prove provider-specific reconciliation and in-flight version compatibility before rollout. |
| Where will telemetry be retained? | The smoke check verifies an in-memory trace export | Export destination, retention and operational requirements |
| How long may captured issue text stay? | Tessera keeps the text of a run until an authorized person [removes it](../api/README.md#remove-the-captured-text) with a reason | Retention period, automatic removal and the treatment of backups |
| What does the OpenCode API guarantee? | [2.5.1 probe](#opencode-remote-capabilities) supports reattachment with a known session ID | Verify provider termination and recovery after a lost create response |
| What are the exact domain and API schemas? | Interfaces and local transport options are selected | Specify lifecycles, wire schemas, authentication, cursor retention and compatibility rules |
| What requires approval or sandboxing? | Policy and workspace responsibilities are separated | Threat model, allowed capabilities and required enforcement |
| Which budgets are hard limits? | Observed usage is not an enforcement mechanism | Supported executor/provider controls and explicit limit semantics |
| How are project MCP settings applied to worktrees? | Ownership and research flow are accepted in [Project MCP and agent context](mcp.md) | Define configuration and evidence schemas; prove activation, account isolation, permissions and recovery on a pinned service build with the remote `@opencode/client` |
| How should GitLab pipeline control be dispatched? | [CI inspection and control](specs/mcp.json) have different permissions; control is proposed. The [measured GitLab routes](#gitlab-pipeline-controls) for create, retry and cancel stay disabled. | Prove action-level enforcement, revision checks and reconciliation of ambiguous outcomes |
| Which [host operations](specs/git-hosting.json) can an installation enable? | Read access, a head SHA guard and a signed notification each provide limited guarantees. Of the measured [GitHub Actions controls](#github-actions-controls) only [one start](#adopted-start) in a disposable repository is adopted, one [merge](#adopted-merge) into synthetic branches of a disposable fork, and one [webhook ingress](#webhook-ingress) that is off by default. None of the measured [GitLab pipeline controls](#gitlab-pipeline-controls) is adopted. | Prove provider-specific checks, account scope, recovery and event delivery. Record an explicit adoption decision before enabling each write route or external receiver. |

The local installation and its verification limits are described in
[Local server stack](development.md).

## OpenCode remote capabilities

Run `bun docs/experiments/opencode-probe.mjs` with OpenCode 2.5.1
and `@opencode/client` 2.5.1. The [probe](experiments/opencode-probe.mjs)
starts an authenticated loopback server with a temporary home and workspace.
The model endpoint is a local fixture that holds its HTTP response open.

| Capability | Observed | Limit |
| --- | --- | --- |
| Create and dispatch | The server issued a session ID and accepted one prompt. | Losing the create response was not tested. |
| Lost prompt reply | After HTTP success the transport discarded the response. A fresh client found one user message with execution, attempt and operation metadata. | Persist the session ID first. Metadata aids lookup, not deduplication. Block ambiguous outcomes. |
| Reconnect and observe | Session lookup and active status showed the same running session. History returned user, assistant and idle on separate pages. | Set order only on the first request. No restart or gap-free event delivery guarantee. |
| Interrupt | The server acknowledged interruption, the fixture connection closed, running status cleared and the final idle outcome was interrupted. | This does not confirm termination of external tools or remote model work. Missing signals leave the outcome unknown. |
| History-only adapter | A local capability check accepted loading and rejected a route requiring confirmed cancellation. | Reject before dispatch and recheck on resume. This is a policy fixture, not a second live backend. |

## GitHub Actions controls

**Re-run, cancellation and the dispatch of an exact commit stay disabled. On 2026-12-25
the owner adopted one [start](#adopted-start) in a disposable repository, and no
other.** No measured endpoint has a field for the expected commit or the approved
attempt. After a lost answer to a dispatch, a search cannot safely tell which run
belongs to the request.

### Environment and bounds

- The probes ran on 2026-12-24 on github.com with REST API version `2022-11-28`. The
  response header `x-github-api-version-selected` confirmed the version.
- They used one disposable private repository of an account of type User, repository ID
  `1509542945`. It will be deleted, so this section names no run IDs.
- The workflow files are from commit `d16847a`: `inert.yml` (workflow ID `466375730`,
  blob `613dbd2`), `sender.yml` (`466375764`, `3190a80`) and `reader.yml` (`466375807`,
  `b7ccfd0`).
- `inert.yml` takes two trusted inputs. `operation` is a synthetic ID that the file shows
  in `run-name`. `mode` is `pass`, `fail-once` or `slow`.
- A job of `sender.yml` sent the probes with its own `GITHUB_TOKEN`, which had only
  `actions: write` for this repository. The verdicts hold for this token. A token with
  only `actions: read` got `403` for a dispatch, and no run appeared.
- The owner's account prepared files and branches, started the runs for the re-run and
  cancellation probes and read the results.
- Actions was limited to local workflows, and the default workflow token was read only.
  There were no secrets, deployments or paid minutes. Every job had a time limit. The
  probes used 43 of at most 58 job runs.

### Capability table

A is the approved commit `d16847a`. B is the commit `dc29050`, to which the branch moved
after the last check.

| Route | What the request can fix | Observed | Verdict |
| --- | --- | --- | --- |
| Dispatch for a branch that may move | The branch name and the inputs | GitHub accepted the dispatch with `200` after the move. The run used the commit and the workflow file of B. With `return_run_details: true` the answer names the run ID. Without this field it is `204` with an empty body. | Supported for an authorized moving branch, if the caller asks for the run details and then compares the commit of the run. |
| Dispatch for an exact commit | Nothing, because `ref` is the only field for a revision | The SHA of A as `ref` got `422 No ref found`, and nothing started. | Unsupported for an exact commit. |
| Finding the run after a lost answer | An operation ID as an input, which the workflow file has to show in the title | The answers to dispatches X and Y were discarded. A search by title found one run for each, and none for Z, which was never sent. GitHub accepted X a second time. The search then returned two runs with the same commit, actor and inputs. | Unsupported as deduplication. Unsupported as proof that a request had no effect. |
| Re-run of all jobs | The run ID | The answer was `201 {}`. Every job ran again on commit A, also those that had passed, although the branch had moved. | Supported for the original commit of the run. Unsupported for an approved attempt. |
| Re-run of the failed jobs | The run ID | The answer was `201 {}`. Both failed jobs and the job that depends on one of them ran again, on commit A and with its workflow file. The same request one second later got `403 This workflow is already running`. | Supported for the original commit and workflow file of the run. Unsupported for an approved attempt. |
| Re-run of one job | The job ID, which belongs to one attempt | The answer was `201 {}`. The job and its dependent job ran again. The other failed job did not, and the run stayed `failure`. In another run a job ID of attempt 1 got `403` after attempt 2 had ended, and nothing ran. | Supported for a job of the current attempt, together with its dependent job. Inconclusive as a guard for the approved attempt. |
| Cancellation | The run ID | The answer was `202 {}`. The run stayed `in_progress` for about 30 more seconds. A step with `if: always()` ran to its end before the run became `completed` with `cancelled`. After that the same request got `409`. A cancellation decided for attempt 1 cancelled attempt 2. | Supported as a request. Only the final state, read afterwards, proves the result. Unsupported for one attempt. |
| Forced cancellation | The run ID | The answer was `202 {}`. One second later the run was `completed` with `cancelled`. The jobs API still showed the sleeping step as `in_progress`, and the log was missing (`404`), also three minutes later. | Inconclusive for the end of the remote process. |
| Refusal before a send (policy) | The role, repository, tool profile, current grant and candidate | A local script used a transport that only counts. [`authorize`](../policies/access.ts) refused a reader role, another repository and a tool profile with an additional shell. [`currentDenial`](../policies/approval.ts) refused a grant reduced or withdrawn after the approval and a changed candidate, and `guard` refused a stored approval that was revoked. Each refusal sent nothing. The permitted controls sent exactly once. | Supported for the decisions of these functions in a script. Inconclusive for a product route, because none existed on that day. |

### Unresolved races and limits

- A branch can move between the last check and the dispatch. The comparison afterwards
  detects a run on the wrong commit, but that run has already started.
- The operation ID is a label of the workflow file, not an idempotency key. The file of B
  had another `run-name`, and its run no longer showed the ID. A run with the ID is only
  a candidate, and an empty search proves nothing. The operation stays uncertain and is
  not sent again.
- A re-run of all jobs or of the failed jobs does not name the approved attempt, so
  another attempt can come first. GitHub refused a second re-run of the failed jobs
  while the run was active. The other routes were not probed for this, and it narrows
  the race without closing it. The answer names neither the new attempt nor its jobs.
- After a partial re-run GitHub lists the other jobs under new job IDs and with the new
  `run_attempt`, but with their old times and logs. The `run_attempt` of a job does not
  prove that the job ran in that attempt.
- After the re-run of the failed jobs `actor` still named the account that started the
  run. The sender of the re-run appeared in `triggering_actor`.
- Cleanup steps still act after an accepted cancellation. After a forced one the state of
  the run does not show that the process on the runner stopped, and its log is lost.
- The action `execution.start` does not tell dispatch, re-run and cancellation apart. The
  later actions `ci.run`, `ci.retry` and `ci.cancel` do.
- [Host operations](../orchestration/host-operation.ts) store a write before it is sent
  and repeat an uncertain one only if a second effect is impossible. Only the start of a
  workflow has an adapter for them.
- The script had the rule that an exact commit cannot go through an endpoint that only
  takes a ref. It sent nothing for an exact commit and once for an authorized branch.
  [startCi](../orchestration/README.md#github-actions) keeps the same rule.
- The script left no audit record of a refusal, because no product route existed on that
  day. There is also no role `researcher`. The role `reviewer` stood for it.
- Not measured: tags, GitHub Enterprise Server, organization policies, fine-grained
  tokens, GitHub Apps, environments with required reviewers, concurrency groups,
  self-hosted runners, reusable workflows, runs older than 30 days, and the delay until a
  new run appears in the search under load.

### Evidence required for adoption

Each route needs its own [adoption decision](specs/git-hosting.json). These observations
would change a verdict:

1. Dispatch, re-run and cancellation each have a separate action in the access scope. A
   grant for one of them is refused for the others, and nothing is sent.
2. An adapter for host operations asks for the run details and checks the commit before
   the result counts. In a repeated probe with a moved branch, the run on B does not count
   as a result for A.
3. A rule covers every uncertain dispatch. After a lost answer and a restart the
   operation stays uncertain and no second run appears. Neither a matching title nor an
   empty search settles it.
4. The adapter reads the attempt directly before and after a re-run or a cancellation. If
   another attempt starts in between, the operation reports it and does not count it as
   the approved one.
5. For an exact commit or one attempt, GitHub itself enforces the condition. A request
   with an outdated commit or attempt is refused and has no effect. The checks in items 2
   and 4 only detect a mismatch, so they do not replace this.
6. For a forced cancellation, a signal from the process that does not depend on the state
   of the run shows that the process stopped.
7. The denied requests of the script go through the product route. Each one sends nothing
   and leaves an audit record.
8. The same probes give the same results with the token type of the installation.

### Adopted start

On 2026-12-25 the owner allowed the action `ci.run` for the live checks of
[startCi](../orchestration/README.md#github-actions). The decision covers only this
target:

| Part | Value |
| --- | --- |
| Repository | ID `1509542945` on github.com, the disposable one of the probes, through the owner's account |
| Workflow | `inert.yml` with the ID `466375730` and the SHA-256 digest `f259a5c91bdb852bf06ff9ffbe4493a54349df0cf76f2cb49d0ac91e568e20d8` |
| Branch | One synthetic branch, which the check creates and removes |
| Inputs | `operation` is an identifier. `mode` is `pass` or `fail-once`. |
| End | The deletion of the repository |

No installation has a recorded decision, so every start there is refused as `notAdopted`.
Another repository, workflow, definition, branch or account needs a decision of its own.

The live check ran on 2026-12-25 with REST API version `2022-11-28`. It meets the required
evidence for a start as follows:

- **Item 1:** the three actions are separate in the access scope and in the approval, and
  tests refuse an approval of one for another. In the live check a re-run and a
  cancellation were refused as `attemptUnbound`, and nothing was sent.
- **Item 2:** a branch moved between the last check and the start. The run used the new
  commit, and its gate was `mismatch`.
- **Item 3:** the answer to one start was discarded. The operation stayed `uncertain`. The
  same call after a restart sent nothing, and one run existed.
- **Item 5:** not met, because GitHub does not enforce a commit. So a start for an exact
  commit is refused as `exactCommit`. The adopted start is for a branch that may move.
- **Item 7:** each refusal sent nothing. Tests show the audit records, also for the local
  API and the CLI.
- **Item 8:** the check used a classic personal access token. An installation with
  another token type has to repeat it.

Items 4 and 6 concern only a re-run and a cancellation. They are not met.

## GitLab pipeline controls

**Not adopted on 2027-01-01: creating, retrying and canceling GitLab pipelines stay
disabled.** The
[fields of a create](https://docs.gitlab.com/api/pipelines/#create-a-new-pipeline) hold
no expected commit, and GitLab does not number the attempts of a pipeline. After a lost
answer, no measured field ties a retry or a cancellation to its request. For a create,
one trial read back a random value that the request had sent in `variables`, but the
product does not send this field.
[G-15](https://github.com/oberemokis/tessera/issues/85) builds the adapter,
[G-20](https://github.com/oberemokis/tessera/issues/95) is the release gate, and only
the owner adopts a route.

### GitLab environment and bounds

- The probes ran on 2027-01-01 on GitLab.com, version `19.8.0-pre`. GitLab.com was updated
  between them: the revision was `ffdbd183a14b` before the first probe and `04e08e6f958`
  at the last one.
- They used one private synthetic project with shared runners. It will be deleted, so
  this section names no pipeline or job IDs.
- All requests used one account with the role Owner. Apart from those with a trigger
  token, they used its personal token with 14 scopes, among them `api`. They cannot show
  which of several people started a pipeline. The personal token may also write
  branches, tags, triggers and variables, and it
  [reaches every project of its account](https://docs.gitlab.com/security/tokens/access_token_scopes/).
  So with this token only Tessera could separate the three actions.
- Developers may send variables with a create
  (`ci_pipeline_variables_minimum_override_role` is `developer`). Automatic cancellation
  of redundant pipelines is on.
- The pipeline file declares `operation` (a pattern), `mode` (three options) and the name
  of the pipeline, made from `operation`. Its jobs change nothing. Some print their commit,
  some sleep, one fails until a project variable changes, and one always fails but is
  allowed to.
- A few trials show what can happen. They show no frequency and no guarantee. Unless the
  text gives a count, a result may rest on one trial. All probes together used 60 short
  job runs, the agreed maximum.
- The route probe is the product's orchestration with a throwaway adapter. It ran
  [startCi and readCi](../orchestration/ci-control.ts) and
  [deliverWrite](../orchestration/host-delivery.ts) against GitLab with PostgreSQL. The
  wire format, the enabling decision and the job actions existed only in the probe.
- The route probe ran three times. The first run stopped when `readCi` refused the
  Tessera run that held the job retry. The second one repeated the job retry, ran the
  steps after it and failed after its last request, while it printed a summary. The
  third one added a retry outside of the product, a late loss of the role for a create
  and a cancellation, lost answers to a cancellation and to one more create, and the
  audit records.
- The product has no GitLab adapter for control. Without a recorded decision, its
  [support list](../policies/ci-control.ts) shows every action as `notAdopted`.
- Every branch, tag, variable and trigger of the probes was removed. A last listing
  showed no branch and no variable of a probe.

### GitLab capability table

| Route | What the request can fix | Observed | Verdict |
| --- | --- | --- | --- |
| Create a pipeline by branch | The branch name, the inputs and `variables`. No documented field fixes the project variables. | The answer `201` names the pipeline and its commit. When the branch moved after the last look, the pipeline ran the new commit. The same request sent again started a second pipeline. A random value in `variables` could be read back. A commit ID as `ref` got `400 Reference not found`. | Supported only for starting from an authorized moving branch, if the caller checks the returned commit. Unsupported for an exact commit, for unchanged project variables (not tried), as deduplication, and as proof that a later success belongs to the approved attempt (see the [races](#gitlab-races-and-limits)). |
| Create a pipeline by tag | The tag name and the inputs | The tag was deleted and made again at another commit. The same name then ran that commit. | Unsupported for an exact commit. |
| Retry one job | The job ID | The answer `201` names a new job in the same pipeline, on the commit of that pipeline. A later request for the old ID got `403`. Two of three overlapping pairs made two successors each. After a change of a project variable, the retried job succeeded on the same commit, and the job that depends on it ran. | Supported for keeping the commit and for naming the old and the new job. A success can also start the jobs that depend on it. Unsupported as a guarantee of at most one successor or of unchanged project variables. Not safe after a lost answer. |
| Retry a pipeline | The pipeline ID | The answer `201` names the same pipeline and no attempt. Every failed job got a new job, including one that is allowed to fail. A request decided for the first attempt started a third one after the second had failed. | Unsupported for a selected attempt. |
| Cancel one job | The job ID | The answer `201` showed `canceling`. The job became `canceled` about 65 to 75 seconds after the request in three cases of a running job. A sibling job ran to its end. A request for the old ID of a retried job left the new job running. A repeated request and one for a finished job also got `201`. | Supported for reaching only the named job. Jobs that depend on it were not measured. Unsupported as a confirmation that the process stopped. Unsupported as proof that this request did something. |
| Cancel a pipeline | The pipeline ID | For a running pipeline the answer was `200`, and it became `canceled` with its job. A request decided for the first attempt canceled the retried job. For a successful pipeline the answer was also `200`, and it stayed `success`. | Supported as a request. Unsupported for a selected attempt and as a confirmation that a process stopped. |
| Force the cancellation of a running job | The job ID and `force` | The answer was `201`, and the job stayed `running` for the 28 seconds of the observation. Its end was not read. | Inconclusive for the end of the process. GitLab [documents](https://docs.gitlab.com/api/jobs/#cancel-a-job) `force` only for a job that is `canceling`, which was not tried. |
| Pipeline trigger token | The branch name and the inputs | It started a pipeline with `source: trigger` under the account of the probes. There was only one account, so it is unknown whether `user` names who used the token. A retry and a cancellation got `401`, so here GitLab itself separated the actions. | Unsupported for a retry and a cancellation. Inconclusive as a better guarantee for a create, because only one was sent. |

This table shows what identifies the effect of each request:

| Route | Pipeline or job | Selected attempt | Returned revision | Correlation after a lost answer |
| --- | --- | --- | --- | --- |
| Create a pipeline | A new pipeline with `id` and `iid` | None, because each request makes a new pipeline | `sha`, where the branch or tag stood when GitLab handled the request | Inconclusive. A random value in `variables` was read back in one trial, and the product does not send it (see the [races](#gitlab-races-and-limits)). A search by name can find a candidate, but the name proves no origin. |
| Retry one job | The old job in the request, the new one in the answer | The old job ID, without protection against overlapping requests | The commit of the pipeline, also after the branch moved | Not safe. The new job is in the list at once, but no field of it names the operation or the predecessor. |
| Retry a pipeline | The same pipeline with new jobs for the failed ones. A skipped job that depends on them keeps its ID. | None | The commit of the pipeline | Not safe. No field of a job names the operation. |
| Cancel one job | The named job. Jobs that depend on it were not measured. | The job ID, but only for a job that was itself retried, because its successor has another ID. A skipped dependent job keeps its ID and can run later. | The commit of the pipeline | Not safe. There was only one account, so it is unknown whether `user` names who canceled. No field names the operation. |
| Cancel a pipeline | Whatever runs in the pipeline now | None | The commit of the pipeline | Not safe, for the same reason. |

**Creating a pipeline stays disabled.** It is supported only for an authorized branch
that may move, together with a check of the returned commit. That check detects a wrong
commit after the start and does not prevent it. By then the jobs of that commit may have
run, with every variable and the job token that GitLab gives them. The check says
nothing about project variables that changed after the approval. GitLab accepts the same
request again and starts a second pipeline. So after a lost answer the same operation is
not sent again, and a person has to find out what happened. Nothing stops a new approval
of the same create, which starts a second pipeline. The pipeline keeps its ID and commit
when somebody retries a job in it, so an approved start that failed can later look like
a success.

The request can also carry `variables`, which change what the jobs do. An approved
[start of the product](../runtime/ci-control.ts) has no place for them. An adapter must
not send them unless the approval and its digest cover them.

**Retrying a job or a pipeline stays disabled.** A retried job keeps the commit of its
pipeline, and both jobs are named. But one job can get two successors, a retried job
reads the current project variables, and its success can start jobs that the approval
does not name. A retry of a pipeline selects no attempt, so a late request can start
another one.

**Canceling a job or a pipeline stays disabled.** A request for a job reached neither
its sibling nor the successor of a retried job. A dependent job keeps its ID while the
jobs before it are retried, so for such a job a late request can name a later round. The
ID of a pipeline reaches whatever runs now. The answer says that GitLab took the
request, not that it stopped anything. The final state has to be read later. Even
`canceled` is only a state that GitLab reports. It is no proof that a process on a
runner stopped.

A research run cannot start, retry or cancel a pipeline. Its session has
[one reader and no other tool](../runtime/research.test.ts), checked on OpenCode 2.5.1.
There is no role `researcher`. The role `reviewer` has only
[`repository.read`](../policies/access.ts). The role `implementer` may read and also
control pipelines, so the role would not stop a research run that has it. Its session
does, and without a recorded decision every action is refused as well.

### GitLab route probe

The product's orchestration gave these results with the throwaway adapter. What it leaves
open stands under the [races](#gitlab-races-and-limits).

- **Stored first:** an approved create is stored as `dispatched` before the request,
  with the action, the workflow, the commit and a digest of the branch and the inputs.
  The probe stored a job retry and a job cancellation the same way, with the action, the
  job, its pipeline, the commit and a digest of the request. One request leaves. The
  same call again sends nothing, also when a second process makes it later. By the code,
  a [second digest](../policies/host-write.ts) also covers the account and the request
  ID, which the approval names too. The audit has columns for the account, the approval
  and the operation. Their values were not compared.
- **A second process** with the same database reads the recorded pipeline and its end with
  `GET` requests only. No new pipeline appeared.
- **Exact commit:** refused as `exactCommit`, although the branch still points at it.
  Nothing is sent.
- **Moved branch:** a move before the last look is refused as `moved`, and nothing is sent.
  A move after the last look still starts one pipeline, at the new commit. A read shows the
  approved and the started commit, and the gate is `mismatch`.
- **Refused create:** a missing decision (`notAdopted`), another input (`inputs`), a role
  that may only read and the approval of another request (both `approval`) send nothing.
- **Retry and cancellation of a pipeline:** refused as `attemptUnbound`, also with a
  decision and an adapter without limits. The product has no route for them.
- **Approved job retry:** one request leaves, and the result names the new job and the
  commit. The same call and a second process send nothing.
- **Refused job action:** a retry and a cancellation with a role that may only read, a
  retry without the grant to read, a cancellation with the approval of a retry, and a
  retry for another commit send nothing. A denial for the role also
  [revokes the approval](../state/postgres-approvals.ts). The same retry stayed refused
  when the role returned.
- **Role lost late:** if the role ends after the operation is stored and before the last
  check of the authority, a create, a retry and a cancellation are `forbidden`. Nothing
  is sent, and the operation ends as `absent`. The same call stays refused after the
  role returns and sends nothing.
- **Approved job cancellation:** one request leaves, and the same call sends nothing. The
  result is `published` while the job is still `canceling`. It means that GitLab accepted
  the request. Only a later read shows the end.
- **Audit:** in the last run, each of five creates and two cancellations left records of
  its request, approval and dispatch, and of its end unless the answer was lost. A late
  loss of the role left a denial. A record of a dispatch is written before the last
  check, so it does not prove that a request left: two of the seven belong to operations
  that sent nothing and ended as `absent`. The records of a job retry were not read. The
  stored text did not contain the token.

### GitLab races and limits

Observed at GitLab:

- **Commit:** a field `sha` with forty zeros was accepted without a warning, and the
  pipeline ran the tip of the branch.
- **Names:** a branch and a tag of one name give `400 Ref is ambiguous`. The full name
  `refs/heads/…` resolves it.
- **Inputs:** a wrong, unknown or missing input gets `400` before anything runs.
- **Search:** in one case a search by pipeline name (`workflow:name`) found the pipeline
  of a lost answer at once. For an operation that was never sent, and for a part of a
  name, the search found none. A pipeline whose file fixed the name of a foreign
  operation was found under that name and not under its own. An empty search never
  proves that no pipeline exists.
- **Variables of a create:** one create sent a random value in `variables`. Its answer
  did not show the value, but the
  [variables of the pipeline](https://docs.gitlab.com/api/pipelines/#retrieve-pipeline-variables)
  did, about two seconds later and again after the end. The file of the branch set the
  same key to another value, and a create without the field showed no variables there.
  So in this trial, unlike a name, the value did not come from the file. Whoever knows
  the value can send it again, and a list without it does not prove that no pipeline
  exists. The job saw the value of the request and not that of the file. By the
  [documentation](https://docs.gitlab.com/ci/variables/#cicd-variable-precedence) such a
  variable also replaces a project variable of the same name.
- **Push:** one push of a branch whose file needs an input made a `failed` pipeline
  without jobs (`source: push`). The missing input is the likely cause. That pipeline
  stands beside the requested one of the same commit.
- **Overlapping retries of a job:** three times, two requests for one job went out at
  the same time. Once the answers were `201` and `403`, and the job got one successor.
  Twice both answers were `201`, and both successors ran. The
  [documentation of the job retry](https://docs.gitlab.com/api/jobs/#retry-a-job)
  promises no check against this.
- **Retries of a pipeline:** while the jobs of one retry ran, two more requests went out
  at the same time. Both got `201` and added no jobs. The
  [documentation](https://docs.gitlab.com/api/pipelines/#retry-jobs-in-a-pipeline) names
  `409 Conflict` for overlapping retries since GitLab 19.6. No failed job was left to
  retry then, so this does not test the documented lock. The old ID of a job also gets
  `403` when a retry of the pipeline, and not of the job, made its successor.
- **State after a retry:** the answer to a retry of a failed pipeline still showed
  `failed`, the end of the earlier attempt. A successful pipeline went back to `running`
  after a retry of one of its jobs, and again after a retry of the pipeline. So the
  answer does not tell how the new attempt ends, and an end that was read once can
  change.
- **Dependent jobs:** after a successful retry GitLab continued with the dependent job.
  That job had been `skipped` and kept its ID through each round. A retry of a job that
  had already succeeded also got `201`, but did not run the finished dependent job
  again.
- **Canceled job:** it can be retried too, and the retry makes a new job.
- **Time to cancel:** it was about 65 to 75 seconds after the request in five cases,
  three through the job and two through its pipeline. In the four cases with both times,
  the job ended about 79 or 139 seconds after its start. So the time may depend on when
  the request comes. The pipeline file gives the `after_script` 15 seconds. In the two
  cases whose log was read, it ran to its end and the main script did not reach its last
  line. These times are neither a minimum nor a maximum. One job that had just started
  was canceled within about a second. The pipeline shows `canceling` only after its
  other jobs have ended.

Left open by the product's orchestration:

- **Lost answer:** the call for a create, a job retry or a job cancellation answers
  `uncertain`. A repeat and a second process send nothing. Each request had taken
  effect, and the record does not know it: for a create `readCi` shows `dispatched`, no
  pipeline and the gate `inconclusive`. Not sending again protects only the same
  operation: the same create under a new approval was sent and started a second
  pipeline.
- **Second approval for a retried job:** refused as `moved`, because the probe looks for a
  successor first. The product uses this word for a branch, and the probe reused it for a
  job that has a successor. The look and the request are two steps, so the race stays open.
- **Unreadable effects:** `readCi` refuses every CI operation of a run as damaged if one of
  them is a job retry or a job cancellation with a stored effect, because it knows only the
  effect of a start. Only the retry was tried.
- **Unseen retry:** GitLab does not number the attempts of a pipeline, so the adapter of
  the probe always reported attempt `1`, and the attempt check of the gate had nothing
  to compare. A failed job was retried outside of the product after a project variable
  had changed. The gate of the same operation went from `failed` to `eligible`, also in
  a second process, and nobody had approved the retry.

Not measured:

- **Only documented:** `429` for each retry and for the cancellation of a
  [job](https://docs.gitlab.com/api/jobs/#cancel-a-job) and of a
  [pipeline](https://docs.gitlab.com/api/pipelines/#cancel-all-jobs-for-a-pipeline),
  with `Retry-After` for all but the
  [retry of a pipeline](https://docs.gitlab.com/api/pipelines/#retry-jobs-in-a-pipeline),
  `force` for a job that is `canceling`, `job_inputs` for the
  [retry of a job](https://docs.gitlab.com/api/jobs/#retry-a-job) (GitLab 18.10) and the
  endpoint for a
  [pipeline of a merge request](https://docs.gitlab.com/api/merge_requests/#create-merge-request-pipeline).
- **Not tried at GitLab:** other people and service accounts, access levels below Owner,
  protected branches and environments, `CI_JOB_TOKEN`, fine-grained tokens, downstream
  pipelines, self-managed installations, files included from other projects, a create
  after a project variable changed, a project that forbids `variables`, jobs that depend
  on a canceled job, a late cancellation of a dependent job after the jobs before it
  were retried, a cancellation while the runner is not reachable, an automatic
  cancellation during a request, and a lost answer to a retry or cancellation of a
  pipeline, which the product never sends.
- **Not tried in the product:** two processes that send the same approved operation at
  the same time, a process that ends between the stored operation and the answer, a role
  that ends after the last check, an approval or an adoption decision that is withdrawn
  after the operation is stored, and the [refusals](../policies/ci-control.ts)
  `definition`, `secrets` and `fork` with a GitLab project.

### Evidence required to enable GitLab controls

Before a route is enabled, each item that concerns it has to be met. Each route also
needs its own [adoption decision](specs/git-hosting.json).

1. **Create:** a field or a documented rule of GitLab binds the commit, or the owner
   decides that a check after the start is enough. That decision names the variables,
   tokens and other credentials that a started pipeline can reach, because the check
   comes after their use.
2. **Retry of a job:** a documented rule gives one job ID at most one successor, and
   overlapping requests confirm it. A field names the predecessor. The approval names
   the dependent jobs that a success can start, or the route refuses such a job.
3. **Retry or cancellation of a pipeline:** GitLab names the attempt and refuses a request
   for an earlier one.
4. **Cancellation:** a signal shows that the process ended, or a contract of the product
   separates "requested" from "ended".
5. **Product:** the product stores the effect of a job action, and `readCi` can read it.
   The gate detects a retry that nobody approved, or a result after such a retry does
   not count. While an operation is uncertain, a new approval for the same target and
   inputs is refused, or it names the open operation and a person settles that one
   first. A GitLab adapter passes against controlled servers. For each action, a denied,
   revoked or mismatched request through the product's own route sends nothing and
   leaves an audit record. The cases under "Not tried in the product" are shown too: a
   late withdrawal sends nothing, and two processes or a process that ends early cause
   at most one request.
6. **Account:** the same probes give the same results with a service account, with the
   access level, the token type and the smallest scopes that an installation would
   really use. A second account shows which fields name who started, retried or
   canceled.
7. **Lost answer:** settling one needs a value that GitLab records for this one request
   and that no other request, person or pipeline file can produce. For a create, a
   random value in `variables` is a candidate. The product would have to store it before
   the request and bind it to the approval, and probes with other accounts would have to
   show who can read or copy it. For a retry and a cancellation no candidate was
   measured. Until then a matching name, a matching value or an empty search settles
   nothing.
8. **Project variables:** for a create and a retry, Tessera compares the variables that
   the jobs read with those at the approval, or the owner accepts that they can change.

## GitHub merges

**One route is adopted: the ordinary [merge commit](#adopted-merge) into a branch whose
rules require an up-to-date base and that the account cannot bypass.** The merge request
of GitHub names the approved head, but it has no field for the base. Only a rule of the
branch can hold the base at the moment of the merge.

The probes ran on 2026-12-25 on github.com with REST API version `2022-11-28`, on
synthetic branches of a disposable public fork, repository ID `1511136049`.

| Situation | Answer of GitHub to the merge request |
| --- | --- |
| Draft, or a conflict | `405` with the reason as text |
| The required check is absent, pending or failed, an approval is missing or a discussion is open, under a ruleset | `405`, `Repository rule violations found` with the unmet rule |
| The head is not the named one | `409`, `Head branch was modified` |
| The base moved after a clean read, and the ruleset requires an up-to-date branch | `405`, and nothing was merged |
| The base moved after a clean read, and the ruleset accepts an outdated branch | `200`. The change was merged into a base that nobody had checked. |
| The account can bypass the ruleset | `200` without the required check and with an outdated head. The ruleset then reports `current_user_can_bypass: always`. |
| The change is already merged | `200` with the commit of the earlier merge. The answer therefore does not prove who merged. |
| A rule for a merge queue in this repository of a personal account | `422`, `Invalid rule 'merge_queue'`, when the rule is created |
| Classic protection instead of a ruleset | It refused a merge without the check, unless administrators were exempt. The list of the active rules of the branch stayed empty. |

A merge commit has two parents, the former tip of the base and the merged head, and its
files were those of the head. Its message keeps the line that names the operation.

### Adopted merge

On 2026-12-25 the owner allowed the action `change.merge` for the live checks of
[mergeChange](../orchestration/README.md#controlled-merges). The decision covers only this
target:

| Part | Value |
| --- | --- |
| Repository | ID `1511136049` on github.com, a disposable public fork, through the owner's account |
| Branches | Synthetic branches of the fork, which the check creates and removes. Never `main`. |
| Method | `merge`, which creates a merge commit |
| Rules | A ruleset of the target requires a pull request, the checks and an up-to-date branch, and the account cannot bypass it |
| End | The deletion of the fork |

No installation has a recorded decision, so every merge there is refused as `notAdopted`.
Another repository, branch, method or account needs a decision of its own.

These routes stay disabled, each with its reason:

- **Squash and rebase** are refused as `notAdopted`. They write new commits that do not
  have the approved head as a parent, so the commit on the target cannot prove which head
  was merged.
- **A direct move of the branch** is refused as `notAdopted`. It is a push and not a merge
  of the change, and its request has no condition for the reviews and the checks.
- **The merge queue** is refused as `queue`. It was not available here, and an accepted
  entry is no merge.
- **A branch without an active ruleset**, also one with classic protection, is refused as
  `targetUnpinned`, because the list of its rules does not show what holds the base.
- **An account that can bypass a rule** is refused as `bypass`.

The live check ran on the implementation commit `5450df3`. One approved change became a merge
commit of the approved tip and the approved head after one request, and the same call again,
also after a restart, sent nothing. A lost request stayed `uncertain`. A lost answer became
`published` only after a new read had found the commit with the ID of the operation. When
somebody else merged first, the receipt said `uncertain` with the reason `mergedElsewhere`,
although GitHub answers such a request with `200`.

GitHub does not tell Tessera whether a discussion is resolved. An open one passes the preview,
and GitHub refuses the merge request itself, which the receipt reports as `rejected`.

## Webhook ingress

On 2026-12-25 the owner adopted one path for the deliveries of a repository host:

| Part | Value |
| --- | --- |
| Receiver | [serveWebhooks](../api/webhook.ts) on `127.0.0.1`, a listener of its own beside the control API |
| Default | Off. No command and no setting of a project opens it. |
| Way to the receiver | For the live check only: the relay of the GitHub CLI, which opens an outgoing connection |
| Repository | ID `1509542945` on github.com, the disposable one of the probes, through the owner's account |
| Authentication | GitHub: `X-Hub-Signature-256` over the raw body |
| End | The deletion of the repository |

Not adopted: a public address, a general tunnel, a reverse proxy, forwarding to another
address and every GitLab route. [G-20](https://github.com/oberemokis/tessera/issues/95)
owns the live check of GitLab. Each of them needs a decision of its own.

The two topologies compare as follows:

- **A listener with a public address** receives every request of the network. It needs a
  name, a certificate and an exposed port, so a mistake in it is open to everybody.
- **A relay** connects outwards, so no port is open. It sees the content of each delivery,
  and it can hold back or repeat one. It cannot change one, because the receiver checks
  the signature itself and the relay does not know the key.

The live check ran on 2026-12-25 with REST API version `2022-11-28` on one temporary
webhook. It showed:

- **Signature:** the relay delivered the bytes unchanged, and each signature matched them.
  A changed bit, another key and a revoked subscription were refused.
- **Rotation:** GitHub signs with one key at a time. Both keys have to be known until the
  last delivery with the old one has arrived.
- **Redelivery:** the relay does not forward a redelivery that GitHub starts. With the
  receiver away, GitHub records a failure, and it
  [does not deliver again by itself](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries).
  The gap and the rescan cover this.
- **Unsigned parts:** the delivery ID and the kind are in headers that GitHub does not
  sign. The body has to match the kind, and the digest of the body finds a repeat.

## Bun as the only runtime

**Adopted on 2026-12-22: Bun 1.5.0 replaces Node.js 24 and Bun 1.3.5.** The same
source passed every check on both runtimes, and work started on one continued on
the other without a second dispatch.

| Check | Node.js 24.22.2 | Bun 1.5.0 |
| --- | --- | --- |
| macOS arm64 with PostgreSQL | 919 passed, 11 skipped | 924 passed, 6 skipped |
| Ubuntu 24.04 x86-64 with PostgreSQL, Node.js removed for Bun | 919 passed, 11 skipped | 924 passed, 6 skipped |
| Ubuntu 24.04 arm64 without Node.js or Docker | Not run | 656 passed, 274 skipped |
| Windows Server 2025 x86-64, local server and CLI | 15 passed, 16 skipped | 15 passed, 16 skipped |
| Extension loader before the change | 13 passed | 3 of 13 failed |
| Extension loader after the change | 17 passed | 17 passed |
| `stack:check` on a disposable database | Passed | Passed |
| [Recovery probe](experiments/recovery-probe.mjs), both engines and crash points | One effect per operation | One effect per operation |

The Windows counts come from revision `03c169b`, the others from `f9151f4`. In the
full suite both runtimes discovered the same 930 tests. Five of them cover Bun's own
settings files and can run only there. The other six need Orca, Windows, a container
image or a macOS sandbox. The container and sandbox cases and the Orca handoff also
passed on Bun on macOS.

Bun 1.3.5 is not enough. It lacks `stripTypeScriptTypes` in `node:module`, which
fails three of the 13 original extension tests. After that was replaced, two tests
of the client on a Unix socket still timed out, every launch with
`--tsconfig-override` printed an internal error, and the full run did not finish.

### What uses the runtime

| Area | Finding |
| --- | --- |
| Built-in modules | The source imports 18 `node:` modules and no `Bun` API. `node:vm` compiles approved extensions. |
| Package executables | `vitest`, `tsc`, `oxfmt` and `oxlint` name Node.js in their first line. `[run] bun = true` sends them to Bun. Vitest workers inherit it. |
| Child processes | Workers, hooks and clients start through `process.execPath`. The others are Git, Docker, ripgrep, OpenCode, Orca, PowerShell and `sandbox-exec`. |
| Native packages | `oxfmt`, `oxlint` and `tsc` ship executables per platform. The blocked `@parcel/watcher` build is not needed. |

### What had to change

- The extension loader strips types with the pinned `amaro` package. `Bun.Transpiler`
  rewrites the approved text and can run macros from files outside the lock.
- The client uses the `node:http` transport. Bun replaces Undici and ignores its
  socket path, so a request meant for the private socket would go to TCP.
- Bun reads `.env`, `bunfig.toml` and `tsconfig.json` or `jsconfig.json` from the
  working directory. Tessera passes [two launch flags](../launch.ts) and refuses to
  use its environment without them.
- [bunfig.toml](../bunfig.toml) turns off package downloads at run time. It also turns
  off crash reports, which Bun otherwise uploads on macOS and Windows.
- The [Windows relay](../api/owner-pipe.ps1) stopped when a rotation cut off a response
  in the middle of a write. The first Windows run on Bun exposed this. The relay now
  accepts the next client.

### Upgrade and rollback

Rehearsed on macOS with disposable volumes, between the Node.js release `e011a3d`
and Bun, following the [runbook](../api/README.md#upgrade-interrupted-setup-and-removal):

- The upgrade, the checks and the rollback left the journal, evidence, DBOS
  history, private settings, volume and cluster identifier unchanged.
- A guided run crashed twice and switched release at every restart, starting from
  either side. It kept its selection and dispatched once.
- With a different application version the other release left the workflow
  `PENDING` and sent nothing.

To roll back, stop the host and every client launcher, return to the last Node.js
release `32db2a2` in its own directory with Node.js 24.22.2 and Bun 1.3.5, and start
it on the same volume. In every launcher replace `bun` and its two flags with `node`
and name the script in that directory. Bun 1.3.5 there only installs packages and runs
package scripts. The database needs no change, because this migration adds none.

### Remaining risks

- A launcher that forgets the flags in a hostile directory can hand its session
  token or database password to foreign code. That code can also replace the script,
  and then no refusal appears. A refusal reports the mistake, but silence does not
  show that the launch was safe.
- DBOS hashes function source when no version is set, and the two runtimes give
  different hashes. A host must set `applicationVersion`, or work in progress
  stays pending after the switch.
- For package scripts Bun puts a `node` link in a private directory under `/tmp`.
  Another local user can occupy that path. In trials on Ubuntu without Node.js, Bun
  ignored it and the script stopped with `node: command not found`; the planted
  program never ran. On a host that still has Node.js, package executables would run
  on it instead. A direct launch with the two flags does not use the link.
- Bun runs compiled code of large files from a cache in the home directory. Version
  1.5.0 has no cache without `HOME`, but 1.3.5 used the shared `/tmp/bun`. It also
  resolves an empty or relative `HOME` or `XDG_CACHE_HOME` against the working
  directory, and `BUN_RUNTIME_TRANSPILER_CACHE_PATH` replaces both. Whoever can
  write to the cache could run code there before Tessera's own check, with the
  session token in reach. Set absolute private paths, or turn the cache off with
  `BUN_RUNTIME_TRANSPILER_CACHE_PATH=0` in the environment that starts Bun: in an
  `--env-file` it comes too late. Check this again before changing the version.
- Bun refuses a request with about 200 headers, Node.js with about 1,000. The
  clients send far fewer.
- Bun implements the `node:` modules itself. Repeat the full check with PostgreSQL,
  the recovery probe and the Orca handoff before changing the pinned version.

## Relationship to the external design

*Agent Harness Architecture Design v0.1* proposes PostgreSQL and DBOS for a
server MVP, and a `domain/application/ports/adapters/layers` directory layout.

We retain the separation of concerns through the flat modules described in
[architecture](architecture.md), rather than adopting that directory layout.
The user accepted the server stack on 2026-12-02 after confirming that it
can run locally. PostgreSQL and DBOS are now selected; their adapters belong
in `state` and `orchestration` respectively. This choice does not establish
the recovery guarantees proposed by the document.

Reconciliation and worktree handling are part of the initial vertical slice,
rather than postponed until after an MVP that already promises recovery.

## Implementation sequence

1. Install and smoke-check the selected local server stack.
2. Specify the minimum service contracts and state transitions for one route.
3. Update tooling for flat source paths and dependency boundaries.
4. Prove the [execution and recovery scenarios](execution.md) against OpenCode
   and the selected infrastructure.
5. Record verified guarantees and build the sequential workflow.

Parallel DAG execution, richer memory, multi-runtime support and distributed
messaging follow demonstrated needs. The existence of their module directories
does not require implementing them in the first slice.
