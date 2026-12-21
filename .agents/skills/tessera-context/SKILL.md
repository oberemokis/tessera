---
name: tessera-context
description: "Gather task context, compact a session or hand off work across agents, worktrees or restarts."
---

# Context

Identify the checkout, revision, dirty paths, current request, constraints
and required inputs. For research use lean-ctx when permitted, otherwise
follow the role's fallback rules. Verify excerpts against exact source
before editing. Independent reviewers use only the supplied bundle and
project instructions. They request missing evidence with `NEEDS_CONTEXT`.

Keep user corrections, decisions, pending operations, blockers and evidence references. Compress repeated exploration first. Label stale, missing and contradictory material. Stop dependent actions if a required input cannot be recovered.

## Agent handoff

Reserve context for tool results and the response before selecting inputs.
Send the goal, applicable criteria, constraints, exact revision and diff
identity, allowed project skill paths and evidence pointers first. Include
operation IDs and outstanding effects on resume. Trim exploration and
duplicate logs before source evidence. Report an unmet budget if essential
material cannot fit or be retrieved within the grant.

Keep reviewer context independent of author conclusions and other reviewers'
verdicts. Redact private data before any provider transfer. Follow the
[delegation contract](../tessera-delegation/SKILL.md) for a worker assignment.

## Verify

For a handoff give the next action, paths, versions, checks and uncertainties. Recheck actual state on resume before repeating any operation. See docs/specs/context.json.

## Example

Two worktrees can share HEAD but have different code. Verify the diff in the target tree before relying on a previous result.
