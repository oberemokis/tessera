# Project MCP and agent context

Status: research architecture accepted 2026-12-02; partial live validation.
The [restricted OpenCode reader](../runtime/README.md) handles one reviewed
read per operation. General source activation and pipeline control are proposals.

[GitHub and GitLab integration](git-hosting.md) defines the proposed shared
host operations. A reviewed MCP read may supply cited evidence. It cannot
authorize a push, a CI action, a comment or a merge.

## Decision

Use OpenCode's project-scoped MCP connections for agent information gathering.
Tessera selects sources, agent capabilities and required evidence; OpenCode
owns MCP transports, authentication and tool execution inside sessions.

Begin with a research stage in workflows that need external information.
Keep the existing flat modules. A harness-owned MCP client, proxy or new
top-level integration layer is not required for this slice.

The [Tessera MCP server adapter](specs/api.json) serves the opposite direction:
agents call authorized harness operations. It does not own OpenCode's outbound
connections to YouTrack or GitLab.

## Project configuration

Two configurations have distinct owners:

| Configuration | Owns |
| --- | --- |
| `opencode.jsonc` | Native `mcp.servers` connection definitions: local commands or remote endpoints, authentication references and transport timeouts |
| `tessera.jsonc` | Harness source aliases, search scope, required sources, agent tool profiles and context limits |

The [project decoder](../core/configuration.ts) accepts a defined subset of
the [configuration design](specs/configuration.json). The source bindings
above describe the proposed integration. Reference OpenCode server names
rather than duplicating their connection fields.

Each source identifies a server and its intended search scope, such as a
YouTrack project or GitLab repository. Each research stage selects its sources,
required evidence and limits. Agent profiles reference explicit allowed tool
names discovered from the configured servers. Generic MCP transport support
does not imply a universal YouTrack or GitLab tool schema.

Search scope guides queries; it does not itself enforce resource access.
Compile the selected tool profile into supported OpenCode permissions and
account for inherited rules and other available tools. A read-oriented profile
must not be described as read-only merely because its MCP write tools are
hidden while shell or another tool can perform the same writes.

Keep credentials outside committed configuration and persisted snapshots.
OAuth credentials stay with OpenCode; environment references must resolve in
the OpenCode/MCP process, not merely in the harness's environment.
`glab` remains an optional CLI capability with its own permissions and
credentials, not an MCP connection.

## Projects and worktrees

Bind a task to its registered project and repository; a worktree is an execution
location, not a new configuration owner. Freeze sanitized settings, source
bindings and tool profiles with the run. Each attempt references that snapshot
and records the effective account, capabilities and configuration revision.
Check for drift and revoked access before dispatch, including retries. Block
incompatible changes; a snapshot grants no access.

The workspace adapter prepares the execution directory; the runtime adapter
checks the effective OpenCode connections and permissions for that directory.
Tracked configuration may arrive through Git, but ignored local settings and
process environment do not automatically follow a worktree.

Prove how to activate the selected configuration in a worktree without
overwriting user settings or copying secrets into it. If the effective
configuration does not match, report a configuration problem before dispatch.
Do not switch global connections or disconnect a shared server to configure
one task. Connection pooling and account isolation require explicit validation.

## Research and context flow

