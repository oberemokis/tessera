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

`release` trusts that the writer has ended. Use
[releaseAccounted](allocation.ts) to require proof that all
[native work](../runtime/README.md#native-background-work) of the execution is
accounted for. It runs the given `account` once under the lease lock. A
submission needs the same lock, so no prompt can start in between.

An account names its execution and holds the decision on each of its attempts
that submitted work. The lease is released only if every decision is `advance`.
Otherwise the call fails with `WriterOutstanding`, which holds the first other
decision. An account without attempts fails in the same way, with a `wait` for no
unit. An account of another execution fails with `LeaseConflict`. The lease stays
in all these cases, and also if `account` fails or is interrupted. Resolve the
cause and call it again. Only tests call these two functions today.

### A checkout that moved

A lease belongs to one checkout, not to a path. If the checkout was moved, or if
another worktree or a symlink took its path, the lease reads and writes no files
there. `checkpoint`, `compareCandidate`, `renew`, a delivery and the submission of a
prompt fail. `dispose` removes nothing and returns `retained`.

- To go on, bring the original checkout back to its path. The same lease works again.
- To give up, confirm that the writer has ended and call `release`. It does not look
  at the checkout and changes no file in it, so it also works if the checkout is gone.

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

The host also passes `verified`, which names the checked work. Never take it from
the delivery input:

- `lease` is the lease of the checkout in which the work was checked. Keep it until
  the delivery ends.
- `checkpointId` names the [checkpoint](#candidate-checkpoints) of the checked
  content. Take it while HEAD is the exact commit that you offer.
- `artifacts` lists the evidence digests of that checkpoint, in the same order.

After the second approval check, and directly before the target moves, the delivery
compares the checkout with this checkpoint. An edit made during a long approval is
therefore found. An edit after the comparison does not change what is delivered,
because the target receives the approved commit and not the files. The lease lock
keeps other Tessera processes out during this time. It does not stop an editor.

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

### Deliver again after a change

`blocked` with the reason `Changed` means that the checkout no longer holds the
checked work, or that the checkpoint was taken at another commit than the one on
offer. A new file that no checkpoint can hold, such as a symlink, also counts as a
change. The target did not move and the edit stays in the checkout. The answer does
not name the changed paths. Use `compareCandidate` or `git status` to see them.

This operation stays blocked, even if you undo the edit. To deliver:

1. Keep the edit and commit it, or undo it.
2. Take a new checkpoint at the commit that you offer.
3. Run the checks again on this content.
4. Get a new approval and deliver as a new operation.

If the checkout holds exactly the checked content again, the old checkpoint still fits.
Then only step 4 is needed.

`DeliveryUnavailable` means that the delivery could not finish a step. For example,
another process holds the lease lock, a Git command fails, the checkpoint archive is
damaged or the lease was released. If this happens during the comparison, the target
did not move, but no outcome was saved. The same operation then reports `uncertain`
and does not try again. Remove the cause, check the target and get a new approval for
another attempt.

## Publishing a branch

A local integration never allows a push. [publishRevision](../orchestration/publication.ts)
sends one accepted commit to one branch as a separate
[host operation](../orchestration/host-operation.ts) with its own approval.
The digest of that approval binds the address, the branch, its expected value,
the commit, the base and the acceptance. The acceptance must belong to the
project and the run of the request, otherwise the answer is `unaccepted`. Call
`previewPublication` before asking for the approval. The preview runs the checks
of a push up to the point where it would be sent. It sends no update, stores no
record and reports the present tip. It also needs read access to the source and
the destination, and fails with `AccessDenied` without it.

`unchecked` names what the preview leaves open, also after a refusal. `approval`
means that it does not ask for the approval. `source-at-host` means that it does
not confirm the source at its host. A push can still be refused for one of them.

No push is enabled by default. `routes` lists the recorded decisions. Each one
enables the pushes of one project to one repository with one account, and
nothing else at the same installation. Any other push is refused as `disabled`.

[The policy](../policies/branch-publication.ts) accepts one branch below
`refs/heads/`, either an expected absence or the expected commit, and a complete
commit ID. A tag, a deletion, a pattern or a second ref has no form here. The
Git remote of the project must push to exactly one address, and that address
must select the configured destination. The push goes to the configured HTTPS
address.

[Git](publication.ts) pushes from a private bare repository, which is removed
when the call ends. No setting, hook or credential helper of the project or the
user takes part in the push. The token is no argument and no output, and no file
stores it. Only a Git command that reaches the host receives it, in its
environment, which the processes that it starts inherit.

The accepted commit is first copied into this repository with its complete
history. Git names each copied object by its own content, so an object with
other bytes than its name promises ends the copy. The checks and the push read
only copied objects. A later change of the project therefore cannot alter what
was checked or what is sent. A commit that did not arrive is refused as
`missing`, unless the branch has moved, which is reported first as `stale`.

The base must be below a branch of the destination. To check this, the branch
tips that the project holds are copied in the same way. Without a copied tip that
contains the base, the push is refused as `base`.

The push names the expected value as a lease. Git counts a lease as a
conditional force, so the push alone would accept a rewritten history. The
check of the history comes before it and refuses everything that is no
fast-forward: the commit must contain the accepted base and the expected tip.
This check reads the copied commits and no commit-graph file, because Git trusts
the parents that such a file claims. A commit with a private path is refused,
also if a later commit removes the path.

Directly before the push, the read access to both repositories and the approval
are checked once more. If one of them has ended, nothing is sent and the reason
is `forbidden`. A [recorded decision](../orchestration/README.md#recorded-decisions)
that has ended gives `disabled`. A check that comes too late or that the store
cannot complete gives [`unconfirmed`](../orchestration/README.md#host-writes).

The read access is also checked after the last look at the branch. A caller who
has lost it receives no receipt, even after a push. The same request returns the
saved outcome once the access is back.

- `published` names the operation that moved the branch.
- `refused` gives the reason if this call saw one. No push was sent, or Git
  reported a refusal and the branch was then not at the commit. Git also prints
  words of the host as a refusal, so every refusal is compared with the branch.
  A route without a recorded decision gives `disabled`. A new command then leaves
  no operation, only an audit entry. Repeat it with the same approval after the
  route is enabled. If the decision ends later in the call, an operation exists and
  the receipt says [`stored`](../orchestration/README.md#recorded-decisions). An
  earlier push keeps its outcome.
- `uncertain` means that the answer was lost, or that Git reported no update and
  the branch is at the commit or cannot be read. This includes a branch that
  already was at the commit when the push arrived. Nothing is sent again,
  because a tip never proves who moved it. Compare `observed` with the commit and
  decide outside this operation.

Known limits:

- The push sends the approved commit and does not look at the checkout. An edit that
  is not part of the commit neither stops the push nor becomes part of it.
- The remote enforces the expected value. A person can still move the branch
  right after the push.
- A protection of the host shows only during the push, never in the preview.
- A process that stops before the push leaves `uncertain`, although nothing was
  sent. Continue with a new request and a new approval.
- A proxy between Git and the host can repeat a request. The lease stops a
  second change, and the host refuses the second copy. The comparison with the
  branch covers this refusal too, so the receipt is `uncertain` if the branch is
  at the new commit or cannot be read. If somebody moves the branch again before
  that read, the receipt says `refused` although the first copy arrived.
- A push whose process was killed can still arrive, because Git runs on without
  it. The receipt `uncertain` can therefore change from `unchanged` to `matches`
  later. A transfer without any byte ends after 60 seconds. The private
  repository then stays in the temporary directory of the system, with the
  copied history.
- The copy needs the disk space of the complete history of the commit. It may
  take two minutes, and a longer one ends in `missing`. Each preview makes a copy
  of its own.
- A shallow project or a partial clone that lacks a part of the history is
  refused as `missing`. The remote of a partial clone is never asked for the
  missing objects. Fetch the complete history first.
- All branch tips are copied together. Damaged or shallow history below one of
  them can therefore refuse the push as `base`, even if another branch contains
  the base.
- The setting `safe.directory` of the user does not apply, so a project that
  belongs to another account of the machine is refused.
- A change with more than 1 MiB of path names is refused as `private`.
- A push address over SSH counts as the approved repository if its host is
  configured in `sshHosts`. The push still goes over HTTPS to the configured
  address. An unknown SSH host is refused as `destination`.
- An account that may bypass the protection of a branch also passes it here,
  and the receipt does not show that. Enable a route only if its account has no
  right to bypass a protection or a ruleset.
- The configured address can lead to another repository after its ID was checked.
  The lease then compares the branch of that other repository.
- A push can start workflows of the host. Decide before a route is enabled
  whether its account may change workflow files.
- The push must start within 30 seconds after the operation was marked as sent.
  The copy of the commit comes before that and does not count, but the copy of the
  branch tips does. A slower check ends in `refused` with `unconfirmed`. Continue
  with a new request. Git then reads the branches again and uploads within 60
  seconds more. An approval or a grant that ends in that time does not stop the
  push.
- The base is checked against the branches that the host listed before the push.
  A host that lists other branches during the push can receive commits below the
  base.
- A process of the same user can read the token from the environment of Git
  while Git runs. Run agents as another user or in a container with its own
  process namespace before a route is enabled. Give such a container no access to
  the temporary directory of the host, which holds the private repository. The
  `sandbox` route only denies writes, so it does not protect the token.
- While a route is enabled, agents must not be able to change the settings or
  the hooks in the Git directory of the project. Git can start programs that
  they name, as the user who runs Git, and such a program could read the token.
  The object store needs no such rule, because every copied object is verified.
- The caller must load the `engineering` record from trusted storage and never
  take it from a client. The publication replays the record, but cannot tell who
  wrote it.
