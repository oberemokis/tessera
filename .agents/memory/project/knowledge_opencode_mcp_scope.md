---
name: OpenCode directory-local MCP configuration
description: Confirmed worktree configuration and tool-catalog behavior on OpenCode 2.4.3.
metadata:
  type: reference
  modified: 2026-12-02
---

## Confirmed facts

- An ignored root `opencode.jsonc` with `mcp.servers.gitlab` did not propagate
  to its Git worktree. Two projects' worktrees used global connections instead
  of their roots' disabled or unreachable local overrides.
- Explicitly placing the same non-secret override in a worktree applied it
  there. Directory-scoped MCP status distinguished `disabled`, `connected`
  and `failed` with a connection-refused error.
- Session permissions with a deny-all rule followed by explicit reader
  allows exposed native MCP readers when `execute` was denied, and the same
  readers through Code Mode when `execute` was allowed.
- Removing the YouTrack reader from the Code Mode allowlist removed it from
  the catalog while the permitted GitLab reader still worked. No denied call
  was attempted; this observation does not prove direct denial enforcement.

## Why and how to apply

Activate and verify the selected configuration in the actual worktree before
dispatch. A root configuration, a connected server or catalog filtering alone
does not prove the intended account, data scope or security boundary.
Do not silently copy credentials or overwrite user configuration.

Source: live OpenCode 2.4.3 experiments on 2026-12-02;
[PoC evidence and session locators](../../../docs/mcp-poc.md).
