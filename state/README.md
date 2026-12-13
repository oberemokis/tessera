# State

Planned home of durable execution records.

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

PostgreSQL with `@effect/sql-pg` is selected; domain schemas, migrations and
the storage service implementation remain to be designed.