1. Orchestration resolves the stage's source and evidence requirements.
2. Before native setup, verify trust and isolation for plugins and MCP startup.
   A connection check can start a process or contact a remote server. Opening
   a project in OpenCode does both, so a restricted stage uses a
   [dedicated service](../runtime/README.md#restricted-opencode-stages).
3. Under current authorization, prepare or locate the session. Verify the
   effective source, account, scope and tool permissions in that worktree
   before submitting research. A matching alias alone is insufficient.
4. The agent gathers information through permitted MCP tools and resources.
5. Evaluation checks the report schema and the stage's evidence requirements.
6. Memory assembles a bounded context bundle from the accepted report and
   relevant prior knowledge.
7. State persists completion and the bundle reference before the next stage.

The research report contains requirements, findings, source URLs or identifiers,
retrieval times, source revisions when available, conflicts, missing evidence
and source failures. Distinguish source material, agent inference and unresolved
questions. A valid schema or an agent-provided citation does not prove a claim;
the workflow specifies what evidence must be inspected.

The context bundle preserves provenance and links to larger retained artifacts.
Memory deduplicates and summarizes within the selected budget, making omissions
explicit. It does not silently drop required evidence or treat retrieved
content as project instructions. Later agents may retrieve additional material
through their own permitted tools.

Persist the report and bundle as durable artifacts, with authoritative references
in state. Memory owns selection, freshness and reuse; it does not own task
completion. Reuse an existing bundle only when its project, scope and freshness
meet the new stage's requirements.

## YouTrack and GitLab workflows

The [workflow specification](specs/mcp.json) separates issue analysis, repository
inspection and CI evidence. A developer can select these stages independently.
For example, an issue analysis can end with a cited task brief. A CI diagnosis
can start from a pipeline URL without a YouTrack issue or a code change.

The host catalog exposed the tools below. The [fixture checks](mcp-poc.md)
exercised a subset. Validate each installation's contracts before dispatch.

| Stage | Example MCP tools | Result |
| --- | --- | --- |
| Issue intake | YouTrack `get_issue`, `get_issue_comments` | Requirements, examples, conflicts and open questions |
| Repository inspection | GitLab `get_merge_request`, `get_merge_request_diffs`, `get_repository_file` | Revision-bound source evidence |
| Pipeline selection | `list_pipelines`, `get_merge_request_pipelines`, `get_pipeline` | Matching pipeline identity and observed status |
| Diagnosis | `get_pipeline_jobs`, `get_job_log` | Failed jobs, redacted excerpts and possible causes |

Pipeline control is a separate proposed workflow. The observed GitLab
`save_pipeline` contract combines run, retry and cancel. A tool-name allowlist
cannot distinguish these actions. Require an adapter that validates the
specific action and target before dispatch and records intent for recovery.
Never infer permission to retry a build from permission to inspect it.

## Module ownership

| Module | Responsibility |
| --- | --- |
| `orchestration` | Resolve project settings, coordinate research and decide progression using evaluation results |
| `workflows` | Declare research stages, inputs and required evidence |
| `agents` | Define researcher instructions and capability profiles |
| `runtime` | Adapt project-scoped MCP status and session permissions through OpenCode |
| `workspace` | Prepare the worktree and coordinate configuration placement |
| `policies` | Decide capabilities, time limits and retry bounds |
| `evaluation` | Validate reports and return evidence-based outcomes |
| `memory` | Assemble context, retain provenance and apply freshness rules |
| `state` | Persist configuration revisions, attempts and artifact references |

## Failure and recovery

An unavailable required source prevents successful research completion; return
an explicit failure or request authentication when appropriate. An optional
source failure is recorded as a context gap. An empty successful search is
different from an inaccessible source.

Bound transport calls and the stage as a whole; assign retry ownership as in
[execution and recovery](execution.md). A timeout does not prove the research
session or its tool call stopped. Reconcile existing execution before retrying,
and resume from persisted artifacts when the stage already completed.
MCP write operations are not part of this information-gathering slice.

## Evidence and implementation gate

The [2026-12-02 proof of concept](mcp-poc.md) verified live research, native and
Code Mode readers, directory-local configuration behavior, partial failures
and completed-artifact reattachment on OpenCode 2.4.3. It did not complete all
shipping gates below. The SDK and plugin have since moved to 2.5.1. Verify the
remote `@opencode/client` against the actual service; importing the embedded
SDK does not exercise that boundary.

The OpenCode 2.4.1 declarations inspected during the proof of concept exposed:

- `ConfigMCP.Info.servers` in `@opencode/schema/dist/config/mcp.d.ts`.
- Directory-scoped `McpListInput` and `McpResourceCatalogInput`.
- Session location and permissions in `SessionCreateInput`.

The latter types are in `@opencode/client/dist/promise/generated/types.d.ts`.
The [OpenCode MCP documentation](https://opencode.ai/docs/mcp-servers) describes
project configuration, transports, authorization, permissions and resources.
These sources establish available interfaces, not tested isolation guarantees.
Dynamic connection mutation APIs are experimental; do not make them a baseline
dependency before proving their semantics and lifecycle.

Before shipping, pin a service build and demonstrate with the remote client:

1. Two projects and their worktrees use the intended connections and accounts,
   including existing global settings and ignored local configuration.
2. Session permissions enforce the chosen tools through both native calls and
   Code Mode; resource access and inherited permissions behave as specified.
3. A research agent retrieves a real YouTrack issue and related GitLab data,
   producing inspectable provenance and a usable next-stage context.
4. Required-source failure, authentication expiry, partial results and timeouts
   produce distinct outcomes without false completion.
5. Restart reuses completed artifacts and reconciles unfinished execution;
   configuration changes and stale evidence are handled explicitly.

The exact configuration schema, activation mechanism, tool catalogs, evidence
schema and retention policy remain implementation decisions. If OpenCode cannot
enforce a required boundary, revise that part of the design rather than claim
the requirement has been met.
