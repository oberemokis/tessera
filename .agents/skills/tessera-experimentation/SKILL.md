---
name: tessera-experimentation
description: "Design or run a bounded proof of concept to resolve an engineering uncertainty. Excludes production adoption."
---

# Experimentation

State a falsifiable hypothesis, baseline, candidate, acceptance evidence and stop condition. Check open questions in docs/decisions.md and docs/execution.md.

Isolate data and external effects. Pin versions and vary one condition at a time. Capture failures, repeatability and costs. Preserve the baseline until a decision is accepted.

## Verify

Report supported, rejected or inconclusive with evidence and the next discriminating probe. Separate measured behavior from an adoption recommendation.

## Example

Compare pure transitions and a machine library on the same invalid and duplicate events. Compilation alone does not settle replay behavior.
