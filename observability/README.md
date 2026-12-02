# Observability

Planned home of operational visibility into the harness.

## Responsibilities

- Emit structured logs, metrics and traces.
- Correlate activity across tasks, attempts, sessions and workspaces.
- Make decisions, state transitions, retries and failures inspectable.
- Expose timing and usage information without recording credentials or secrets.

## Collaboration

All execution layers provide diagnostic signals.
[Events](../events/README.md) can supply notifications, while
[state](../state/README.md) retains the authoritative execution records.
Diagnostics support investigation; they do not replace recovery state.
