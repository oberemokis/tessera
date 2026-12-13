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
