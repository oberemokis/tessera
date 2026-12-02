# Workspace

Planned home of task workspace isolation and lifecycle management.

## Responsibilities

- Create and locate the Git worktree assigned to a task.
- Track workspace ownership and associate it with task executions.
- Inspect changes and expose references to produced artifacts.
- Recover existing workspaces and clean them up according to explicit
  lifecycle rules while preserving user work.

## Collaboration

[Orchestration](../orchestration/README.md) requests workspace operations,
[runtime](../runtime/README.md) executes in the assigned directory, and
[policies](../policies/README.md) govern permitted operations.

A worktree isolates working files; process and tool permissions require their
own enforcement.
