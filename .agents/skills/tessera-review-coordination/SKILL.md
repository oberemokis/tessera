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

## Shared inputs

Collect the complete diff, new files, relevant source, callers, contract,
rules and actual check evidence once. Use the same immutable bundle for
all roles. Follow the [OpenCode handoff](../../../.opencode/handbook.md#immutable-review-bundle)
for construction, delivery and access checks. Keep individual assignments
and conclusions separate. Record the candidate, bundle version and digest
with each stage ID. Verify them and audit actual access before acceptance.

Treat `NEEDS_CONTEXT` as pending, without a verdict. Validate the gap
and its relevance. Stop if scope, budget or safe access prevents resolution.
For additional evidence, issue a new bundle and obtain fresh independent
returns from all required roles on it. Keep prior findings and history.
Never mix versions or spend a candidate correction on a context request.
Reject out-of-scope attempts even if they return no data. Verify isolation
before redispatch. On resume reconcile pending operations first.

## Reconcile

1. Require reviewer, scope, candidate, verdict, findings, evidence and gaps.
   Reject stale reports. An unavailable or incomplete required review leaves
   the decision pending. Never count the author's own review as independent.
2. Group duplicates by root cause and trigger. Keep source reviewers, locations,
   evidence, impact, justified severity and one correction owner. Trace conflicting claims against
   the contract and a focused check. Record the reason for dismissing a claim.
3. A supported BLOCK prevents publication. [Resolve warnings](#resolve-warnings)
   before approval. Require all areas complete and clear. Never vote away a
   finding. Review approval does not grant permission to push.
4. For corrections, return one list to the writer under the existing
   [correction budget](../tessera-agent-escalation/SKILL.md). Rerun affected
   checks and repeat independent review on the new snapshot before commit.

## Resolve warnings

During authorized delivery, reproduce a WARN with a focused check. When
the contract determines the fix and the change fits the assigned scope,
return it to the sole writer without waiting for owner input. Reserve a
correction first. Rerun affected checks and obtain fresh independent
verdicts from every required reviewer on the updated bundle. Record the
finding, fix and verification. Never turn WARN into approval locally.

If new evidence alone resolves a misunderstanding, issue a new bundle
and repeat all required reviews without charging a code correction.
A review-only request never authorizes edits. Keep the issue pending for
the owner if resolution needs a policy decision, broader access, changed
scope, risk acceptance or extra budget. Do not retry without progress.

## Example

A successful replay test and a duplicate-write trace may cover different
crash windows. Compare dispatch and receipt times before resolving the conflict.
