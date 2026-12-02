# Runtime

Planned home of adapters to agent execution engines, starting with OpenCode.

## Responsibilities

- Create and locate engine sessions and submit work.
- Observe execution progress, retrieve results and request cancellation.
- Translate engine-specific responses and failures into harness contracts.
- Preserve the identifiers needed to reconnect to an existing execution.
- Expose enough status information for reconciliation after a lost connection
  or harness restart.

## Collaboration

[Orchestration](../orchestration/README.md) controls task progression;
runtime handles the engine interaction for each attempt. A timeout or lost
connection requires status reconciliation before assuming execution stopped.

This logical layer covers execution adapters; the long-lived harness process
composes multiple layers. Additional engine adapters are a future extension.
