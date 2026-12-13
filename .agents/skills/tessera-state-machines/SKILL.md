---
name: tessera-state-machines
description: "Model or validate pure state transitions, event replay, stale commands and competing terminal decisions."
---

# State machines

Read docs/execution.md. List states, legal events, guards, outcomes and forbidden transitions. Separate domain events from observations and side-effect requests.

Express transitions as pure functions over decoded values. Supply time and identity as inputs. Check expected versions, distinguish duplicates from conflicting decisions, and make invalid transitions visible.

## Verify

Replay versioned histories, duplicate events and both orders of cancellation versus completion. Compare final state and emitted intents. Keep library candidates experimental until they meet the same cases.

## Example

A late completion may be recorded as evidence without changing an already final cancellation into success.
