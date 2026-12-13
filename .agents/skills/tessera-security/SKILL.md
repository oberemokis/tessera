---
name: tessera-security
description: "Assess authorization, secrets, untrusted input, runtime access, subprocesses and worktree or MCP trust boundaries."
---

# Security

Identify the actor, resource, action and all paths to the same effect. Trace untrusted data from decoding to the operation. Start from docs/specs/security.json.

Require least privilege and current authorization before lookup, replay or dispatch. Bind approvals to exact inputs and targets. Check alternate tools, child grants, path containment, environment exposure and log redaction.

## Verify

Verify denied, revoked and retried operations leave no unauthorized effects or disclosed history. Fail closed when mandatory isolation is unavailable. Record residual risks without exposing credentials.

## Example

A worktree separates files, not process privileges. A read-only profile with an unrestricted shell cannot guarantee read-only execution.
