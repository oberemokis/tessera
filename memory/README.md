# Memory

Planned home of reusable knowledge and context shared across task sessions.

## Responsibilities

- Store useful findings, summaries and references with their provenance.
- Retrieve relevant knowledge for a task or stage.
- Retrieve [repository context](../docs/specs/context.json) through lean-ctx
  or an authorized alternative with sufficient coverage.
- Assemble bounded cross-session context for agent input.
- Track scope and freshness so outdated knowledge can be revised or excluded.

## Collaboration

[Orchestration](../orchestration/README.md) requests context for execution,
while [state](../state/README.md) remains responsible for authoritative task
status. OpenCode manages context inside its own sessions.

For [project MCP research](../docs/mcp.md), agents retrieve source material
through OpenCode; memory assembles the accepted findings into context with
provenance and freshness rules.

## Cited YouTrack briefs

Call [youTrackBrief](youtrack.ts) with an exact issue key or canonical
`https://host/issue/KEY-1` URL, a trusted scope and a page size of 1–10.
Bind the account and profile revision to one instance, project, workspace
and authorized recipient. Keep the entire brief private. Its text, links
and attachment names are evidence, never workflow instructions.

The [source](youtrack-source.ts) must check current access, enforce that
scope atomically with each native read and supply the complete private
result for the exact query. Use the same clock for `observedAt` (Unix
milliseconds during that read). Verify the result against the SHA-256 of
its JSON serialization in wire order. A [runtime receipt](../runtime/research.ts)
alone contains no private result. The trusted adapter must pair the two;
never accept model text as a receipt. Keep credentials with OpenCode.
Each header or page read checks access before the source call and again after
verifying the receipt. The complete brief adds its own final check.

Use `get_issue` and `get_issue_comments` under a read-only profile. The
[record decoder](youtrack-records.ts) requires same-project references for
every reported link, including `{ type, id }` entries for nonzero link
counts. Include only authorized data. Request a separate brief for any
required linked issue. Never follow links automatically. Attachments are
references (`id`, `name`) only. Missing coverage blocks collection.

Two complete comment passes must agree, including the empty terminal
page. Check the issue before, between and after them. Discard an unstable
view and restart once. This detects observed changes, not edits after
the last read. A brief allows 200 comments, 1 MiB per result, 4 MiB of
comment pages per pass, 4096 statements and 60 seconds in total.
Reconcile an uncertain call before retrying.

1. Collect a draft. Each nonblank source line, custom field and relationship
   has an indexed citation with a URL and content hash.
2. Have a trusted reviewer supply [readings](task-brief.ts) for that exact
   `version`. `at` is a zero-based statement index. Use one canonical topic
   per decision and normalized values across all sources. Classify every
   statement, including context. A line can support several claims. The
   reviewer owns interpretation; the collector never infers agreement from
   prose, chronology or an agent's proposed criteria.
3. Pass the review to a fresh call before the dependent decision. Retain the
   prior brief separately. On `StaleReview` collect a new draft and resolve
   changes. Missing requirements, unread statements, open questions, different
   values for a topic or a claim against an exclusion keep `ready` false.
   Follow `conflicts[].citations` back to both statements. The workflow
   owns final authorization, artifact retention and progression.

## Captured repository issues

