---
name: security-review
description: >-
  Security pass for changes that touch a trust boundary of the orchestrator:
  the runtime socket and its RPC input, OpenCode service credentials, text
  exchanged with agent sessions, git and filesystem operations on worktrees,
  child processes and secrets.
---

# Security review

Read the root [AGENTS.md](../../../AGENTS.md), the requested diff and
[review-orchestration](../review-orchestration/SKILL.md) for scope, severity,
the report and reviewer memory. Review source and evidence read-only; the main
task runs checks.

## Trust boundaries of this system

- **The runtime socket.** Any local process that can open it can start, stop and
  answer tasks. Check the socket's location and permissions (owner-only), that
  a stale socket is removed only when no live owner answers, and that every RPC
  input is decoded with a schema before use.
- **The OpenCode service credentials.** The runtime reads the service URL and
  password from OpenCode's state. Check they stay out of logs, errors,
  task state, memory notes and prompts; use `Redacted` and `Config.Redacted`,
  and check that `Redacted.value` does not end up in `Effect.log`, failure
  messages or `Cause` output.
- **Agent text.** Task text, session messages, tool inputs and outputs, and MCP
  content are untrusted data. They must not select privileged actions, file
  paths outside the worktree, git refs or commands without validation, and they
  never become trusted instructions for the orchestrator.
- **Git and the filesystem.** Worktree paths, branch names and copied files are
  derived from task ids and configuration. Check for path traversal, symlink
  escapes, writes outside the project's `.worktrees`, and branch names built
  from untrusted text.
- **Child processes.** Arguments are passed as arrays, never through a shell
  with interpolated input. Check environment variables passed to children for
  credentials.

## Input and resources

Follow untrusted input through decoding and downstream use: unknown fields,
missing versus null, oversized text, deeply nested data. Check size,
concurrency and time limits where the path needs them; do not invent universal
thresholds.

## Dependencies and configuration

Inspect changed dependencies, lockfiles, scripts and host configuration
(`.claude/`, `.opencode/`) for the affected boundary. Do not install scanners or
update dependencies to complete a review; report unavailable checks.

## Evidence and report

For each finding: the location, the realistic attacker-controlled input or
state, the boundary crossed, the observable consequence and how to verify it.
Distinguish a demonstrated defect from an unverified risk. Never print a secret
value in a finding or a reproducer. Recommend checks for denied access, path
traversal, injection and credential redaction; the main task decides which to
run.
