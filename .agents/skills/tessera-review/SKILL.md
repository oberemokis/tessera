---
name: tessera-review
description: "Review a Tessera diff, staged change or outgoing commit range for correctness, design, contracts, readability, tests and security."
---

# Review

Pin the base and head or staged tree. Read the goal, complete diff, callers and actual checks. Review only the requested scope. Do not edit during a review-only request.

Trace one success and likely failure paths. Inspect types, Effect execution and cleanup, retries, authorization, readability, comments and test sensitivity. For trust boundaries apply tessera-security. Use independent reviewers when requested; label self-review accurately.

## Review scope

For code or tests first check [approved rules](../tessera-code-quality/SKILL.md)
against the exact diff. Select the relevant perspectives:

- [Correctness](../tessera-correctness-review/SKILL.md) for runtime paths and invariants.
- [Test sensitivity](../tessera-test-review/SKILL.md) for changed tests.
- [Security](../tessera-security/SKILL.md) for grants, data or trust boundaries.

These are responsibilities a reviewer can combine. For independent delivery
reviews the controller [coordinates findings](../tessera-review-coordination/SKILL.md).
Reviewers return their own evidence without launching other reviewers.

## Verify

Report concrete trigger, location, impact, fix and verification by severity. Deduplicate. BLOCK on demonstrated critical harm, WARN on material unresolved risk, otherwise APPROVE. State gaps. Recheck affected findings after fixes.

## Example

A test that only asserts shutdown was called misses a replaced primary error. Require evidence of both failures and their order.
