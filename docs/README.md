# Product documentation

OpenCode Orchestrator is a harness for coordinating agent work across OpenCode
sessions and Git worktrees. LLMs propose plans and actions; deterministic code
validates them, controls execution and verifies results.

## Reading order

1. [Architecture](architecture.md) — flat modules, responsibilities, dependency
   boundaries and Effect composition.
2. [Execution and recovery](execution.md) — the intended task lifecycle,
   persistence boundaries, cancellation and verification.
3. [Decisions and open questions](decisions.md) — accepted choices, proposals
   and the evidence needed before implementation.

## Status and ownership

The implementation is being rewritten. The module directories currently contain
documentation only; the repository has development tooling but no working
harness. These documents describe the intended design, not implemented
guarantees.

This documentation owns product architecture. Module READMEs give local
responsibility summaries; [AGENTS.md](../AGENTS.md) owns contributor instructions.
Keep summaries consistent with these documents.

The external *Agent Harness Architecture Design v0.1* dated 2026-12-02 is a
design input. Its PostgreSQL, DBOS and server-MVP proposals are not accepted
merely by appearing in that document.
