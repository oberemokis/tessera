# State

PostgreSQL owns durable execution records.

## Responsibilities

- Persist tasks, stages, attempts, session references and their current status.
- Record pending actions, acknowledged outcomes and human decisions.
- Persist the run journal and [security audit history](../docs/specs/security.json).
- Provide consistent updates and queries for task progression.
- Retain recovery information that can be reconciled with external executions.

## Collaboration

[Orchestration](../orchestration/README.md) uses these records to resume work;
[runtime](../runtime/README.md) supplies the external execution observations.
Persisted intent alone does not establish whether an external action completed.

For a database rollback or worker upgrade, follow the
[backup and recovery procedure](recovery.md) before connecting clients.

## Starting an execution

Run [migrate](migrations.ts) with the Effect PostgreSQL layer before serving
commands. [startExecution](postgres.ts) accepts a v1 start command and a
trusted authorization check. Bind the actor, project and target to the
authenticated caller on every request, including retries. Return trusted
actorId, projectId, target (task ID), policy version and reason (allow,
identity, grant, profile or invalid). Record this authorization before the
journal transaction so denied starts remain visible to project auditors.
An allowed access check does not imply a committed execution.

Under PostgreSQL READ COMMITTED, a transaction locks the project, actor and
request key before looking up its receipt. A changed payload fails. A new
key must match the locked run version (zero for a new run). The next run
sequence, execution state, event, receipt and outbox reference commit together.
The outbox records pending delivery; consumers must read committed rows.

Run `TESSERA_TEST_POSTGRES=1 bun run check` with Docker for the live tests.
They create disposable PostgreSQL databases, one per test.

## Client command receipts

Migration `005_client_commands` scopes approval request keys to
the project and the operator in the stored scope. It builds the replacement
unique index before dropping the project-wide constraint. Apply it before
serving clients. Once operators share a request ID, roll forward: the old
constraint would reject those rows.

