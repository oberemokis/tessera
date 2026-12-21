# Tessera implementation plan

Deliver one recoverable local engineering workflow first. Expand it into
composable engineering and research harnesses that retain context and enforce
permissions across clients. [Task contracts and evidence rules](tasks/README.md)
define acceptance. [Design decisions](decisions.md) distinguish the baseline
from experiments.

Start with A-01. Run the independent proofs after A-02, then use their measured
limits when implementing the sequential route E-03. The milestone letters group
work by responsibility; the dependency graph determines execution order.
I-04 is the local acceptance gate. G-04 and J-01 through J-03 are proposals,
not prerequisites. A new infrastructure choice requires an explicit decision.

## A. [Foundation and proofs](https://github.com/oberemokis/tessera/milestone/1)

- [A-01](https://github.com/oberemokis/tessera/issues/1) Enforce the flat module boundaries
- [A-02](https://github.com/oberemokis/tessera/issues/2) Define the command and event vocabulary
- [A-03](https://github.com/oberemokis/tessera/issues/3) Compare pure transitions with Effect Machine
- [A-04](https://github.com/oberemokis/tessera/issues/4) Compare DBOS and Effect Workflow recovery
- [A-05](https://github.com/oberemokis/tessera/issues/5) Probe the remote OpenCode service contract
- [A-06](https://github.com/oberemokis/tessera/issues/57) Refactor the entire Tessera codebase to meet the approved quality rules (proposal)
- [A-06.1](https://github.com/oberemokis/tessera/issues/91) Detect premature Harness plan and retry-budget reads (proposal)
- [A-06.2](https://github.com/oberemokis/tessera/issues/92) Test unequal Harness attempt limits and the global retry boundary (proposal)
- [A-06.3](https://github.com/oberemokis/tessera/issues/93) Verify Harness short-circuiting, error identity and test isolation (proposal)
- [A-06.4](https://github.com/oberemokis/tessera/issues/94) Clarify Harness retry predicates and remove coupled fixture literals (proposal)

## B. [State, security and workspaces](https://github.com/oberemokis/tessera/milestone/2)

- [B-01](https://github.com/oberemokis/tessera/issues/6) Persist commands and the run journal in PostgreSQL
- [B-02](https://github.com/oberemokis/tessera/issues/7) Enforce scoped capabilities and actor identity
- [B-03](https://github.com/oberemokis/tessera/issues/8) Bind durable approvals to audited actions
- [B-04](https://github.com/oberemokis/tessera/issues/9) Resolve secrets only at authorized boundaries
- [B-05](https://github.com/oberemokis/tessera/issues/10) Establish private project roots and local storage
- [B-06](https://github.com/oberemokis/tessera/issues/11) Project recoverable task status to local files
- [B-07](https://github.com/oberemokis/tessera/issues/12) Allocate managed and external workspaces
- [B-08](https://github.com/oberemokis/tessera/issues/13) Enforce local, worktree, sandbox and container policies
- [B-09](https://github.com/oberemokis/tessera/issues/14) Checkpoint candidates and protect worktree cleanup
- [B-10](https://github.com/oberemokis/tessera/issues/15) Store protected evidence artifacts by content identity

## C. [Configuration, skills and tools](https://github.com/oberemokis/tessera/milestone/3)

- [C-01](https://github.com/oberemokis/tessera/issues/16) Decode modular tessera.jsonc configuration
- [C-02](https://github.com/oberemokis/tessera/issues/17) Resolve private settings and workspace profiles
- [C-03](https://github.com/oberemokis/tessera/issues/18) Validate workflow bindings and inspect configuration
- [C-04](https://github.com/oberemokis/tessera/issues/19) Load trusted TypeScript extensions by version
- [C-05](https://github.com/oberemokis/tessera/issues/20) Select compatible skill packs on demand
- [C-06](https://github.com/oberemokis/tessera/issues/21) Execute typed tools under policy and budgets
- [C-07](https://github.com/oberemokis/tessera/issues/22) Bind verification evidence to an immutable candidate
- [C-08](https://github.com/oberemokis/tessera/issues/23) Route models within declared capability and cost limits

## D. [Knowledge and context](https://github.com/oberemokis/tessera/milestone/4)

- [D-01](https://github.com/oberemokis/tessera/issues/24) Resolve specification IDs and JSON Pointers
- [D-02](https://github.com/oberemokis/tessera/issues/25) Rebuild the JSONB knowledge index per snapshot
- [D-03](https://github.com/oberemokis/tessera/issues/26) Trace specification deltas and detect drift
- [D-04](https://github.com/oberemokis/tessera/issues/27) Retrieve authorized repository and artifact context
- [D-05](https://github.com/oberemokis/tessera/issues/28) Assemble role-specific context and reply instructions
- [D-06](https://github.com/oberemokis/tessera/issues/29) Recover corrections and handoffs without chat history
- [D-07](https://github.com/oberemokis/tessera/issues/64) Withhold revoked context and YouTrack reads before release (proposal)

## E. [Execution and delivery](https://github.com/oberemokis/tessera/milestone/5)

- [E-01](https://github.com/oberemokis/tessera/issues/30) Negotiate stage capabilities through Effect services
- [E-02](https://github.com/oberemokis/tessera/issues/31) Implement OpenCode dispatch and reattachment
- [E-03](https://github.com/oberemokis/tessera/issues/32) Run one durable sequential workflow
- [E-04](https://github.com/oberemokis/tessera/issues/33) Compose nested harnesses with bounded retries
- [E-05](https://github.com/oberemokis/tessera/issues/34) Deliver configurable engineering stages
- [E-06](https://github.com/oberemokis/tessera/issues/35) Integrate only the verified changeset
- [E-07](https://github.com/oberemokis/tessera/issues/65) Enforce current OpenCode access before requests and result delivery (proposal)

## F. [API and clients](https://github.com/oberemokis/tessera/milestone/6)

- [F-01](https://github.com/oberemokis/tessera/issues/36) Start an authenticated local server
- [F-02](https://github.com/oberemokis/tessera/issues/37) Publish the Effect HTTP API and OpenAPI contract
- [F-03](https://github.com/oberemokis/tessera/issues/38) Replay authorized SSE progress without gaps
- [F-04](https://github.com/oberemokis/tessera/issues/39) Provide an Effect CLI for local operations
- [F-05](https://github.com/oberemokis/tessera/issues/40) Expose authorized operations through a stdio MCP server
- [F-06](https://github.com/oberemokis/tessera/issues/41) Connect the OpenCode client to Tessera
- [F-07](https://github.com/oberemokis/tessera/issues/42) Attach Orca to existing executions
- [F-08](https://github.com/oberemokis/tessera/issues/62) Fix read EPIPE on completed Windows named-pipe responses (proposal)
- [F-09](https://github.com/oberemokis/tessera/issues/63) Recheck access after audit and bind progress snapshots to the selected run (proposal)

## G. [Project integrations](https://github.com/oberemokis/tessera/milestone/7)

- [G-01](https://github.com/oberemokis/tessera/issues/43) Bind outbound research sources to OpenCode sessions
- [G-02](https://github.com/oberemokis/tessera/issues/44) Build cited YouTrack task briefs
- [G-03](https://github.com/oberemokis/tessera/issues/45) Collect GitLab repository and CI evidence
- [G-04](https://github.com/oberemokis/tessera/issues/46) Prove guarded GitLab pipeline control (proposal)

## H. [Research and evaluation](https://github.com/oberemokis/tessera/milestone/8)

- [H-01](https://github.com/oberemokis/tessera/issues/47) Run standalone research and experiments
- [H-02](https://github.com/oberemokis/tessera/issues/48) Benchmark alternatives and analyze raw observations
- [H-03](https://github.com/oberemokis/tessera/issues/49) Evaluate models, tools and skills against reproducible cases

## I. [Operations and acceptance](https://github.com/oberemokis/tessera/milestone/9)

- [I-01](https://github.com/oberemokis/tessera/issues/50) Export correlated traces and bounded diagnostics
- [I-02](https://github.com/oberemokis/tessera/issues/51) Rehearse backup, restore and workflow upgrades
- [I-03](https://github.com/oberemokis/tessera/issues/52) Package the local installation and recovery runbook
- [I-04](https://github.com/oberemokis/tessera/issues/53) Accept the local Tessera platform end to end

## J. [Future options](https://github.com/oberemokis/tessera/milestone/10)

- [J-01](https://github.com/oberemokis/tessera/issues/54) Evaluate ACP and native Effect runtime adapters (proposal)
- [J-02](https://github.com/oberemokis/tessera/issues/55) Assess parallel DAG scheduling (proposal)
- [J-03](https://github.com/oberemokis/tessera/issues/56) Assess remote deployment and distributed delivery (proposal)
