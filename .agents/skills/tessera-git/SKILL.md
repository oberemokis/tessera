---
name: tessera-git
description: "Prepare a requested commit or push, inspect staged content and verify the resulting revision. Excludes read-only history questions."
---

# Git

Inspect branch, status, staged and unstaged diffs, recent commits and the intended remote. Preserve unrelated work. Prefer main for Tessera. Stage explicit paths or hunks. Never include secrets or generated local state.

Review the exact staged content. Run git diff --cached --check and relevant checks. For code changes, review correctness before committing. Use one logical change per commit, a concise English result subject and a body explaining why. Respect hooks and configured identity.

## Verify

Verify the hash, paths and remaining status. Only push on explicit request after reviewing the full outgoing range. BLOCK stops publication; WARN waits for the user. Verify the remote ref and report the pushed range.

## Example

If the index contains someone else's work, isolate the requested paths or clarify ownership. Never clear the index to simplify a commit.
