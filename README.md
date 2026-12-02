# OpenCode Orchestrator

A harness for coordinating tasks across OpenCode sessions and isolated Git
worktrees.

## Layers

These directories document the planned responsibilities of the system. They
currently contain documentation only; each layer is a logical boundary within
the harness, not a separate process or published package.

| Directory | Responsibility |
| --- | --- |
| [core](core/README.md) | Shared domain contracts and pure state transitions |
| [orchestration](orchestration/README.md) | Planning, scheduling and task coordination |
| [runtime](runtime/README.md) | Execution engine adapters, starting with OpenCode |
| [state](state/README.md) | Durable execution state and recovery records |
| [memory](memory/README.md) | Reusable knowledge and cross-session context |
| [policies](policies/README.md) | Execution permissions, limits and decision rules |
| [workspace](workspace/README.md) | Task worktrees and workspace lifecycle |
| [events](events/README.md) | Event delivery between system components |
| [evaluation](evaluation/README.md) | Result verification and acceptance evidence |
| [observability](observability/README.md) | Logs, metrics and execution traces |
| [agents](agents/README.md) | Agent roles, capabilities and configuration |
| [workflows](workflows/README.md) | Task routes, stages and completion criteria |
| [api](api/README.md) | External commands, queries and human interaction |

LLMs may propose plans and actions; deterministic code validates them and
controls execution and state transitions. OpenCode handles execution within a
session, while the harness coordinates work across sessions.

The initial implementation should establish a sequential OpenCode workflow.
DAG scheduling, additional execution engines and richer memory remain future
extensions. Runtime platform and storage-driver choices remain open.
