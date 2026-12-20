---
name: tessera-review-coordination
description: "Coordinate independent delivery reviews of one candidate, reconcile findings and decide whether review is complete. Excludes a single self-review."
---

# Coordinate independent review

Freeze the base and candidate, including tests and intended untracked files.
Record the tree or snapshot digest and check results. Identify the author and
required reviewers before dispatch. The controller owns the final decision.

## Assign

Use [delegation](../tessera-delegation/SKILL.md) for each independent
read-only assignment. Every reviewer follows [review](../tessera-review/SKILL.md)
and the same approved quality rules. Cover correctness and quality for code,
test sensitivity for tests and security for trust boundaries. One qualified
independent reviewer may cover several areas. Run separate reviewers in
parallel only on the same frozen inputs and within the shared budget.

## Reconcile

1. Require reviewer, scope, candidate, verdict, findings, evidence and gaps.
   Reject stale reports. An unavailable or incomplete required review leaves
   the decision pending. Never count the author's own review as independent.
2. Group duplicates by root cause and trigger. Keep source reviewers, locations,
   evidence, impact, justified severity and one correction owner. Trace conflicting claims against
   the contract and a focused check. Record the reason for dismissing a claim.
3. A supported BLOCK prevents publication. Stop for the owner on unresolved
   WARN. Approve only when all required areas are complete and clear. Never
   vote away a finding. Review approval does not grant permission to push.
4. For corrections, return one list to the writer under the existing
   [correction budget](../tessera-agent-escalation/SKILL.md). Rerun affected
   checks and repeat independent review on the new snapshot before commit.

## Example

A successful replay test and a duplicate-write trace may cover different
crash windows. Compare dispatch and receipt times before resolving the conflict.
