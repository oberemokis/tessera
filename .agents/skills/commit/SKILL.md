---
name: commit
description: >-
  Prepare or create a Git commit on main in this repository: explicit staging,
  inspection of the staged content, checks on what is committed, and an English
  result-style message that explains why. Use when asked to commit or right
  before an already-authorized commit. Does not authorize a push.
---

# Commit a change

Read the root [AGENTS.md](../../../AGENTS.md) and honor the current task scope.
Create the commit only when the user asked for it or the task already covers
it. Loading this skill does not authorize a push.

## Inspect and stage

1. Inspect `git status --short`, `git diff`, `git diff --cached` and relevant
   untracked files. Identify the one logical change and preserve unrelated work,
   including someone else's staged changes.
2. Review the content to be committed, not only the file names. Exclude
   credentials, tokens, personal paths, transcripts, build outputs and unrelated
   files. Update the owning documentation in the same commit when agreed
   behavior changes.
3. Stage explicit paths or hunks. Do not use `git add .`, `git add -A` or
   `git commit -a`. For renames include both paths.
4. Read `git diff --cached` and run `git diff --cached --check`. One change per
   commit: if the subject needs "and", split it. Reviewer memory notes go in
   their own commit.

## Validate the committed state

Apply the [validation guide](../work/references/validation.md) and the required
review (correctness for code, see review-orchestration). Checks must cover the
staged content: if unstaged edits touch a checked file or its dependency, the
working-tree result does not prove the staged state. Do not stash or reset
someone else's changes to get there. After formatting or fixes, restage only
the intended paths and rerun the affected checks.

## Write the message

```text
Result in one English sentence, no trailing period

Why the change was made this way: the problem, the constraint or the
decision behind it. What changed is visible in the diff; do not list files.
```

- The subject states the result, at most 72 characters, no type prefix and no
  scope prefix.
- The body explains the reason; wrap at 72 characters. Omit it only when the
  subject already says why.
- No task numbers, no AI or tool attribution, no co-author trailers.

## Create and verify

Pass multi-line messages through `git commit -F` with a quoted heredoc or a
file so the shell cannot alter them. Use the configured Git identity: never
pass `--author` or set `GIT_*` identity variables. Never bypass hooks
(`--no-verify`); if a hook fails, fix the cause and commit again. If a commit
command fails, inspect `HEAD` and the status before retrying: a wrapper failure
does not prove that no commit exists. Do not amend a pushed commit.

Verify the new hash, subject, author, changed paths and the remaining working
tree. Report the hash and subject, the checks run and any limitation.
