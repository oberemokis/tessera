---
name: tessera-context
description: "Gather task context, compact a session or hand off work across agents, worktrees or restarts."
---

# Context

Identify the checkout, revision, dirty paths, current request, constraints and required inputs. Use lean-ctx when available, otherwise permitted scoped searches. Verify excerpts against exact source before editing.

Keep user corrections, decisions, pending operations, blockers and evidence references. Compress repeated exploration first. Label stale, missing and contradictory material. Stop dependent actions if a required input cannot be recovered.

## Verify

For a handoff give the next action, paths, versions, checks and uncertainties. Recheck actual state on resume before repeating any operation. See docs/specs/context.json.

## Example

Two worktrees can share HEAD but have different code. Verify the diff in the target tree before relying on a previous result.
