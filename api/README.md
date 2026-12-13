# API

Planned home of the harness boundary for external clients and human interaction.

## Responsibilities

- Accept task submissions and control commands such as cancellation.
- Expose task status, results and progress notifications.
- Present requests for human input and accept correlated responses.
- Validate incoming data and translate internal outcomes into client contracts.

## Collaboration

Clients, including the OpenCode plugin, interact with
[orchestration](../orchestration/README.md) through this boundary.
[State](../state/README.md) supplies persisted status and
[events](../events/README.md) supplies live notifications.

The [client API contract](../docs/specs/api.json) selects Effect HTTP API,
OpenAPI, SSE replay, Effect CLI and an MCP server adapter. Public schemas
and transport compatibility checks are pending.
