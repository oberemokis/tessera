---
name: tessera-task-creation
description: "Create, split or reconcile Tessera backlog contracts and GitHub issues. Excludes product run creation and executing existing issues."
---

# Create a task

Read [task ownership](../../../docs/tasks/README.md) and the [schema](../../../docs/tasks/task.schema.json).
Search both backlog and open/closed issues by intended result, source pointer and marker.
Update an existing contract instead of duplicating it. A planning request stops at a draft.

1. Choose one independently verifiable outcome. Assign the next unused area ID (A-06) or child ID (A-06.1).
   Never recycle IDs. Preserve parent criteria and explain the split.
2. Copy the shape of an adjacent task. Cite requirements using repository paths
   with JSON Pointers. Separate observations, assumptions and unresolved questions.
   Specify owner, artifact paths, prerequisites, failure behavior and independent checks.
   Include positive, negative and recovery examples where relevant. Pair each check
   with a permanent ID such as A-06:AC-01. Start with empty evidence.
3. Validate with `bun run tasks draft <path>`. Inspect the combined dependency and
   parent completion graph before publication. Newly discovered gaps, debt and design
   changes are proposals until explicitly promoted. Never add proposal blockers to planned work.
4. Append to the backlog. Publish using the [issue format](../../../docs/tasks/README.md#issue-format).
   Include the responsible developer in GitHub Assignees on every issue,
   including proposals and children. Read back the assignment after publication.
   After an ambiguous response, search by exact marker before any retry; stop on duplicates.
   Link native blocked-by edges using the prerequisite's database ID and attach sub-issues
   to their parent. Never make a child wait for its parent to close.
5. Update the issue map and plan links, refresh the digest, validate locally and
   read back every changed issue, label, milestone, criterion and relation. On partial
   failure reconcile by ID and repair missing links only. Report incomplete publication.

Example: missing Windows evidence for an existing transport criterion belongs
on that task. A separate remote deployment experiment is a proposal.
