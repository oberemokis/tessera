---
name: tessera-code-quality
description: "Define, compare or revise Tessera coding rules with the user, or apply agreed code quality criteria to an implementation. For routine cleanup use tessera-clean-code."
---

# Code quality

Working definition: code meets its contract and another developer can read,
explain, verify and change it without asking the author.

## Agree on a rule

Pick one criterion. Read its reference and check the named operation in the
current source. If a link has moved, find the symbol before quoting it.

For a proposal, reply in the user's language with exactly two alternatives.
Use these four short lines, then stop for the user's decision:

```text
A. One rule applied to the example.
B. A different rule applied to the same example.
I recommend [A or B] because [specific benefit and cost].
Which version should we accept, or what should change?
```

Keep the rule, example, counterexample and check together in its English
reference. A revision stays `Draft` until the user explicitly accepts the
wording. Mark only that rule `Approved`. Discussing or accepting a rule does
not authorize changes to the example's source code.

## Write or assess code

Read only the relevant references. Check the status of each rule separately,
even within the same file. Apply `Approved` rules alongside repository
instructions. A `Draft` is a discussion example, never a reason to block a
change. If approval or evidence is missing, say what is unknown.

For each applicable rule, point to a specific decision and its observable
consequence. Prefer the smallest change that makes the intent clear. Use
[clean code](../tessera-clean-code/SKILL.md) for local edits and
[refactoring](../tessera-refactoring/SKILL.md) to preserve existing behavior.

## Report a check

For delivery or independent review, identify the candidate once. For each
applicable approved rule record its reference and heading, location,
`pass`, `violation` or `unverified`, and the evidence or gap. For a violation
include its consequence and a focused way to verify the fix. Keep draft
observations separate. Resolve missing evidence before claiming a pass.
Use [review](../tessera-review/SKILL.md) for the overall verdict.

## References

- [Correctness](references/correctness.md): what must happen or never happen?
- [Readability](references/readability.md): can I follow the steps at a glance?
- [Understandability](references/understandability.md): how do I document
  every function, each contract field and the reasons for surprising decisions?
- [Simplicity](references/simplicity.md): what can I remove without losing meaning?
- [Decomposition](references/decomposition.md): how do I split a feature into
  layers, use and document utilities, and name operations that use `map`, `find` or `reduce`?
- [Abstraction](references/abstraction.md): what can callers safely ignore?
- [Changeability](references/changeability.md): where would I change one rule?
- [Testability](references/testability.md): how would I detect a regression?
- [Consistency](references/consistency.md): does the same concept mean the same thing elsewhere?
