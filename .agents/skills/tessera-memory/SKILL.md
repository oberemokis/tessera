---
name: tessera-memory
description: "Decide whether and how to preserve a reusable engineering fact across Tessera sessions. Excludes execution status and product storage design."
---

# Memory

Search existing project docs and notes. Prefer the owning document for accepted decisions, tests for regressions and session context for pending work.

When persistence is requested, keep verified project facts in .agents/memory/ with a short index, topic, date, exact source, applicable versions and a way to recheck. Keep private preferences outside the repository.

## Verify

Replace stale claims rather than stacking conflicting notes. Never store credentials, raw chats or task status. Revalidate notes against the checkout before acting.

## Example

An SDK packaging constraint with a reproducible probe is reusable; a list of files edited today is not.
