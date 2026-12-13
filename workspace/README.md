# Workspace

## Private project roots

Configure `/.tessera/local/` in the project's root `.gitignore` and commit
the rule before setup. [Provisioning](roots.ts) verifies the effective rule
and rejects tracked local paths. It never edits the index or ignore files.

Call `registerProject` on a trusted canonical main checkout. Keep the
registration outside private overrides. Pass it to `provision` with the
current directory. A linked checkout must match the common Git directory,
worktree list and reverse pointer. Pass the returned paths to children.
All tasks share `.tessera/local/state/` and allocate sibling trees under
`.tessera/local/worktrees/`.

The developer must own the checkout and private roots. The checkout and
`.tessera` may be readable but not writable by others. Local directories
require owner-only access. macOS extended ACLs fail closed; Linux relies on
POSIX mode and ACL mask semantics. Use trusted local filesystems and stable
ancestors. These checks do not sandbox a hostile same-user process racing
path replacements. Revalidate before reuse; callers must confine individual
file operations and protect against symlinks below these roots.

## Responsibilities

- Create and locate the Git worktree assigned to a task.
- Track workspace ownership and associate it with task executions.
- Inspect changes and expose references to produced artifacts.
- Recover existing workspaces and clean them up according to explicit
  lifecycle rules while preserving user work.

## Collaboration

[Orchestration](../orchestration/README.md) requests workspace operations,
[runtime](../runtime/README.md) executes in the assigned directory, and
[policies](../policies/README.md) govern permitted operations.

A worktree isolates working files; process and tool permissions require their
own enforcement.
