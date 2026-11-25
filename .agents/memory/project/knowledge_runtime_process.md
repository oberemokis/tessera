---
name: Runtime process pitfalls on macOS
description: Unix socket path limit, single-owner socket handling and startup checks observed with the previous runtime process.
metadata:
  type: reference
  modified: 2026-11-25
---

## Confirmed fact

- A Unix socket path on macOS is limited to about 104 bytes. With a longer
  state directory `listen` fails with `EINVAL`, or binds a truncated path that
  clients cannot reach. The default `~/.local/state/<app>/runtime.sock` fits.
- The previous runtime treated a socket that answers a connect probe as owned
  by a live process and refused to start; a socket that refuses the probe was a
  leftover from a crash and was removed. Two processes starting at the same
  moment can both see no socket; a lock file in the state directory serialized
  autostart attempts.
- A detached child started from the plugin keeps the OpenCode process as its
  parent until that process exits.
- The startup check made an unattended `git commit` in a temporary repository
  with the user's global Git config to detect signing prompts that would hang
  delivery.

## Why

These failures look unrelated to their cause: a long test path breaks only on
macOS, and a race at autostart erases a live socket.

## How to apply

Keep state and socket paths short; in tests use a short temporary directory
such as `/tmp/oso-<n>` rather than a deep scratch path. Serialize process
startup with a lock and probe the socket before removing it.

Sources: previous implementation at commit `b1eae7a` (`src/rpc-server.ts`,
`src/spawn-runtime.ts`, `src/runtime.ts`) and a live probe on 2026-11-25.
