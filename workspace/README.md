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

## Stage execution

[executeStage](execution.ts) takes a trusted harness profile, host configuration,
a fresh authorization check and a lazy workspace acquisition. Check the stage
before setup and bind the second check to the actual checkout and current
lease. The caller owns scoped release, including denial after acquisition.
Use stable canonical directories and trusted host binaries.

| Route | Filesystem | Processes | Network | Tools |
| --- | --- | --- | --- | --- |
| local | Host permissions | Host | Host | `pwd`, `list` |
| worktree | Managed checkout, host permissions | Host | Host | `pwd`, `list` |
| sandbox | macOS write denial, host reads | Host | Host | `pwd`, `list` |
| container | Read-only workspace and root, private runtime mounts | Private PID namespace | Docker `none` (loopback only) | `pwd`, `list` |

`fixed-tools` accepts no caller arguments, shell or additional entry points.
`read-only` applies to workspace files, not private device or memory mounts.
`private-pid` and `network-none` require the container. Unsupported controls
block setup. Isolated routes must run a positive command and observe a denied
directory creation in a disposable directory before acquisition. A failed
launch never switches providers.

Enable the macOS adapter only where sandbox-exec is permitted. Docker needs
a trusted local daemon, absolute trusted PATH entries, a non-root user and a
trusted local image ID with `/bin/pwd`, `/bin/ls` and `/usr/local/bin/node`.
The fixed container probe requires PID 1, only the loopback interface and
EROFS on mkdir in the mounted directory. No pulls.
Run the optional integrations with `TESSERA_TEST_SANDBOX=1` on permitted hosts
or `TESSERA_TEST_CONTAINER=1` with a local `node:24-alpine` image.

## Candidate checkpoints

Use [checkpoint](checkpoint.ts) on a quiescent leased checkout. Supply approved
new paths, immutable artifact SHA-256 references and the next stage. The
private content address covers the checkout identity, original base, HEAD,
index entries, regular file bytes and modes, and those inputs. Keep the ID
with authorized evidence. No Git index or branch is written. Use small
trusted source trees; symlinks, hard links, empty directories, environment
files and unapproved additions block capture.

`compareCandidate` requires the current lease and artifact digests. Only
`matches: true` admits previous evidence. Inspect changed paths (including index-only edits) or restore
to a new private directory to compare bytes. `restore` checks the digest
and returns source files, the saved index listing and resume metadata. It never writes a Git index.

After confirmed termination, release the writer separately. Pass fresh
trusted session, block and retention facts to `dispose`. Archive verifies
the private snapshot and keeps the checkout. Cleanup requires the exact
released generation and unchanged managed tree at a reachable base. Keep
dirty, external, blocked or uncertain trees. Never force Git removal.
Quiesce direct filesystem writers throughout inspection and removal.
Reconcile an uncertain removal against Git before retrying.

## Verified local delivery

[deliveryPlan](delivery-plan.ts) replays the [engineering route](../workflows/engineering.ts)
against fresh, authenticated receipts and verified evidence. Supply the registered
project, a dedicated source branch, the target branch, approval ID and the
configured specification directory with its before and after Git tree IDs
(`null` for absence). The approval digest binds these inputs, the checked base,
the exact candidate commit and the acceptance reference.

Pass [integrate](delivery.ts) a trusted authorization function. It must check
the operator and live policy against the full [approval scope](../policies/approval.ts)
and return `{ scope, decision }` from the consumed approval's `retry` check.
Access is required before inspecting a receipt and again before dispatch.
Both checks must identify the same operation. Keep private state and the
local reflog intact across restarts.

The [Git adapter](delivery-git.ts) verifies the approved specification trees
and requires the checked base as the sole parent immediately after the Git
tree header. Both branches must be direct local refs with simple lowercase
names. Keep the target out of all checkouts and serialize checkout changes
during delivery. Git locks the source and target together, checks their tips
and advances only the target. No index, working file or remote is updated.

An atomic directory rename publishes the complete receipt. A retry can
reconcile Git even if the original writer stopped midway through the file.

- `integrated` returns the delivered revision. `observed` is the current
  target, which may have moved since that operation.
- `blocked` preserves both sides. Resolve conflicts separately, verify the
  resulting candidate against the new base and obtain a new approval and
  operation before writing again.
- `uncertain` keeps the [private intent](delivery-log.ts). A retry never
  dispatches twice. Without a receipt, recovery requires both the
  expected tip and the operation's unique reflog marker. If either is missing,
  reconcile externally before any further write.
