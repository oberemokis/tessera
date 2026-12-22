---
name: tessera-git
description: "Prepare a requested commit or push, inspect staged content and verify the resulting revision. Excludes read-only history questions."
---

# Git

Inspect branch, status, staged and unstaged diffs, recent commits and the intended remote. Preserve unrelated work. Prefer main for Tessera. Stage explicit paths or hunks. Never include secrets or generated local state.

Review the exact staged content. Run git diff --cached --check and relevant checks. For code changes, review correctness before committing. Use one logical change per commit, a concise English result subject and a body explaining why. Respect hooks and configured identity.

## Queue authorization

One explicit owner request can cover commits and pushes throughout a
single run. In [parallel delivery](../../../.opencode/handbook.md#parallel-delivery)
record the capacity and worktree assignments. The controller integrates one
reviewed candidate at a time. Recheck a changed base before publication.
Record the request reference, run, repository, original
selector, branch, remote ref, permitted actions and limits. Track commit
and push separately. Include implementation and evidence commits only
within the authorized scope. Neither a selector nor commit authority
implies push authority.

On resume and before each action, verify the original request, current
target, issue eligibility, intended paths, remaining limits and revocation
state. Reuse matching authority without another prompt. Stop before any
ungranted action, on drift or if the grant cannot be verified. Never carry
it to a new run, selector or destination. End it on cancellation, expiry,
revocation or completion. Reconcile an uncertain result before retrying.

## Verify

Verify the hash, paths and remaining status. Require explicit push authority
and review the full outgoing range each time. Exclude unrelated commits.
Resolve [warnings](../tessera-review-coordination/SKILL.md#resolve-warnings)
before committing. A pending review, unresolved WARN or BLOCK prevents
publication. Verify the remote ref and report the pushed range.

## Example

If the index contains someone else's work, isolate the requested paths or clarify ownership. Never clear the index to simplify a commit.
