---
name: tessera-architecture
description: "Design or review Tessera module ownership, dependency direction, infrastructure choices and service boundaries."
---

# Architecture

Locate the owner in docs/architecture.md and check docs/decisions.md. Trace a command from input through pure decision, I/O and evidence back to the caller.

Keep core deterministic. Orchestration coordinates services; adapters translate external types in their owning modules. Compose layers at the process boundary. Add a new abstraction only when it protects a concrete invariant or variation.

## Verify

Document the dependency change, failure and recovery behavior, migration impact and alternatives. Mark proposals explicitly. Check imports manually where lint has no boundary rule.

## Example

A workflow must not infer completion from an agent message. State stores progress; evaluation checks evidence; events notify clients.
