---
name: tessera-documentation
description: "Update Tessera product docs, decision records, module READMEs and versioned specifications. Excludes inline code comments."
---

# Documentation

Find the owning document via docs/README.md. Put constraints in requirements, proposed mechanics in design, scenarios in verification and unresolved choices in openQuestions.

Update the decision register only for accepted changes. Keep module summaries short and link to the owner. Use stable IDs and JSON Pointers. Avoid copying versions across unrelated guides.

## Verify

Check local links, JSON parsing, manifest coverage, example consistency and named paths. Run bun run lint; Markdown needs manual review. Distinguish scenarios from executed tests.

## Example

A smoke test proves one observed workflow, not recovery after an interrupted external call. State both the observation and the open experiment.
