# Policies

Planned home of deterministic execution rules and resource limits.

## Responsibilities

- Decide whether an action is allowed for a task, agent and workspace.
- Define concurrency, time, retry and usage limits.
- Identify actions that require a human decision.
- Return explicit decisions and reasons that can be recorded and inspected.

## Collaboration

[Orchestration](../orchestration/README.md) checks policy before dispatch;
[runtime](../runtime/README.md) and [workspace](../workspace/README.md)
apply supported controls at their execution boundaries.

Usage estimates and observed spending are distinct from hard limits, which
require enforcement by the execution engine or provider.
