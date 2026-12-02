---
name: OpenCode 2.4.x session API for a runtime
description: Shapes and pitfalls of the OpenCode session HTTP API that a runtime driving worker sessions depends on.
metadata:
  type: reference
  modified: 2026-12-02
---

## Historical observations: OpenCode 2.4.1

- `GET /api/session/{id}/message` pages through the history. The previous
  runtime read it forward with `limit=<n>&order=asc` and followed
  `cursor.next`; on the last page `cursor.next` is `null`, so there is no token
  for "messages after the last one seen". Message ids of messages the runtime
  posts itself were derived by hash and are not monotonic.
- Tool calls live inside `content[]` of an assistant message as parts with
  `tool.name`, `state.input` and `state.status`; a part changes its status in
  place (`running` to `completed`). Plugin and MCP tool calls go through the
  codemode `execute` tool, and their input appears in
  `state.metadata.toolCalls` only after completion.
- `GET /api/event` is one shared server-sent event stream for the whole service
  and may drop events; it is not a reliable log.
- `GET /api/session/active` lists busy sessions; `/openapi.json` describes the
  API of the running service.
- With an expired OpenAI login a worker turn ends within seconds with a
  `provider.auth` error, which looks like a stage that ended without a report.

## Confirmed observations: OpenCode 2.4.3

- The live `/openapi.json` exposes ascending/descending message history and
  optional type filtering. Recheck paging against this version rather than
  assuming the older cursor behavior above.
- Explicit `ses_` IDs on session creation and `msg_` IDs on prompt submission
  support replay. One live repeated create/prompt sequence returned the same
  session and yielded one user message and one research execution.
- `POST /api/experimental/session/{id}/wait` returned an empty successful
  response. Do not require JSON from every successful endpoint.
- An assistant `provider.auth` failure remained in history while the session
  summary read `succeeded` after prompt replay and an interrupt request.
  The cause of the summary transition was not isolated; the summary alone
  does not establish a successful stage.
- Native MCP parts use `name: "<server>_<tool>"`. Code Mode parts use
  `name: "execute"` and retain inner calls in `state.metadata.toolCalls`.
  A missing-file result had outer status `completed`, metadata `error: true`
  and inner status `error`; inspect nested results, not just outer completion.

Source: live OpenCode 2.4.3 OpenAPI and session histories on 2026-12-02;
[PoC evidence and session locators](../../../docs/mcp-poc.md).

## Why

A runtime that polls sessions by cursor, or trusts the event stream, either
duplicates or loses observations after a restart.

## How to apply

Treat the message history as the source of truth and key observations by part
id plus status. Do not rely on the event stream for correctness. Check the
model's login with a short prompt before diagnosing a "silent" stage. Read
`/openapi.json` of the pinned version before using a new endpoint.

Sources: previous implementation at commit `b1eae7a` (`src/opencode.ts`,
`src/opencode-schemas.ts`, `src/reconcile.ts`) and `docs/first-delivery.md` at
commit `06690fa`; live runs on OpenCode 2.4.1, 2026-11-24 and 2026-11-25.
