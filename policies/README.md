# Policies

## Scoped access

Run [authorize](access.ts) before lookup, dispatch and every retry. Supply
the requested actor, project, action and opaque target ID separately from a
trusted Effect that resolves current facts. Bind the operation to the returned
scope. A failure blocks the operation; an earlier success is not a token.

The resolver owns authentication, project selection, resource ownership,
the actual operation, stage and environment. Supply the complete grant
lineage from root to child for the authenticated actor. Each grant must
match the exact context. Reviewers can read a repository; implementers
can also write and start executions. Every ancestor must allow the action.

Report every reachable tool by its effective capability on this same target.
Reject routes with unknown coverage, broader targets or unrestricted tools
such as shells. The adapter must enforce that inventory; policy evaluation
does not sandbox processes or discover hidden tools.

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
