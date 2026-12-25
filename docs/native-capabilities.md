# OpenCode and Orca capabilities

[Plan](PLAN.md) · [Task contracts](tasks/backlog.json) · [Runtime](../runtime/README.md) · [Clients](../api/README.md)

Reviewed on 2026-12-16 against OpenCode 2.5.1, `@opencode/client` 2.5.1 and
Orca 1.4.310. The links below pin upstream documentation or declarations.
The comparison identifies integration work. It does not certify the features
on a running pair of hosts.

Today the [OpenCode plugin](../api/opencode/index.ts) accepts commands as text.
A start can name imported files, but an attachment is refused.
The [Orca bridge](../api/orca.ts) checks the selected worktree and invokes
the Tessera CLI. The [OpenCode service adapter](../runtime/opencode.ts)
submits text, images and documents and observes an exclusive operation.
The [Claude Code adapter](../runtime/claude.ts) submits only text.
[Routes](#routes) compares them. The [F-07 report](reports.json)
covers a client handoff on Orca 1.4.308. That test did not exercise Orca's
native worker, chat or browser.

## Shared contracts

[Bind each capability separately](architecture.md#capability-contracts).
[E-08.1](https://github.com/oberemokis/tessera/issues/74) owns registration,
selection and recovery of the original binding. Each feature below owns its
operation and runs the same contract tests across adapters. Keep native
handles, account access and error translation inside each adapter. Test
what the actual host permits and what happens when support disappears.

For a browser check, keep the executor and assertion fixed. Change the
browser adapter between runs. Verify the same result and protected evidence
format on each host, then lose the selected page before an action. The adapter
must report the loss and leave other pages untouched.

## Routes

Checked on 2026-12-26 with OpenCode 2.5.1, Orca 1.4.310 and Claude Code 2.1.358.
"Checked" means an automated check on the real host, with a scripted model behind
OpenCode. "Controlled" means a check against a stand-in. "No" means that Tessera
offers nothing on this route, and "not checked" that no check covers it.

| Route | Part | Commands and status | Agent work | Attached files | Pending questions |
| --- | --- | --- | --- | --- | --- |
| Tessera CLI, any terminal | client | checked | no | imports and names files; checked | lists and answers; controlled, checked only in Orca |
| Tessera CLI in an Orca terminal | client | checked | no | imports and names files; checked | lists and answers; checked |
| OpenCode plugin | client | checked | no | names imported files; checked. Cannot import | lists and answers; checked |
| OpenCode service | executor | no | checked | checked | checked |
| [Claude Code](../runtime/README.md#claude-code) | executor | no | checked | no | no |
| OpenCode Desktop | client of the OpenCode service | not checked | no | not checked | not checked |
| Orca worker | host feature | no | controlled agent in a real worker; no product route | no | adapter checked; no product route |
| Orca chat | host feature | no | no | no | no |

A client can lose a feature while the executor stays the same. For example, the CLI
can import a file and pause, resume or cancel a run. The
[plugin](../api/README.md#opencode-commands) has no command for any of these. If you
move from the CLI to the plugin, the run goes on with its saved binding, its executor
and the files that its start named.

An Orca worker that cannot set the requested effort or prove its model is a simulation
in the checks. Nobody observed it on a real worker.

## Proposed checks

A run may have several clients. Keep the executor, workspace owner and
pending operation stable when a client disconnects. Check each feature on
the actual host, session, model and checkout before use and again on resume.
Report an optional gap. Block affected work if a required capability,
permission, budget limit or isolation guarantee cannot be verified.

| Task | OpenCode | Orca | What Tessera must verify |
| --- | --- | --- | --- |
| [E-08](https://github.com/oberemokis/tessera/issues/66) | The [service model](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/services/site/src/docs/content/models.mdx) and a connected Desktop client supply different capabilities. | [Worker launches](https://github.com/stablyai/orca/blob/7c936cc5dd3f0223d0841aba906aa9f738243b04/docs/site/content/docs/cli/orchestration.mdx) can select an OpenCode model under specific host and worktree conditions. OpenCode effort overrides are unsupported there. | Keep the selected executor and model separate from client features. Report rejected overrides and lost capabilities. |
| [E-09](https://github.com/oberemokis/tessera/issues/67) | [Agent rules](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/services/site/src/docs/content/agents.mdx), [plugins](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/services/site/src/docs/content/build/plugins/server.mdx), [MCP](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/services/site/src/docs/content/mcp-servers.mdx) and [external references](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/services/site/src/docs/content/references.mdx) can change the active scope. Optional [warming](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/services/site/src/docs/content/warming.mdx) sends model requests. | [Host MCP settings](https://github.com/stablyai/orca/blob/7c936cc5dd3f0223d0841aba906aa9f738243b04/docs/site/content/docs/agents/mcp-servers.mdx), [managed settings](https://github.com/stablyai/orca/blob/7c936cc5dd3f0223d0841aba906aa9f738243b04/docs/site/content/docs/managed-configuration.mdx) and [workspace scripts](https://github.com/stablyai/orca/blob/7c936cc5dd3f0223d0841aba906aa9f738243b04/docs/site/content/docs/model/orca-yaml.mdx) can affect startup. [Usage counters](https://github.com/stablyai/orca/blob/7c936cc5dd3f0223d0841aba906aa9f738243b04/docs/site/content/docs/agents/usage-tracking.mdx) report consumption. | Check effects before activation, including background requests. Count actual calls. A usage display cannot enforce a spending limit. |
| [D-08](https://github.com/oberemokis/tessera/issues/68) | [Image and PDF delivery](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/services/site/src/docs/content/attachments.mdx) depends on the client, model and provider. | [Terminal drop](https://github.com/stablyai/orca/blob/7c936cc5dd3f0223d0841aba906aa9f738243b04/docs/site/content/docs/terminal.mdx) can paste a path. [Structured chat](https://github.com/stablyai/orca/blob/7c936cc5dd3f0223d0841aba906aa9f738243b04/docs/site/content/docs/agents/native-chat.mdx) has its own attachment support. | Verify the authorized content at the provider boundary. Reject missing required media, wrong-host paths and revoked references. |
| [E-10](https://github.com/oberemokis/tessera/issues/70) | [Subagents and background tools](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/services/site/src/docs/content/tools.mdx) can continue after the initial reply. A child has its own agent rules. | A [worker dispatch](https://github.com/stablyai/orca/blob/7c936cc5dd3f0223d0841aba906aa9f738243b04/docs/site/content/docs/cli/orchestration.mdx) can finish before the process exits. Stop and release can each have an uncertain outcome. | Track each descendant and writer. Preserve the lease on uncertainty. Require separate verification of results. |
| [E-11](https://github.com/oberemokis/tessera/issues/71) | Tools can [produce files](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/services/site/src/docs/content/tools.mdx). The [client](https://unpkg.com/@opencode/client@2.5.1/dist/promise/generated/client.d.ts) also exposes experimental artifact operations. | [Captures](https://github.com/stablyai/orca/blob/7c936cc5dd3f0223d0841aba906aa9f738243b04/docs/site/content/docs/cli/reference.mdx) are saved where the CLI runs. Publishing an artifact can create a public link. [Diff annotations](https://github.com/stablyai/orca/blob/7c936cc5dd3f0223d0841aba906aa9f738243b04/docs/site/content/docs/review/annotate-ai-diff.mdx) carry feedback. | Import private bytes from the right host, verify their digest and candidate, then evaluate the check independently. |
| [F-10](https://github.com/oberemokis/tessera/issues/69) | A [question](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/services/site/src/docs/content/tools.mdx) needs an interactive client. [Tool permissions](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/services/site/src/docs/content/permissions.mdx) have separate rules. | A [worker escalation](https://github.com/stablyai/orca/blob/7c936cc5dd3f0223d0841aba906aa9f738243b04/docs/site/content/docs/cli/orchestration.mdx) can receive a coordinator answer when enabled. Queued chat input can arrive later. | Bind each reply to its authority, exact request and expiry. A native allow cannot consume a Tessera approval. |
| [F-11](https://github.com/oberemokis/tessera/issues/73) | The [Desktop browser](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/services/site/src/docs/content/tools.mdx) uses an explicit tab. Capture needs focus and visibility. Paths are server-local and transfers are limited to 5 MiB per file in this build. | The [embedded browser](https://github.com/stablyai/orca/blob/7c936cc5dd3f0223d0841aba906aa9f738243b04/docs/site/content/docs/browser/overview.mdx) uses worktree pages. [Profiles](https://github.com/stablyai/orca/blob/7c936cc5dd3f0223d0841aba906aa9f738243b04/docs/site/content/docs/browser/profiles.mdx) can carry existing logins. [Computer use](https://github.com/stablyai/orca/blob/7c936cc5dd3f0223d0841aba906aa9f738243b04/docs/site/content/docs/cli/computer-use.mdx) has separate permissions. | Verify origin, profile, page identity and capture bytes. No implicit access to desktop control, personal cookies or another available browser. |
| [F-12](https://github.com/oberemokis/tessera/issues/72) | [Undo](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/services/site/src/docs/content/snapshots.mdx) can change files. [Compaction](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/services/site/src/docs/content/compaction.mdx) changes conversation context. The [client](https://unpkg.com/@opencode/client@2.5.1/dist/promise/generated/client.d.ts) declares experimental automation operations. | [Scheduled runs](https://github.com/stablyai/orca/blob/7c936cc5dd3f0223d0841aba906aa9f738243b04/docs/site/content/docs/cli/automations.mdx) can reuse sessions. [Hibernation](https://github.com/stablyai/orca/blob/7c936cc5dd3f0223d0841aba906aa9f738243b04/docs/site/content/docs/agents/hibernation.mdx) and [restore](https://github.com/stablyai/orca/blob/7c936cc5dd3f0223d0841aba906aa9f738243b04/docs/site/content/docs/model/session-restore.mdx) can change process state. A [checkpoint comment](https://github.com/stablyai/orca/blob/7c936cc5dd3f0223d0841aba906aa9f738243b04/docs/site/content/docs/cli/worktree-checkpoints.mdx) describes status. | Reconcile identity and current bytes before delivery or cleanup. Preserve external edits, invalidate stale evidence and reject duplicate starts. |

## Evidence boundary

Use disposable services, synthetic artifacts and separate profiles. Record
host and client versions, allowed and rejected cases, effects, and recovery
after a lost response. Label controlled endpoints and injected faults.
A declaration establishes an API shape; a delivery claim requires an
observation on the named route. Keep raw media, cookies, credentials,
prompts and private paths outside reports.
