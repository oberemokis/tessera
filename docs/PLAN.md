# Tessera implementation plan

Deliver one recoverable local engineering workflow first. Expand it into
composable engineering and research harnesses that retain context and enforce
permissions across clients. [Task contracts and evidence rules](tasks/README.md)
define acceptance. [Design decisions](decisions.md) distinguish the baseline
from experiments.

Start with A-01. Run the independent proofs after A-02, then use their measured
limits when implementing the sequential route E-03. The milestone letters group
work by responsibility; the dependency graph determines execution order.
I-04 is the local acceptance gate. Proposals do not block I-04.
A new infrastructure choice requires an explicit decision.

## Capability adapters

[Capability contracts](architecture.md#capability-contracts) are an accepted
design rule. The work below remains proposed. The links describe dependencies
within this group. Each issue also lists its other prerequisites.

1. [E-08.1](https://github.com/oberemokis/tessera/issues/74) binds the executor
   and a separate tool. Prove selection, stable identity and recovery with
   OpenCode and controlled alternatives. The child can run before its parent.
2. On that basis, [effective restrictions](https://github.com/oberemokis/tessera/issues/67),
   [input delivery](https://github.com/oberemokis/tessera/issues/68),
   [decisions](https://github.com/oberemokis/tessera/issues/69) and
   [output import](https://github.com/oberemokis/tessera/issues/71) can proceed
   independently once their other prerequisites pass.
3. [Background work](https://github.com/oberemokis/tessera/issues/70) needs
   effective restrictions. [Session and workspace recovery](https://github.com/oberemokis/tessera/issues/72)
   also needs background work tracking. [Browser checks](https://github.com/oberemokis/tessera/issues/73)
   need effective restrictions and output import.
4. After E-08.1, [E-08](https://github.com/oberemokis/tessera/issues/66)
   can verify a second real executor in parallel with feature delivery.
   Keep the same workflow and compare the results of a required check.
   No feature above waits for this second executor.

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
- [A-07](https://github.com/oberemokis/tessera/issues/58) Add staged pre-commit checks and a full pre-push check (proposal)
- [A-08](https://github.com/oberemokis/tessera/issues/59) Run the full Tessera checks with PostgreSQL in GitHub Actions (proposal)
- [A-09](https://github.com/oberemokis/tessera/issues/60) Propose the next SemVer version with release-it and agent review (proposal)
- [A-10](https://github.com/oberemokis/tessera/issues/61) Prepare and publish a reviewed GitHub release from one /release command (proposal)
- [A-11](https://github.com/oberemokis/tessera/issues/90) Assess compatibility and migrate Tessera to Bun as its only JavaScript runtime (proposal)
- [A-12](https://github.com/oberemokis/tessera/issues/102) Close the review findings on hooks, changelog checks and tokens of the release command (proposal)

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
- [D-08](https://github.com/oberemokis/tessera/issues/68) Deliver verified image and document inputs to the selected model (proposal)

## E. [Execution and delivery](https://github.com/oberemokis/tessera/milestone/5)

- [E-01](https://github.com/oberemokis/tessera/issues/30) Negotiate stage capabilities through Effect services
- [E-02](https://github.com/oberemokis/tessera/issues/31) Implement OpenCode dispatch and reattachment
- [E-03](https://github.com/oberemokis/tessera/issues/32) Run one durable sequential workflow
- [E-04](https://github.com/oberemokis/tessera/issues/33) Compose nested harnesses with bounded retries
- [E-05](https://github.com/oberemokis/tessera/issues/34) Deliver configurable engineering stages
- [E-06](https://github.com/oberemokis/tessera/issues/35) Integrate only the verified changeset
- [E-07](https://github.com/oberemokis/tessera/issues/65) Enforce current OpenCode access before requests and result delivery (proposal)
- [E-08](https://github.com/oberemokis/tessera/issues/66) Verify stage portability with OpenCode and a second real agent runtime (proposal)
  - [E-08.1](https://github.com/oberemokis/tessera/issues/74) Bind stage capabilities to independent adapters before dispatch (proposal)
- [E-09](https://github.com/oberemokis/tessera/issues/67) Enforce stage restrictions against effective OpenCode settings (proposal)
- [E-10](https://github.com/oberemokis/tessera/issues/70) Reconcile OpenCode background work and Orca workers before advancing a stage (proposal)
- [E-11](https://github.com/oberemokis/tessera/issues/71) Import native outputs as private, verifiable stage evidence (proposal)
- [E-12](https://github.com/oberemokis/tessera/issues/98) Close the review findings on imported outputs before a production host uses them (proposal)
- [E-13](https://github.com/oberemokis/tessera/issues/101) Harden restricted stages before a production route uses them (proposal)
- [E-14](https://github.com/oberemokis/tessera/issues/105) Stop every known child session and keep a proven end (proposal)
- [E-15](https://github.com/oberemokis/tessera/issues/108) Correct the small review findings on restricted stages and approved host writes (proposal)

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
- [F-10](https://github.com/oberemokis/tessera/issues/69) Resume native questions and approvals safely across clients (proposal)
- [F-11](https://github.com/oberemokis/tessera/issues/73) Verify browser checks in OpenCode Desktop and Orca worktrees (proposal)
- [F-12](https://github.com/oberemokis/tessera/issues/72) Protect active runs from native session and worktree changes (proposal)

## G. [Project integrations](https://github.com/oberemokis/tessera/milestone/7)

- [G-01](https://github.com/oberemokis/tessera/issues/43) Bind outbound research sources to OpenCode sessions
- [G-02](https://github.com/oberemokis/tessera/issues/44) Build cited YouTrack task briefs

### Git hosting

[GitHub and GitLab integration](git-hosting.md) uses the capability contracts
from E-08.1. G-03 remains the read-only GitLab check for I-04. G-05 verifies
repository identity on both hosts. GitHub inspection (G-06) can proceed
without the GitLab CI fixture required by G-03. G-07 reuses that GitLab
evidence through the shared contract.

After G-05, issue intake (G-08), durable operations (G-09) and event receipt
(G-18) can proceed in parallel. Each write needs its own authorization.
The pipeline experiments (G-04 and G-13) need separate adoption decisions
before enabling controls. Receiving an event cannot authorize a run.

The shared tasks check GitLab against controlled fixtures. G-20 repeats
those checks on a live installation once access is available.

- [G-03](https://github.com/oberemokis/tessera/issues/45) Collect GitLab repository and CI evidence
- [G-04](https://github.com/oberemokis/tessera/issues/46) Prove guarded GitLab pipeline control (proposal)
- [G-05](https://github.com/oberemokis/tessera/issues/75) Bind GitHub and GitLab operations to trusted repository identities (proposal)
- [G-06](https://github.com/oberemokis/tessera/issues/76) Inspect GitHub pull requests and CI evidence for the selected candidate (proposal)
- [G-07](https://github.com/oberemokis/tessera/issues/77) Run the same change and CI inspection on GitLab merge requests (proposal)
- [G-08](https://github.com/oberemokis/tessera/issues/78) Start and resume Tessera runs from GitHub and GitLab issues (proposal)
- [G-09](https://github.com/oberemokis/tessera/issues/79) Record and reconcile authorized host operations across restarts (proposal)
- [G-10](https://github.com/oberemokis/tessera/issues/80) Publish a verified commit to an explicitly authorized Git branch (proposal)
- [G-11](https://github.com/oberemokis/tessera/issues/81) Open or update the intended pull request or merge request (proposal)
- [G-12](https://github.com/oberemokis/tessera/issues/82) Publish approved run updates and review feedback on either host (proposal)
- [G-13](https://github.com/oberemokis/tessera/issues/83) Prove which GitHub Actions controls are safe to enable (proposal)
- [G-14](https://github.com/oberemokis/tessera/issues/84) Control authorized GitHub Actions runs through the shared CI contract (proposal)
- [G-15](https://github.com/oberemokis/tessera/issues/85) Control authorized GitLab pipelines through the shared CI contract (proposal)
- [G-16](https://github.com/oberemokis/tessera/issues/86) Merge a verified GitHub pull request under current repository rules (proposal)
- [G-17](https://github.com/oberemokis/tessera/issues/87) Merge a verified GitLab merge request under current project rules (proposal)
- [G-18](https://github.com/oberemokis/tessera/issues/88) Receive authenticated GitHub and GitLab events without exposing the command API (proposal)
- [G-19](https://github.com/oberemokis/tessera/issues/89) Start or refresh a Tessera run once per authorized host event (proposal)
- [G-20](https://github.com/oberemokis/tessera/issues/95) Verify the shared Git hosting operations on a live GitLab installation (proposal)
- [G-21](https://github.com/oberemokis/tessera/issues/99) Close the review findings on host writes before a real host adapter uses them (proposal)
- [G-22](https://github.com/oberemokis/tessera/issues/100) Prove what a required check tested and bound untrusted text in change inspections (proposal)
- [G-23](https://github.com/oberemokis/tessera/issues/103) Close the review findings on runs from issues before a production host registers them (proposal)
- [G-24](https://github.com/oberemokis/tessera/issues/104) Close the open findings about approved host writes before the first route is enabled (proposal)
- [G-25](https://github.com/oberemokis/tessera/issues/106) Correct the remaining review findings about approved host writes before a route is enabled (proposal)
- [G-26](https://github.com/oberemokis/tessera/issues/107) Correct the remaining review findings on runs from issues before a production host registers them (proposal)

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
