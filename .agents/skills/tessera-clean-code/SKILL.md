---
name: tessera-clean-code
description: "Improve readability of Tessera code or assess names, branching, nesting, duplication and abstraction costs."
---

# Clean code

Read the public operation top to bottom. Name data by domain meaning and functions by outcome. Keep success paths linear; return early on invalid input. Put related decisions next to their data.

Separate policy from I/O. Extract a function when it names a meaningful step, isolates an invariant or removes genuine duplication. Keep a single obvious expression inline. Avoid wrapper classes, pass-through helpers and speculative generalization.

## Verify

Read the result without private context: can a new contributor locate intent, failure behavior and ownership? Remove comments that merely repeat identifiers. Use the Effect guide for effectful composition.

## Example

Replace handle(data, true) with a domain operation such as resumeRun(runId). Retain separate functions if starting and resuming have different safety checks.
