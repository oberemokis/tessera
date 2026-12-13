# API

Tessera's boundary for local clients and human interaction.

## Local HTTP server

[serveLocal](local-server.ts) acquires two listeners in one Effect scope.
Pass a trusted HTTP handler and settings with `host: "127.0.0.1"` and a
fixed integer `port` from 1024 through 65535. The port identifies the
instance. The exclusive TCP bind serializes recovery and startup for that
port. Both listeners must be ready before a request can reach the handler.
Scope exit disconnects clients and releases the port last.

- macOS and Linux require `directory`: an existing canonical absolute
  directory owned by the effective user with mode `0700`. Use a private
  runtime directory on a local filesystem with trusted ancestors and socket
  hard links. On macOS, use paths without extended ACLs. The full
  `tessera-<port>.sock` path must fit in 103 UTF-8 bytes. The server
  publishes a `0600` socket without replacing an occupant. Only a
  user-owned socket that refuses a connection can be reclaimed. The only
  allowed second link is the same port's verified publication draft left
  by an interrupted start.
- Windows omits `directory`. A [Windows PowerShell 5.1 helper](owner-pipe.ps1)
  requires .NET Framework 4.8 and permission to run the script. It creates
  a fresh single-instance pipe with an owner-only ACL denying network
  logons. It relays one connection at a time to the same loopback listener.
  Rotation interrupts the relay even if its client has stopped reading.
  Losing the helper disables authentication. Start a fresh scope to recover.

The handle supplies `origin`, an IPC `path` and a redacted `token`. Share
these in memory with trusted clients. Send exactly one
`Authorization: Bearer <token>` header and the host and port from `origin`
on both transports.
Use origin-form paths. An `Origin` header, when present, must equal `origin`.
Browser requests are same-origin. Run `yield* server.rotate()` to invalidate
the previous bearer and disconnect open connections, including streams.
Read the new token from the handle after the effect succeeds. Concurrent
rotation fails with `busy`. Each start generates a new 256-bit bearer.

Invalid settings, conflicts, unsafe endpoints and unavailable transports
fail acquisition with `LocalServerError`. Requests with a forbidden target
or origin get 403, missing or invalid credentials get 401. The adapter
consumes the bearer before dispatch. The handler must still validate input
and authorize each operation and event.

## Planned operations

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
