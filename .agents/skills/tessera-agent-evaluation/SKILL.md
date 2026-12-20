---
name: tessera-agent-evaluation
description: "Compare development agents, model variants or delivery routes on reproducible tasks. Excludes single-candidate acceptance and non-agent benchmarks."
---

# Evaluate agents

Use [evaluation](../tessera-evaluation/SKILL.md) and
[benchmarking](../tessera-benchmarking/SKILL.md). Define the role, baseline,
single change, quality floor, cost limit and stop condition before dispatch.
Confirm authorization for the providers, inputs and total experiment budget.

1. Select sanitized cases with known outcomes: valid work, plausible defects
   and missing evidence. Freeze inputs, tools, grants, skill versions and
   checks. Keep reference answers out of agent context. Use fresh isolated
   sessions and disposable checkouts. Never claim or publish live issues.
2. Interleave repeated runs. Record actual model, variant, skill activation,
   elapsed time, tokens, billed cost when known, corrections and failures.
   Retain refusals, skipped checks and timeouts with their causes.
3. Run deterministic checks first. Blind independent judges to model identity.
   Record disagreements separately. For reviewers count confirmed misses and
   false findings. For writers compare first-pass acceptance and rework.

## Verify

Report sample sizes, variation and limits by role. Divide total measured cost
including failures by accepted tasks; report no estimate when none pass or
cost is unknown. Reject a candidate that fails a mandatory criterion.
Withhold a recommendation if mandatory evidence is missing. Require approval
before changing live routing.

## Example

A fast reviewer misses a known duplicate dispatch. Report the missed defect
alongside latency even when every other case passes.
