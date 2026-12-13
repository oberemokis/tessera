# MCP research proof of concept

## Fixture recheck on 2026-12-13

Direct reads through the current host MCP connections returned OPOC-1 and
two comments. The issue requests a delay parser; the two tests in
`retry-policy.test.ts` at the fixture SHA below cover retry scheduling and
invalid attempt numbers. Neither tests the requested parser. GitLab project
310 returned an empty pipeline list with no further pages. This supplies no
CI verdict.

The host catalog also exposed pipeline details, jobs, logs and
`save_pipeline` (run, retry, cancel). These contracts were inspected only.
This check did not exercise pipeline control, job diagnostics or a newly
created OpenCode service session. See the [proposed workflows](specs/mcp.json).

## Original service experiment

Observed on 2026-12-02. **The research path works; the shipping gate remains
partial.** These are experiments against a live OpenCode service, not an
implemented harness or a general isolation guarantee.

## Environment and fixtures

- Live OpenCode: **2.4.3**; repository SDK declarations: **2.4.1**. The
  experiments used the CLI HTTP client and the live `/openapi.json`.
- Agent: `general`, explicitly selected `openai/gpt-6-astra`.
- Existing authenticated YouTrack and GitLab MCP connections; no credentials
  were copied into the fixtures or this repository.
- [Private GitLab fixture](https://git.fabrique.studio/ilya.oberemok/opencode-orchestrator-poc),
  project `310`, revision `f4b08a7e94a2514649951a1d251ee30561a0c0c3`.
- [OPOC-1](https://youtrack.fabrique.studio/issue/OPOC-1): specified delay parser;
  [OPOC-2](https://youtrack.fabrique.studio/issue/OPOC-2): missing jitter decisions;
  [OPOC-3](https://youtrack.fabrique.studio/issue/OPOC-3): conflicting defaults.
- Two local Git projects, each with a detached worktree. Only the fixture above
  was published; the second project was an empty local failure-test fixture.

The fixture intentionally implements a 500 ms default while documenting
2000 ms; the issue proposes an unapproved 1000 ms value. Its two baseline tests
passed with `node --test retry-policy.test.ts` on Node 24. No issue implementation
was performed.

## Observed results

| Probe | Result |
| --- | --- |
| Research through Code Mode | Eight successful MCP reads: three issues and five files at the exact revision |
| Research assessment | Parser ready; jitter and default changes blocked on explicit decisions |
| Native tools | Both permitted readers executed directly when `execute` was denied |
| Restricted Code Mode catalog | Denied YouTrack reader absent; permitted GitLab reader still worked |
| Root configuration | An ignored project-local GitLab disable override applied only in that directory |
| Worktree inheritance | Both worktrees initially used global connections instead of their roots' ignored overrides |
| Explicit activation | Placing the non-secret override in the first worktree disabled GitLab there |
| Required source unavailable | Loopback connection refusal produced MCP `failed`; agent retained YouTrack evidence and reported blocked research |
| Missing document | GitLab returned not-found, distinct from the connection failure |
| Completed artifact recovery | A new client process recovered the same report hash and message IDs without another prompt |

The Code Mode denial probe **did not invoke a denied tool**: the model observed
its absence from the catalog. This verifies catalog filtering, not resistance
to a forged invocation or every permission bypass.

All research profiles started with `{ action: "*", resource: "*", effect:
"deny" }`, then selectively allowed `YouTrack_get_issue` and
`gitlab_get_repository_file`; Code Mode profiles also allowed `execute`.
These rules select tools, not issue IDs, repository IDs or account privileges.
Actual tool parts were inspected; research did not use filesystem or shell
fallbacks. A connected MCP server can still be unavailable to a session's
filtered tool catalog.

Temporary configuration overrides were removed after the probes. Global
configuration and authentication were not modified.

## Evidence and recovery

The main research report cited the issues, exact repository revision and
relevant lines, separated requirements from observations, and explicitly
reported that the research agent had not run tests.

A local experimental context artifact retained eight source identifiers,
retrieval time, available issue update times, content hashes, the report and
its reviewed task outcomes. Its compact JSON representation was 5946 bytes.
A separate client read the existing session history and verified the report's
SHA-256:

```text
34c9bceb267ce997e38bd9c8ead7becf02173f345a70ef8fdebb226b042a8fd4
```

This proves reattachment to completed work. It does not prove service-crash
recovery, unfinished-attempt reconciliation, durable artifact retention or
stale-evidence handling. The experimental artifact format is not a product
schema.

Evidence locators in the local OpenCode history:

| Probe | Session ID |
| --- | --- |
| Main research and completed-artifact recovery | `ses_poc_4ecc07825aee419c7c00dcbd` |
| Native readers | `ses_poc_fd9d10acc800971b30df4f35` |
| Restricted Code Mode catalog | `ses_poc_6450020287c8d4656c29f8b3` |
| Root override | `ses_poc_b3830ef7dc6f56fadf3414de` |
| Second project connection failure | `ses_poc_e1f7de4e34962ae65142d6e6` |
| Second worktree | `ses_poc_5b3fcfddaae9705f23741033` |
| Missing document | `ses_poc_74079ab9551c24566ae78739` |
| Explicit worktree activation | `ses_poc_4dbc0fc0aa6b31014d5fbae7` |

Inspect history with:

```sh
opencode api GET '/api/session/<id>/message?limit=100&order=asc'
```

Local session history and temporary artifacts are not portable proof archives.

## Runtime adapter findings

1. Reusing the same explicit session ID returned the same session; replaying
   the same prompt ID produced one user message and one research execution
   in the successful probe. This is not a blanket exactly-once guarantee.
2. The experimental wait endpoint can return an empty successful response;
   clients must not unconditionally parse its output as JSON.
3. An initial run selected an expired default-provider key and produced an
   assistant `provider.auth` error. After prompt replay and an interrupt
   request, the session summary read `succeeded` despite the failed assistant
   turn. The sequence is recorded in `ses_poc_4ab103beef122c8fc8c366c2`;
   the cause of the summary transition was not isolated.
4. A missing-file call left the outer `execute` part `completed` while
   `state.metadata.error` was true and the nested tool status was `error`.

Consequently, neither session summary nor outer tool completion establishes
stage success. Correlate the attempt with its prompt and assistant messages,
inspect nested tool results, and evaluate the final evidence.

## Remaining shipping gates

- Align the supported service and SDK versions and retain the live API checks.
- Define and validate the project configuration schema, activation snapshot,
  collision handling and effective configuration checks before dispatch.
- Verify distinct accounts, resource permissions, inherited permissions and
  direct denial enforcement; catalog filtering alone is insufficient.
- Verify MCP authentication expiry and an actual stalled-call timeout. The
  observed provider-key expiry and connection refusal are different failures.
- Exercise service restart, unfinished work, cancellation, changed
  configuration and stale evidence with durable state.
- Implement bounded evidence/context schemas and deterministic evaluation.

The next implementation slice can use these findings to define minimal
contracts and a sequential research route; it must retain the unresolved
[MCP integration gates](mcp.md#evidence-and-implementation-gate).