The journal sequence alone cannot identify a pause or resume.
[submitOnce](postgres-commands.ts) serializes [public commands](../api/README.md#guided-http-api)
on the same project, actor and request key as `startExecution`. It stores
the decoded v1 command, SHA-256 digest (sorted JSON keys), guided ticket
and outcome in `tessera_client_commands` with the transition. A failed
receipt insert rolls back the transition.

An identical retry returns the original outcome even after the execution
advances. Before disclosing a ticket or key conflict, recheck access to
the original action and plan, including the current role and applicable
grants. For a changed task, check the submitted task as well after the
approval lookup. A retry never consumes approval again. A journal start without
a public receipt cannot be adopted as a new client command.

The approval ledger keeps the launch request ID. Each successful decision
or control also records authorization under its own request ID, in the same
transaction as the transition and receipt. A replay needs a fresh audit
entry before returning the original ticket. These entries refer to the
consumed approval intent when present, otherwise to the start operation.
An audit failure rolls back the command and withholds the ticket.

An audit write can outlast the grant it records. After auditing a decision or
control, check access again and undo it if the grant ended. Storing the receipt
and committing come later, so a grant lost by then no longer undoes the command.
After the commit and any cleanup, repeat the disclosure checks for the recorded
and submitted commands, asking the host last. A lost grant returns an empty 403
and adds a denial after the allowed entry. A command that has already committed
stays in place, and a retry returns its first ticket once access is restored.
If that late denial cannot be recorded, the command also stays. The caller
gets a service failure without the ticket.

The host answers these last checks one at a time. A role or task grant lost
after its own answer takes effect on the next request. The session grant and
the launch profile are read last, without waiting.

Two commands meet in a key conflict. The recorded one needs its full grant,
including the role. The submitted one needs access to its task and action.

The initial start grant precedes the journal and guided savepoint. Before
committing, check the task grant and frozen profile again. A late denial
rolls back the journal and approval together. Record the denial outside
the savepoint so it survives without reserving the request key.

A version conflict retains the initial grant. Recheck access after the
lock wait before disclosing the conflict. After the rollback, check the
submitted command's session, host and task grants once more. This check does
not repeat the launch profile, because nothing was stored. An existing key
or stale ticket also requires a durable authorization before disclosure.
Conflicts never reserve a new key. A stale approval snapshot cannot move
the denial to a different request ID. A revocation identifies the locked
approval and its operation, even if the live approval ID has changed.

A denied command that ends a run or revokes a gate keeps its denial on
retry. A denial before any transition leaves the key free. Project auditors
can look up denials by the command request ID and authenticated actor.
Unverified targets and policy references are redacted.

Each client read gets a separate audit request ID. Record the decision
under the session's project and actor before returning data. A hidden
artifact and a missing one both record an unavailable read with a
redacted target. Check the grant again after the write. If it ended, record
a denial and withhold the result, even if the resource is missing.

## Progress reads

[progressHead](postgres-progress.ts) reads the run version and the execution
projection in one PostgreSQL snapshot. Writers update both with the journal
in the same transaction. An unchanged version lets the reader reuse its
view of the same project and run. A view of any other run is ignored.
`progressPage` reads an ordered run range, checking journal identities and
outbox membership without consuming delivery flags. The
[subscriber](../events/README.md) detects gaps before advancing.

Each `read.progress` release has an audit entry under the session actor.
An allowed decision can be followed by a denial if the grant changes
during the write. An audit entry alone does not confirm client delivery.

## Local task status

Use [readStatus](postgres-status.ts) and `repairStatus` with an authorized
project and run ID and the [verified state directory](../workspace/roots.ts).
Each run has one owner-only JSON file named by a hash of both IDs. It holds
the schema version, run cursor, ordered history and one task status per
execution. Completed executions survive worktree removal.

On startup and after committed outbox notifications, call `repairStatus`.
It locks the run, replays the full retained journal, checks the outbox links
and replaces a missing or mismatched file by same-directory rename.
No delivery flags are consumed. Resume `notificationsAfter` from the last
acknowledged sequence for that run. Consumers persist their own cursors;
external delivery is not exactly once.

`current` is a point-in-time comparison. `degraded` means repair is needed;
lag is the number of missing events when measurable. `stale` means the
database could not be checked. Use `readOffline` if SQL initialization
itself fails. All views are read-only: dispatch requires a separate authorized
database operation. The projection is rebuildable, not a backup.

## Protected evidence

[Artifact storage](postgres-artifacts.ts) accepts an authenticated project
and actor from a trusted adapter. Authorize the operation and redact sensitive
data before upload. Migration 004 stores bounded, in-memory uploads as PostgreSQL
`bytea` outside the journal. Back up these rows with the journal. The key is
project, owner and SHA-256. A repeated upload can extend minimum retention.
Only the owner and explicitly granted readers can retrieve the bytes.

`importArtifact` stores a [native output](../runtime/README.md#native-outputs) once per
owner and operation. One transaction reserves the operation, loads the bytes, checks
their size, digest and confirmed media type against the record, stores them and writes
the audit entry. The permit receives the record with its owner. It is asked before the
reservation, after it and before the commit, or after a failure of the load or the
store. A refusal then hides that failure. A failed import keeps neither its record nor
its bytes; a refused permission adds only a redacted audit entry. That denial is
recorded even if the caller is interrupted. A permitted repeat returns the same
reference without reading the file again. Another record for the same operation is a
`Conflict`. An import over a damaged object fails with `EvidenceUnavailable`.

Each audit entry states its outcome and the policy that the caller names, by default
`client-v1`. Nothing verifies that name. If the entry is not written within five seconds,
the import fails with `AuditUnavailable`. Treat it as refused; the entry can be missing.

Inside an open transaction of the same client the import fails with `Nested` before any
question, because a rollback there would remove the denial. A transaction of another
client is not detected.

The import row does not keep the bytes alive: imports without a pin follow normal
retention. A collected import stays expired, even if equal bytes are stored again. A
repeat then fails with `EvidenceUnavailable` and does not create the import again.

A reader grant belongs to the bytes, which several operations can share. `readImport`
therefore asks its permit for the exact owner and operation, and also requires current
access to the bytes. It returns the record with its project and owner. It writes no audit
entry, so the caller audits reads.

Pass the ordered mandatory references from the trusted workflow as the third
argument to `startExecution`. They form part of request identity. Every start
and replay checks current access and content integrity for the supplied
objects and earlier pins in that run. `EvidenceUnavailable` blocks progress.
The journal transaction pins each object by project, run and sequence. A pin
survives grant revocation and expiry for the lifetime of the journal row.

Collect expired uploads per owner at READ COMMITTED. Collection skips locked
objects and rechecks pins after locking. No automatic purge of journal history
or streaming of objects larger than memory is provided.

## Host operations

Migration `007_host_operations` adds `tessera_host_operations`, which keeps one
[remote write](../orchestration/README.md#host-writes) per project, actor and
request key. A row holds the intent, its input digest, the state and the
receipt, but never the payload. One approval covers one row.

Migration `016_accepted_effects` adds the column `accepted_effect_id`. It keeps the ID
that the host named when it accepted the write. Only a
[workflow start](../orchestration/README.md#github-actions) fills it, with the run and
its attempt, such as `51600000001/1`. `keepAccepted` in
[postgres-host-operations.ts](postgres-host-operations.ts) stores the ID once, while the
row is `dispatched`, and writes no audit entry.

The ID is no receipt. It changes neither the state nor the fence, and it stays when the
operation settles. Null means that no ID was saved, not that the host accepted nothing.
Rows from before the migration have null.

## Sources of runs

Migration `008_run_sources` adds `tessera_run_sources`, which keeps the captured
issue of each execution that [started from one](../api/README.md#runs-from-an-issue).
A row holds the actor, request key and profile of the start, the identity and
content version of the issue, and the captured record as bytes with its SHA-256
digest. `recordRunSource` writes it in the transaction that creates the run, so
both commit or neither does. [loadRunSource](postgres-issues.ts) refuses a record
that does not match its digest or its form as `Damaged`.

The migration also adds the column `content_version` to `tessera_client_commands`, and
migration `015_source_bindings` adds `source_digest` beside it. An accepted approval of
a run with an issue stores the version and the digest of the record that it judged
there, in its own transaction. Every other command leaves both columns null.
`loadRunSource` compares the record with both and refuses another one as `Damaged`, even
if the record fits its own digest. Without an accepted approval that names a version, for
example when a host approved the run without the local API, nothing is compared.

Approvals from before migration 015 named only a version. The migration gives each of
them the digest of the present record of the same version. If there is no such record,
`source_digest` stays null, and the source is refused as `Damaged`.

A source quotes the issue, which can belong to a private repository, so protect it like
the other private rows. It lives as long as its run and changes in one way only: its text
can be [removed on request](../api/README.md#remove-the-captured-text).
[removeRunSource](postgres-source-removal.ts) sets `source` to null, fills four columns
and writes the audit entry in one transaction:

| Column | Content |
| --- | --- |
| `removed_at` | The time of the removal. |
| `removed_by` | The actor who removed the text. |
| `removal_request` | The request ID, which finds the receipt again. |
| `removal_reason` | The stated reason. It is free text, and the audit entry does not repeat it. |

The rest of the row stays, including the identity of the issue, `content_version` and
`source_digest`. The table accepts a row only if all four columns are set and the text is
null, or if none is set and the text is there. `loadRunSource` refuses a removed text as
`Removed`, never as `Damaged`. `removeRunSource` checks no grant, so its caller must.
It also empties a damaged record, as long as the row is there.

Never delete a row of `tessera_run_sources` while its run exists, and never empty one by
hand. If the row of a run that named an issue is missing, the source counts as `Damaged`
and the run is blocked: approval, resumption, `/plan` and `/source` return 503, and the
next step for the agent stops with `Uncertain`. Rejecting, pausing and cancelling still
work.

A start without an issue has no row either. To tell the two apart, `loadRunSource`,
`loadRunStart` and `removeRunSource` look for the command that started the execution in
`tessera_client_commands`. The migration adds the index
`tessera_client_commands_execution` for this lookup.

The [installer](../api/install.ts) accepts schemas 4 through 15 for an upgrade.

## Review requests

Migration `009_review_requests` adds `tessera_review_requests`, which keeps what each
call learned about a [review request](../orchestration/README.md#review-requests).
A row holds the project, actor, request key, run and receipt, but never the title or
the body. A repeated call adds a row and leaves the earlier ones. A request that is
refused for its form or before its operation is stored adds none. Neither does a call
that fails. If a [recorded decision](../orchestration/README.md#recorded-decisions)
ends after the operation is stored, the call adds a row with `stored` in its receipt.
[readReviewReceipts](postgres-review-requests.ts) returns the receipts of a run,
oldest first.

## Run updates and review feedback

Migration `010_feedback_receipts` adds `tessera_feedback_receipts`, which keeps what
each call learned about a
[comment on an issue or a change](../orchestration/README.md#run-updates-and-review-feedback).
A row holds the project, actor, request key, run and receipt, but never the text or the
path of a line. A repeated call adds a row and leaves the earlier ones. A request that
is refused for its form adds none. Neither does a disabled route or a foreign address
that is found before the operation is stored, or a call that fails. If a
[recorded decision](../orchestration/README.md#recorded-decisions) ends after the
operation is stored, the call adds a row with `stored` in its receipt.
[readFeedbackReceipts](postgres-feedback.ts) returns the receipts of
a run, oldest first.

## Webhook inbox

Migration `011_webhook_inbox` adds four tables for the
[webhook receiver](../api/README.md#webhook-receiver):

| Table | Content |
| --- | --- |
| `tessera_webhook_inbox` | One row for each stored event, with its state and times. |
| `tessera_webhook_refusals` | The number of refused deliveries for each subscription, reason and hour in UTC. All unknown subscriptions share the name `unknown`. |
| `tessera_webhook_gaps` | The periods in which events can be missing, with their reason and the actor who closed them. |
| `tessera_webhook_receivers` | The last time at which each subscription was served. |

An inbox row holds the IDs of the subscription, project and delivery, the kind, the
object (such as `issue/7`), the commit, the action and the SHA-256 digest of the raw
body. The delivery ID is the only header value that it copies. No table holds the body,
a signature, a title, a branch name, a person's name or a key.

A row starts nothing. It is a hint, so read the present state through an authorized
service before acting on it.

### Repeats and conflicts

[acceptEntry](postgres-inbox.ts) stores one event in a transaction of its own and returns
its verdict after the commit. Deliveries of one subscription wait for each other.

- Content that the inbox accepted before is a `duplicate`, also under another delivery ID
  and after its row was handled or expired. It adds no row.
- A known delivery ID with other content is a `conflict`, also after its row was handled or
  expired. The first row stays as it is. The other content becomes a `quarantined` row,
  which needs a decision. Repeating the same conflict adds no further row. Once somebody
  handled the quarantined row, its content counts as accepted before.

GitHub does not sign the delivery ID. Somebody who holds a signed body that the inbox never
received can therefore send it under an ID of their choice. That uses up the ID, so the real
delivery with it ends as a `conflict` and waits in quarantine. Nothing limits the number of
quarantined rows, so watch it.

### Backlog and retention

The backlog counts `accepted` rows only. When it is full, a new event is not stored and a
`backlog` gap opens. `settleEntry` marks an accepted or quarantined row as `handled`.
Handling an accepted row makes room.

An accepted row that nobody handled within `retentionMs` becomes `expired` and opens an
`expired` gap. This happens when the next event reaches the inbox, so `readInbox` can
still show a row whose time is over. A quarantined row does not expire.

Handled and expired rows stay, because their digest recognizes a repeat. Nothing removes
them yet, and nothing removes refusal counts or closed gaps either. Plan for this growth.

### Gaps

A gap says that something can be missing, not what. Each subscription has at most one
open gap for each reason, and a further loss extends it:

- `offline`: nothing served the subscription for longer than tolerated. The trusted host
  calls `openReceiver` when it starts to serve, before its first `markServed`, which would
  hide the pause. It then calls `markServed` at a fixed interval and at a clean stop.
  Tolerate a longer pause than this interval. The first start has nothing to compare and
  opens no gap.
- `backlog`: an event was refused because too many waited.
- `expired`: rows ended before somebody handled them.

Other losses open no gap. Examples are a delivery that ended as `failed`, one that met a
full listener and one that the repository host never sent.

Only a complete rescan closes a gap. The trusted host passes `closeGap` an effect that
reads the present state of the repository host and says whether it read everything. The
store cannot check that claim. One transaction then closes the gap and adds the found
objects as accepted rows, even beyond the backlog. The result is `false` if there is no
such open gap, if the rescan is incomplete or if the gap grew meanwhile. An open gap then
stays open.

### Access

`readInbox`, `settleEntry` and `closeGap` need an actor with a current grant for
`repository.read` on the configured repository. Its API address and repository ID must be
those of the subscription. `closeGap` checks the grant before the rescan and again before
the write. A refused access does not reach the database. The inbox of a revoked
subscription stays readable.

Settling an entry and closing a gap each write a `tessera_audit` row in the same
transaction. Reads and refused access write none, so the caller audits them.
`acceptEntry`, `countRefusal`, `openReceiver` and `markServed` check no grant. Keep them
inside the trusted host. Every step commits on its own and is `Blocked` inside a caller's
transaction or on a restored copy.

## Pending decisions

Migration `012_pending_decisions` adds `tessera_decisions`. It keeps the
[questions and permission requests](../api/README.md#pending-decisions) that an agent held
open, each with the reply that one actor claimed.
[postgres-decisions.ts](postgres-decisions.ts) holds every step on this table.

Each native request has one row. The project, run, source, instance, session and native
request ID identify it together. A request that is seen again keeps its decision ID, its
text and its deadline.

| Part of a row | Content |
| --- | --- |
| Address | The project, run and execution, and the names of the request on the native side. |
| Shown text | The question, or the tool call with its input, and the digest of this text. |
| Terms | The grant and the plan digest of the run, and the deadline. |
| State | The [state](../api/README.md#states-of-a-decision), the time of creation and the time of the final state. |
| Claim | The actor, request ID, reply, retry ID and time. It is empty until somebody claims a reply. |

The deadline is the time of the database when the request was stored, plus the window that
the host configured.

The shown text and the reply can be private, such as a command with a path or a typed
answer. Protect them like the other private rows. No code removes a row, not even after its
final state. Plan for this growth.

### Order of the refusals

`claimReply` judges a reply in this order. The first match decides:

1. The same actor used the request ID before. The same reply to the same decision is a
   repeat and returns the saved row. Anything else is `otherReply`.
2. `settled`: the decision is not `pending` any more.
3. `expired`: the deadline has passed. Only this refusal changes the row, which stays
   `expired` for good.
4. `stale`: the shown text, the plan or the grant is not the one of the row.
5. `invalid`: the reply does not fit the request.

If several replies arrive together, one is claimed and the others are `settled`. A claimed
row never expires. A late decision still reads as `pending` until somebody tries to claim
it, so compare the deadline yourself.

### Outcome and withdrawal

`settleDecision` records what the native side reported. `applied`, `superseded`,
`cancelled`, `lost` and `expired` are final, and no later report changes them.

`withdrawReply` takes a claim back if nothing was sent for it. It needs the retry ID of that
claim and works only while the row is `intended`. The row is then as it was before the
claim, and anybody with the grant can claim it again.

If the process dies between the claim and the send, the row stays `intended`. Nothing frees
it after a time. Only a repeat by the same actor or a reply in the prompt of the host can
end it.

### Access to decisions

The store checks no grant. Call it only from the trusted host, as
[local-decisions.ts](../local-decisions.ts) does after its own checks. Every writing step
commits on its own and is `Blocked` inside a caller's transaction or on a restored copy.

A claim writes one `tessera_audit` row with the action `write.answer` in the same
transaction. The row names the decision and holds no text of the question or the answer. A
repeat or a refused claim adds none in the store. A withdrawal keeps the row of its claim
and adds none, so this row alone does not prove that a reply was sent.

See the [store tests](postgres-decisions.test.ts) for each refusal and state.

## Triggers

Migration `013_triggers` adds three tables and the sequence `tessera_trigger_reads` for the
[rules](../core/trigger.ts) that start or refresh a run.
[postgres-triggers.ts](postgres-triggers.ts) holds every step on them.

| Table | Content |
| --- | --- |
| `tessera_trigger_claims` | The one start that was claimed for a rule and an object, with its actor, command, state and number of attempts. |
| `tessera_trigger_evidence` | The newest evidence that a rule saved for a linked run: the head commit, the workflow runs and the number of the read. |
| `tessera_trigger_decisions` | What was decided about each object. A row holds IDs, words of fixed lists and a time, but no title, text or name. |

`claimStart` commits the command before anybody submits it, so a repeated call after a crash
gives the same command again. It refuses a new claim at a limit of the rule. `settleClaim`
ends a claim as `started` if its run exists and as `cancelled` otherwise.

Take a number with `nextRead` before each read of the host. `recordEvidence` ignores a write
whose number is not higher than the stored one, so a slow read cannot replace a newer one.

The store checks no grant, so call it only from the trusted host. Every step commits on its
own and is `Blocked` inside a caller's transaction or on a restored copy. No code removes a
row. Plan for this growth.

## Browser checks

Migration `014_browser_checks` adds one table for the
[browser checks](../api/README.md#browser-checks).
[postgres-browser.ts](postgres-browser.ts) holds every step on it.

| Table | Content |
| --- | --- |
| `tessera_browser_checks` | One row for each project and operation: the run, the execution, the digest of the check, the candidate, the owner with its lease, the address, the opened page and the one result. |

`beginCheck` decides what a call may do with its operation:

- `new`: the call owns the check for 150 seconds by the clock of the database.
- `running`: another call owns the check, and its lease is not over.
- `abandoned`: the lease is over and there is no result. The call becomes the owner, but it
  only cleans up and settles the check.
- `settled`: the check has a result. The call gets this result again.
- `conflict`: the operation belongs to another check, candidate, run or execution.

`saveIntent` stores the address before the page opens, and `saveTarget` stores the page before
the first action. With them the next owner can find a page that was left open. `settleCheck`
stores the result once, and nothing changes it afterwards. A call that lost the check cannot
write to the row any more.

The row holds the local address of the gate and the identity of the page with the process and
the profile of the browser. The result repeats none of them. No column holds text that was read
from the page. The digest covers the input of the check, but the input itself is not here.

The store checks no grant, so call it only from the trusted host. Every step commits on its
own and is `Blocked` inside a caller's transaction or on a restored copy. No code removes a
row. Plan for this growth.
