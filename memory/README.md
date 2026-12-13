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

This directory describes a product layer. Repository-development notes live in
[`.agents/memory/`](../.agents/memory/project/MEMORY.md).
