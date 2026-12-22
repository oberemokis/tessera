# Product documentation

Tessera is a local platform for composing software engineering
harnesses. A harness owns an objective and its acceptance criteria. Orchestration
coordinates the work; tools perform repeatable operations and evaluators check
the results. OpenCode is the first runtime.

## Platform design

Start with the [JSON manifest](specs/manifest.json). Each document separates
requirements from proposed design, verification scenarios and open questions.
Use the stable ID and a JSON Pointer to discuss a specific choice, for example
`platform.progress` → `/design/projection/consistency`.

| ID | Topic |
| --- | --- |
| [platform.security](specs/security.json) | Permissions, isolation and secrets |
| [platform.runtime](specs/runtime.json) | Agent runtime contracts and capability negotiation |
| [platform.api](specs/api.json) | Client API, local transports and event replay |
| [platform.context](specs/context.json) | Required inputs, context budgets, compaction and handoff without chat history |
| [platform.harnesses](specs/harnesses.json) | Composition, handoffs, research, experiments, benchmarks, statistics and evaluation |
| [platform.configuration](specs/configuration.json) | Personal workspace profiles, stage sequences, bindings, paths and precedence |
| [platform.skills](specs/skills.json) | Base, technology and project skills, selection and compatibility |
| [platform.tools](specs/tools.json) | Scripts, contracts, quality gates and model evaluation |
| [platform.mcp](specs/mcp.json) | YouTrack task briefs, GitLab repository evidence, CI diagnosis and proposed pipeline control |
| [platform.git-hosting](specs/git-hosting.json) | GitHub and GitLab issues, review, CI, publication, merge and events |
| [platform.knowledge](specs/knowledge.json) | Spec-driven development, JSON queries, traceability and drift |
| [platform.workspaces](specs/workspaces.json) | In-project worktrees, ownership, checkpoints and integration |
| [platform.progress](specs/progress.json) | Local status files, transitions, evidence and recovery |

## Reading order

1. [Architecture](architecture.md) covers flat modules, dependency rules and
   [capability contracts](architecture.md#capability-contracts) for new adapters.
2. [Execution and recovery](execution.md) — the intended task lifecycle,
   persistence boundaries, cancellation and verification.
3. [Decisions and open questions](decisions.md) — accepted choices, proposals
   and the evidence needed before implementation.
4. [Local server stack](development.md) — dependencies, PostgreSQL setup and
   the infrastructure smoke check.
5. [Project MCP and agent context](mcp.md) — project configuration, research
   stages, context assembly and integration validation.
6. [MCP proof of concept](mcp-poc.md) — live observations, evidence and remaining
   integration gates.
7. [Implementation plan](PLAN.md) — milestones, [task contracts](tasks/README.md)
   and linked GitHub issues for the local platform and future proposals.
8. [OpenCode and Orca capabilities](native-capabilities.md) compares host
   features and lists the proposed integration checks.
9. [GitHub and GitLab integration](git-hosting.md) traces a change from issue
   intake to review, CI and an authorized merge.
10. [Releasing](releasing.md) explains the `/release` command: how an agent
    chooses a version, what the preview shows and how to publish it or recover.

## Status and ownership

The [clients](../api/README.md) and [OpenCode adapter](../runtime/README.md)
implement parts of this design. See the [plan](PLAN.md) for proposed changes
and [verification reports](reports.json) for behavior checked at specific
revisions. Design examples are not configuration schemas.

This documentation owns product architecture. Module READMEs give local
responsibility summaries.
Keep summaries consistent with these documents.

The external *Agent Harness Architecture Design v0.1* dated 2026-12-02 is a
design input. The user subsequently accepted its server stack for local
deployment; the flat module organization remains unchanged. Other proposals
are not accepted merely by appearing in that document.
