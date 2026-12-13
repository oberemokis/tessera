---
name: tessera-api-design
description: "Design or review Effect HTTP API endpoints, OpenAPI schemas, local transports, SSE and shared CLI or MCP semantics."
---

# API design

Identify the operation, actor, project, authorization rules, request identity and stable response. Check docs/specs/api.json. Keep transport data outside domain decisions.

Decode input with Schema. Map typed failures to documented responses. Reuse the application operation across clients. Bind event cursors to runs and recheck access on replay and live delivery.

## Verify

Test duplicate requests, conflicting payloads, cursor gaps, revocation and events committed between snapshot and subscription. Refresh snapshots when history expires.

## Example

Disconnecting an SSE client removes its subscription, not the underlying execution. Assert both outcomes independently.