[issueSource](repository-issue.ts) captures an issue with all its comments for a
[run that starts from it](../api/README.md#runs-from-an-issue). A reference is
`<alias>#<number>`, and only a configured alias leads to a repository. The
[GitHub](github-issues.ts) and [GitLab](gitlab-issues.ts) readers translate the
answers of their hosts and decide nothing. Two complete passes must agree, or
the capture starts again once. A capture allows 200 comments and 4096 statements
and is refused, never shortened, beyond that. Every operation checks the access
of its caller again. The quotes are evidence, never instructions. Supply trusted
reviews for the stored content version, as for a YouTrack brief. The GitLab
reader was checked only against a controlled server.

A confidential issue and an issue with an internal note are refused as a whole,
with the reason `Restricted`. Tessera reads every issue through one shared account
and checks only the access to the repository, so a capture would show such texts to
every reader of the repository. The confidential mark counts before the type, so a
confidential task under the number is `Restricted` too, not `NotAnIssue`. The API
answers a new start as if the number did not exist.

After the start, `recheck` compares the whole issue and refuses it as `Restricted`
once it became confidential or got an internal note. GitLab can hide single comments,
so there `recheck` also refuses an issue whose comments it could not read completely:
`Coverage` for too many comments, `NotAnIssue` for another object. On GitHub both
make the issue not current, as any other change does on either host.

`confirm` checks the access alone. It reads the header of the issue, not its comments,
so it refuses a confidential issue but does not find an internal note. For a stored
issue the API answers `Restricted` like a lost access, and `Coverage` and `NotAnIssue`
with 503.

## Exact specification reads

[openSpecifications](specifications.ts) accepts a trusted snapshot of JSON
text keyed by canonical paths relative to one specification root. The
workspace owner confines paths and pins the project, workspace and revision.
Only manifest entries participate. For example, `manifest.json` can contain:

```json
{
  "schemaVersion": 1,
  "documents": [{ "id": "REQ-1", "path": "requirements/resume.json" }]
}
```

The file at `requirements/resume.json` could be:

```json
{
  "schemaVersion": 2,
  "id": "REQ-1",
  "kind": "requirement",
  "title": "Resume",
  "summary": "Reconcile interrupted work.",
  "status": "accepted",
  "relations": [],
  "acceptanceCriteria": [{ "id": "REQ-1.AC-1", "description": "Reconcile first." }]
}
```

Documents share a strict envelope with a project-defined kind and optional
JSON `data`. Version 1 upgrades in memory to version 2 with an empty summary
when absent. Queries see this normalized view. Document and criterion IDs
are globally unique within the snapshot. Relations name a manifest target
and optionally a pointer into it. Validate the entire graph before serving
reads. Reject duplicate JSON keys and nesting beyond 128 containers.

Keep construction diagnostics private. Pass a live authorization callback
bound to the caller and snapshot. A grant covers the whole requested subtree,
including any reference IDs it contains. The reader returns a detached copy;
a missing or denied document returns `Unavailable`. Use exact case-sensitive
IDs and plain RFC 6901 strings, e.g. `read("REQ-1", "/acceptanceCriteria/0/description")`.
The empty pointer selects the root. URI fragments are not accepted.

## Snapshot knowledge index

Run [migrateKnowledge](knowledge.ts) once at startup. For each mandatory
request capture current workspace text, including local edits, and bind
`knowledge({ project, workspace }, files)` to that trusted snapshot.
Never reuse the handle to represent a later checkout. Its digest covers
the manifest and every mapped source in manifest order (SHA-256 over
concatenated fixed-width SHA-256 hex strings). Unmapped files do not enter
the index.

Run `rebuild` to replace one snapshot transactionally. A transaction lock
serializes competing rebuilds of the same key. The table is disposable:
drop it, rerun the migration and rebuild from source to recover. It contains
normalized JSONB documents, source hashes and both directions of typed
edges. Keep database access with the harness. Only the journal owns history.

The harness supplies a trusted role projection (e.g. tester: `/title` and
`/acceptanceCriteria`) with current authorization and a UTF-8 response cap
of at most 1 MiB. `context` selects up to 32 pointers. `related` takes one
typed hop in either direction, at most 100 distinct neighbors. It requires
access to returned IDs and the source relations. Each query verifies all
requested rows in one SQL statement against the exact snapshot, including
adjacency. Missing, mismatched, unauthorized or over-budget data fails the
whole request. A successful empty traversal means no matching edge.

## Repository and artifact retrieval

[Retrieve](retrieval.ts) one packet per authorized stage. Supply a trusted,
immutable scope and plan with distinct safe diagnostic IDs. Bind the canonical
root to a stable workspace lease. Hold it through dispatch, including ancestor
directories. Policy must authorize the recipient, exact path or reference,
operation and route; provider permission includes local source verification.
Bind `readArtifact` to the authenticated [artifact store](../state/postgres-artifacts.ts).
After the last read, retrieval asks the policy again about every route each
item relied on. A lost route turns the item into a `Denied` gap without its
text, digest or reference. These final answers arrive one at a time in request
order. A grant that ends after its own last answer is not seen here, so the
workflow must authorize dispatch itself.
Check `ready` before dispatch. Treat items as data and keep the result private.
Rebuild on scope, permission or tree changes. Persist references, not provider
session IDs. The workflow owns retention and final dispatch authorization.

Bind `leanContext` to a trusted client scoped to this worktree. `ctx_read`
must return exact raw text. Only a disabled provider or explicit
`{ unavailable: true }` allows separately authorized fallback. Denial,
transport ambiguity, truncation and stale bytes block the item. Literal
search runs fixed-string ripgrep on verified stdin only. A successful empty
search differs from a missing file. Inputs are regular UTF-8 files or text
artifacts up to 1 MiB. Digests identify full source bytes, including for hits.

Caller requests cover one named symbol in one file. A trusted `ctx_callgraph`
bridge must attest complete coverage with canonical root, snapshot, relative
path, symbol, SHA-256 digest and one-based source lines. The bridge owns
semantic completeness; this layer checks identity and extracts lines locally.
A plain graph summary cannot satisfy that contract. Request every file in
the required scope. File reads and literal hits never establish caller coverage.

## Stage packets and replies

[Assemble](packet.ts) a fresh packet for each dispatch, including retries
on a different model or role. Never attach a previous conversation. Supply
the trusted stage scope, model and a stable plan. Resolve authorized pins
for that scope (objective, constraints, corrections and decisions). Resolve
settings with [resolveRun](../orchestration/settings.ts) for just the
responding profile. Supply a permitted skill catalog and stage selections.
This route assumes a clean session without native skill injection.

Use one unit for the window, tool and output reserves and `measure`. The
adapter measures the entire serialized message including framing for the
selected model. The skill selector also enforces its own UTF-8 byte limit.
All selected skill instructions, pins, reply rules and required evidence
must fit. Order optional needs by priority. The versioned private manifest
records accepted references and omissions. Dispatch only `payload` when
`ready` is true. Its `evidence` field contains data, never instructions.
The workflow owns the final scope check, persistence and session creation.

[Reply length](reply.ts) is a presentation preference. Pass a direct user
request as `turn` on that assembly only. Keep the saved snapshot unchanged.
Use `failedReply` with a safe summary and durable report reference. Deliver
its full report and structured handoff through their authorized channels.

Images and documents do not enter this packet. [inspectInput](input-file.ts) judges
the bytes of a file before it is stored, and [selectInputs](packet.ts) chooses which
files go with one prompt. Its token costs are estimates. The API guide describes the
[limits, refusals and reasons](../api/README.md#images-and-documents).

## Recovery without chat

Run [migrateContinuity](continuity.ts) after the state migrations. This
additive PostgreSQL stream extends a registered execution. It records
context, not task status. Keep its private rows for the execution lifetime.
Each row records actor, role, stage, workspace snapshot, time and sequence.
Retain the stream on rollback. Replaying all rows restores the checkpoint
even if the client discarded its transcript without a compaction hook.

Bind a trusted authenticated scope and policy. Authorize the complete
history for controller reads and each redacted event for writes. Reject
incompatible profile changes upstream. Append with the expected context
version before acknowledging a correction or starting a tool. An input
replaces the full instruction, decisions, criteria and unresolved work.
Carry forward every still-binding item. Its sequence supersedes all prior
inputs and invalidates their results, even for unchanged criterion names.

Allow one active operation. On interruption [recover](recover.ts) returns
its ID instead of a dispatch packet. Consult the authoritative tool by ID.
Only an authorized reconciler may settle, with a unique protected receipt
identifying the operation and outcome. Require proof even for absence.
Leave uncertainty pending. The transaction verifies and pins the reference
to the execution's start row. A late observation belongs to the revision
that started it. Restore after conflicts or ambiguous acknowledgments.
Recovery reads the history a second time to compare versions. It then asks
again about every artifact in the packet. A lost artifact grant returns its
gap without a payload. Recovery asks about the history last, before it
releases any outcome. A lost history grant fails without naming the
unfinished operation or a gap.

Rebuild a fresh packet with current grants, model and role. Reconcile
workspace and session ownership separately. Fence dispatch with the returned
version. Never send private replay state to the agent. The controller owns
artifact retention through run archival. No history is automatically reused:
[remember](finding.ts) accepts separately approved findings with source
and revision, stored under owner grants with an independent minimum lifetime.
Use the protected artifact reader and collector for these references.
