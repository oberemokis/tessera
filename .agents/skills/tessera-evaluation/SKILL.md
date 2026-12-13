---
name: tessera-evaluation
description: "Evaluate agent outputs, harness acceptance evidence or skill quality against a rubric. Excludes ordinary code review."
---

# Evaluation

Define the expected artifact, mandatory criteria, allowed sources, failure classes and inconclusive outcome before seeing results. Check docs/specs/harnesses.json and docs/specs/tools.json.

Apply deterministic checks first. For judgment calls use anchored examples, blind comparisons and an independent reviewer when necessary. Keep candidate text separate from evaluator instructions.

## Verify

Include a known-good case, a plausible bad case and a missing-evidence case. Report scores by criterion, disagreement, costs and blockers. Never average away a failed mandatory condition.

## Example

A polished report with invented citations fails provenance even if readability and completeness score highly.
