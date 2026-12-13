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

Pass the ordered mandatory references from the trusted workflow as the third
argument to `startExecution`. They form part of request identity. Every start
and replay checks current access and content integrity for the supplied
objects and earlier pins in that run. `EvidenceUnavailable` blocks progress.
The journal transaction pins each object by project, run and sequence. A pin
survives grant revocation and expiry for the lifetime of the journal row.

Collect expired uploads per owner at READ COMMITTED. Collection skips locked
objects and rechecks pins after locking. No automatic purge of journal history
or streaming of objects larger than memory is provided.
