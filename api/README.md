# API

Tessera's boundary for local clients and human interaction.

Start with [local installation and recovery](#local-installation-and-recovery).

## Local HTTP server

[serveLocal](local-server.ts) acquires two listeners in one Effect scope.
Pass a trusted HTTP handler and settings with `host: "127.0.0.1"` and a
fixed integer `port` from 1024 through 65535. The port identifies the
instance. The exclusive TCP bind serializes recovery and startup for that
port. Both listeners must be ready before a request can reach the handler.
Scope exit disconnects clients and releases the port last.

- macOS and Linux require `directory`: an existing canonical absolute
  directory owned by the effective user with mode `0700`. Use a private
  runtime directory on a local filesystem with trusted ancestors and socket
  hard links. On macOS, use paths without extended ACLs. The full
  `tessera-<port>.sock` path must fit in 103 UTF-8 bytes. The server
  publishes a `0600` socket without replacing an occupant. Only a
  user-owned socket that refuses a connection can be reclaimed. The only
  allowed second link is the same port's verified publication draft left
  by an interrupted start.
- Windows omits `directory`. A [Windows PowerShell 5.1 helper](owner-pipe.ps1)
  requires .NET Framework 4.8 and permission to run the script. It creates
  a fresh single-instance pipe with an owner-only ACL denying network
  logons. It relays one connection at a time to the same loopback listener.
  Rotation interrupts the relay even if its client has stopped reading.
  Losing the helper disables authentication. Start a fresh scope to recover.
  The relay keeps one pipe instance and disconnects it after each exchange,
  so a client that reads on gets `EPIPE` instead of an end of stream. Decide
  by HTTP framing: stop at the declared length or final chunk, and treat an
  earlier `EPIPE` or end of stream as a lost response. A response without
  either, such as the 400 for a malformed request, cannot be confirmed as
  whole over the pipe.

The handle supplies `origin`, an IPC `path` and a redacted `token`. Share
these in memory with trusted clients. Send exactly one
`Authorization: Bearer <token>` header and the host and port from `origin`
on both transports.
Use origin-form paths. An `Origin` header, when present, must equal `origin`.
Browser requests are same-origin. Run `yield* server.rotate()` to invalidate
the previous bearer and disconnect open connections, including streams.
Read the new token from the handle after the effect succeeds. Concurrent
rotation fails with `busy`. Each start generates a new 256-bit bearer.

Invalid settings, conflicts, unsafe endpoints and unavailable transports
fail acquisition with `LocalServerError`. Requests with a forbidden target
or origin get 403, missing or invalid credentials get 401. The adapter
consumes the bearer before dispatch. The handler must still validate input
and authorize each operation and event.

## Guided HTTP API

Run [migrate](../state/migrations.ts) and then
[migrateGuided](../state/postgres-guided.ts) on the same PostgreSQL database.
Provide [localOperations(session)](../local-api.ts) to [serveApi](http.ts)
in a scope with the PostgreSQL layer. Each server binds one bearer to one
trusted actor and project. The host checks current permissions through
`session.allow` and the guided host, including on retries. Its `prepare`
callback resolves a task and optional profile to the plan, base, policy,
approver, expiry and configuration snapshot. It can supply `inputEvidence`
(the operator's stored artifact digest) and `externalPath` (a canonical,
clean linked checkout of this project outside its root at the proposed base).
Only the trusted host selects these inputs. Tessera pins the evidence when
it records the approval request. The developer must own the external root.
Group or other write access and macOS extended ACLs block use. Tessera
checks the Git identity before review, at allocation and again after runtime
lookup and authority resolution. The first prompt requires the approved HEAD
and a clean Git status; corrections can keep prior edits. Tessera holds the
writer generation through commit or rollback, checks expiry after inspection
and audits a refusal as `checkout`, `access` or `policy` when the grant is
otherwise valid. The lock coordinates Tessera writers only. Stop independent
edits before dispatch. Omitting `externalPath` selects a managed slot;
allocation waits for approval.

The guided host must publish changes to caller, assignment, access, runtime
registration and capabilities atomically with a new `authorizationRevision()`
value. Use a monotonically increasing bigint, constant only for immutable
bindings. Tessera compares the revision before resolving authority and after
the last dispatch checks. A mismatch blocks submission and records `stale`.
An explicit identity refusal records `forbidden` with actor `unresolved`
under the stored request. A failed lookup leaves the outcome uncertain.

Supply `issues` on the guided host to let a start name an issue. Tessera calls
it with the project and the authenticated actor. Before a step gives work to
the agent, it passes the actor who started the run. Return an
[issue source](../memory/README.md#captured-repository-issues) that checks the
access of that caller alone, because its answers are shown to them. Omit
`issues` when no start may name an issue: such a start then returns 503. A run
with a stored issue is blocked when the host stops offering `issues`. Its
approval and resumption return 503, and its next step for the agent stops with
`Uncertain`. Rejecting, pausing and cancelling still work.

A terminal step records the external writer generation. After commit,
Tessera releases that reservation and keeps the checkout and its files.
Cancellation of submitted work waits for a terminal runtime observation.
If cleanup was interrupted, run `stepGuided` on the committed terminal
ticket again. A replay cannot release a replacement writer. When cleanup
fails after a cancellation through the API, the server logs an error with
the execution ID and a failure category. The caller may see only a generic
failure, such as a 403, 500 or 503, so watch for this entry. A request that is
interrupted before cleanup starts may leave none, and so may a server that
stops before cleanup ends.

A crash inside a filesystem operation can also leave a `.lock` directory.
In that case a replay stays blocked. Reconcile it offline:

1. Stop project workers and prevent restarts. Confirm the lock holder has
   exited and any submitted runtime operation has stopped. Never infer
   termination from lock age or a disconnected client.
2. Read the committed step's `lease` (active work) or `retire` (terminal
   cleanup). In the main checkout's `.tessera/local/state/`, locate
   `lease-<hash>`, where `<hash>` is the lowercase SHA-256 of the exact
   UTF-8 checkout path without a newline. Check the receipt's generation,
   Git identity and request against that execution. `writer-<identity>` must
   point to this receipt. Only terminal cleanup can leave the marker or
   both records absent.
3. If ownership is uncertain or the records disagree, leave the lock in
   place. Otherwise use `rmdir` on just the empty `lease-<hash>.lock`
   directory. Keep both records and the checkout intact. Resume from the
   committed cursor with one worker. Reconcile a submitted operation on its
   original session; never submit it again. Verify any terminal cleanup.

Return `undefined` for an unknown selection. Keep the resolver read-only.
The server rechecks the
task grant after preparation, even for an unknown profile. It checks the
grant and frozen profile again after resolving approval authority. If
access expires while a start waits for a lock, a 403 hides the conflict.
Reusing a key for another task requires access to both tasks.

Fetch `GET /openapi.json` with the same credentials or use
`HttpApiClient.make(ClientApi, ...)`. Both use [ClientApi](contract.ts).
Each route calls [Operations](operations.ts). Other adapters must decode
the same schemas and bind the same authenticated session.

- `POST /v1/start` takes a v1 `StartExecution` with `expectedVersion: 0`
  for a new run. The server freezes the selected plan and opens approval.
  The optional `issue` names the issue to work on as `<alias>#<number>`, for
  example `widgets-a#7`. A web link is refused. The host captures the issue
  once, before the run exists, and stores it with the run. A repeated request
  returns the first receipt, even after the issue was edited. A new request ID
  can start another run from the same issue. The server asks for the grant on
  the task first, so a caller without it gets 403 and no host is asked. An
  unknown alias returns the same 403 as a repository without access. For a new
  start, a confidential issue or task and an issue with an internal note return
  the same 503 as a number that does not exist. The optional `inputs` names
  imported [images and documents](#images-and-documents) for the agent.
- `POST /v1/decisions` lets the assigned approver `approve` or `reject`.
  The caller must match both the frozen plan and the current assignment,
  including on retry. Rejection ends the execution without granting work.
- `POST /v1/control` lets the operator `pause`, `resume` or `cancel`.

Send JSON with `schemaVersion: 1` and a fresh `requestId` for each command.
Keys are scoped to one actor and project. All v1 identifiers, including
the host's approver ID, are limited to 128 characters.
The response contains the request ID and a ticket. For decisions and
controls, send the ticket's project, run, execution and digest, with its
`cursor` as `expectedVersion`. This cursor counts guided steps, including
pauses, independently of the journal sequence. Retry an uncertain response
with the same payload and request ID to recover the original
[receipt](../state/README.md#client-command-receipts). A committed denial
returns 403 again. Losing access to the original action also returns 403,
even when the retry changes the payload. Project auditors can look up
each decision or control by its own request ID before any retry.

Under `/v1/projects/{projectId}` the following `GET` routes expose:

- `/runs/{runId}/executions/{executionId}/status`: ticket, phase and optional
  final evidence reference. Use `/plan` in place of `/status` for one
  committed view of the plan, base revision, approver, expiry, ticket and
  effective public settings (profile, orchestrator, checks and response length).
  `contextVersion` is the ticket digest of the frozen launch, independent
  of the step cursor. `workspace` identifies the managed execution slot
  or external Git checkout by ownership and opaque ID, without a path.
  `pendingDecision` is `accept-plan` while waiting, otherwise `null`.
  `inputEvidence` is an optional reference. Reading the plan does not
  grant access to the bytes. For a run from an issue, `issue` names the
  installation, repository ID and number, the captured `version` and `ready`.
  It holds no text of the issue and does not show the `sourceDigest` of `/source`.
  The server asks the host of the issue to confirm the caller's access on every
  read. If the access is refused or cannot be confirmed, `issue` is `"withheld"`
  and the rest of the plan is still shown.
  `ready` is `true` once a trusted review settles every captured statement.
  `ready: false` alone does not [block an approval](#runs-from-an-issue).
  Both views show the [files of the run](#what-the-plan-and-the-status-show) in `inputs`.
- `/tasks/{taskId}/configuration`: current public settings for the optional `profile`
  query parameter, without source paths or rejected inputs. Changes here
  apply to new starts; use `/plan` when reconnecting.
- `/artifacts/{ownerId}/{digest}`: authorized bytes as `application/octet-stream`.
- `/issue-runs?issue=`: the runs of the project that started from one issue,
  each with its execution, actor, request ID and profile. Encode the number
  sign of the reference as `%23`, as in `widgets-a%237`. A run is listed only if
  the caller may read its `/status`. An empty list does not say whether the issue
  exists.
- `/runs/{runId}/executions/{executionId}/source`: the captured issue of an
  execution with the start that named it, its version, the time of the capture
  and the brief with its quotes. `sourceDigest` is the digest of the stored record,
  which [an approval can name](#runs-from-an-issue). `current` tells whether the
  host still holds the captured content. An execution without an issue returns
  404, and so does one whose text was [removed](#remove-the-captured-text).

Both issue routes check the caller's access to the repository on every call, and
again after the audit row is written. If the access ended by then, the server
records the refusal and shows nothing. If the reference of `/issue-runs` names
another issue by then, the answer is 503. An unknown alias returns 403, like a
repository without access, and so does `/source` once the alias of the stored
issue left the configuration. A removed text is the exception: `/source` returns
404 for it without asking the host of the issue.

After the last answer of the host, `/source` and `/plan` check that the store still
holds the same record. If its text was removed by then, `/source` returns 404. If the
record was replaced, `/source` returns 503. `/plan` shows `issue: "withheld"` in both cases.

`/source` also returns 403 once the issue became confidential or got an internal
note. GitLab can hide single comments. There `/source` returns 503 once the issue
has more comments than Tessera reads or became another object, because an unread
comment may be internal. On GitHub such an issue is shown with `current: false`.

`POST /v1/source-removals` [removes the captured text](#remove-the-captured-text) of
one execution for good. It has fields and a receipt of its own.

Invalid input returns 400, invalid credentials 401, denied access 403 and
missing resources 404. Hidden artifacts also return 404. A 409 `Conflict`
has reason `request` for key reuse with changed input, for another removal of a
text that is already removed or for the request ID of another removal, `version` for a
stale ticket, wrong digest or invalid transition, `inputs` for a start whose
[files](#images-and-documents) are too large together, or `source` for an approval
that the [issue of the run or the record that it names](#runs-from-an-issue)
blocks. A reply to a pending decision has [reasons of its own](#send-a-reply). The server checks the
current role before reporting a stale ticket or a blocked approval, and before
it asks the host of an issue. A decision or control with no verifiable execution
returns 403, just like a role denial. Refresh status before a new action. Command
bodies over 64 KiB return 413, as does an imported file over 10 MiB. Unsupported
media types return 415. Internal failures return 500 or 503.

See the [running-server tests](../local-api.test.ts) and
[client interface requirements](../docs/specs/api.json).

### Runs from an issue

Tessera checks the stored issue again before work on it begins or goes on:

- `approve` needs access to the repository, an unchanged issue and a brief
  without a conflict, an open question or an unreviewed comment. A title and a
  description without a review do not block it. The plan then shows
  `ready: false`, so the approver can decide whether to have them reviewed.
- `resume` needs access only. So does each step that allocates a workspace,
  opens a session or sends work, for the actor who started the run.
- `reject`, `pause` and `cancel` never ask the host of the issue, so a run can
  always be stopped. A session that already runs is still observed.

A check of the access reads the header of the issue, not its comments. If the
issue became confidential, also as a task, or its alias left the configuration,
the access counts as lost. `/source` then shows no text, and the run cannot be
approved, resumed or handed to an agent, but it can be cancelled. An internal note
is found only when the comments are read, so it blocks `/source` and `approve`, but
not `resume` or a handoff. The same holds for comments that GitLab may hide and
Tessera could not read: `/source` and `approve` return 503.

Before you approve, read `/source` and send its `sourceDigest` with `approve`. The approval
then counts only for the record that you read. If the stored record has another digest, or the
run has no issue, the answer is 409 with reason `source`, and the host of the issue is not
asked. A repeat of an accepted approval that sent the field gets 503, not 409, while its
record is replaced or lost. Without the field the approval binds the record that is stored at
that moment, and the answer does not tell you that it was replaced after you read it. A
`reject` with the field returns 400.

An approval records the content version that it accepts and the digest of the stored
record. If the stored issue is replaced afterwards, even under the same version, it is
no longer the approved one: `/plan`, `/source` and `resume` return 503, and the next
step for the agent stops.

Approvals from before schema 015 recorded the version alone. The upgrade gives each of
them the digest of the record that is stored at that moment, if it has the same version.
Tessera therefore trusts that nobody replaced the record between such an approval and the
upgrade. If no stored record has the approved version, the approval keeps no digest and
its issue is refused like a replaced one. Cancel such a run and start a new one.

A command without access returns 403, and one without an answer from the host
returns 503. An approval or resumption also returns 503 if the stored issue is
[missing or damaged](../state/README.md#sources-of-runs), or is not the one that
was just checked. None of these outcomes stores the command, nor does a conflict
with reason `source`. The same request can be sent again once the cause is gone.
The audit row of such a conflict has the event `source`, and that of a stale
version has `conflict`.

A new start from an issue is an exception. Tessera asks the host again before it releases
the receipt, so the start can be committed and still return 403 or 503. The same request
returns the receipt once the host confirms the access.

A step stops with `Denied` or `Uncertain`. Each `Denied` handoff leaves an audit
row with the action `execution.handoff`, the actor who started the run and the
granted operation, but no text of the issue. A check without an answer leaves none.

A step that hands work to the agent asks for the issue first. Tessera then asks the
current policy, whatever the host answered, and saves a withdrawal of the approval that
happened meanwhile. An error of the policy replaces an error of the host check. A step that
is interrupted while the host is asked, for example by a timeout, saves the withdrawal as
well and still ends as interrupted. An interruption that arrives during the policy check
waits for it. The step can then end with `Denied` or `Uncertain` beside the interruption.

A step saves no withdrawal in three cases:

- The server stops while the host is silent. If the authority returns before the next step,
  the old approval counts again.
- The policy check itself fails, for example because the database cannot be reached. The old
  approval then counts again in the same way.
- The authority is withdrawn and returns before the policy check, for example while the host
  is still silent. Tessera does not notice this withdrawal.

After a conflict with reason `source`, read `/source` again:

1. If it returns 404, there is no record to name, and `/plan` tells why. Without `issue` the
   run has none, so approve without `sourceDigest`. With `issue: "withheld"` the text was
   removed, so the run cannot be approved. Reject it.
2. If `sourceDigest` is not the one that you sent, review the record that is shown now
   before you approve with its digest.
3. If `brief` lists `conflicts` or `questions`, or counts `unreviewedComments`,
   have the brief reviewed on the trusted host and approve again.
4. If `current` is `false`, reject the run and start a new one. The captured
   issue never changes, so a review cannot bring the run up to date.

Known limits:

- The text of an issue is untrusted. It does not reach the prompt by itself,
  because the host adapter owns the prompt.
- An edit between the check and the commit of an approval passes.
- One step can still go out right after access ended.
- A caller who may decide on the run but has no access to the issue can tell whether a digest
  is the stored one, because only a wrong one gets 409. A wrong digest and a refused access
  leave an audit row. A 503 leaves none.
- A `resume` that waits for a silent host saves no withdrawal of the approval. The run stays
  paused.
- The GitLab reader was checked only against a controlled server. Keep its
  route switched off: register no reader for a GitLab installation.

See the [issue tests](../local-issues.test.ts) for complete exchanges.

### Remove the captured text

A captured issue can hold text that must not stay, such as a password or personal data.
Remove the text of one execution with the [terminal client](#terminal-client):

```sh
bun api/cli.ts remove-source --project PROJECT-a --run RUN-guided --execution EXEC-one \
  --request REQUEST-removal --reason 'The issue named a customer'
```

This cannot be undone. The run, its journal, the identity of the issue, the version and the
digest of the record stay.

Other clients send `projectId`, `runId`, `executionId`, `requestId` and `reason` to
`POST /v1/source-removals`. The session supplies the actor. The reason has 1 to 500
characters and must not be blank. U+0000 or a lone surrogate in it returns 400. Tessera
stores it beside the emptied record and does not check it for secrets, so never repeat the
removed text there.

`session.allow` must grant `removeSource`, and the guided host must allow `read` on the
execution. No other grant includes `removeSource`. If the `session.allow` of an existing host
allows operations that it does not know, check its rule before the upgrade. Without both
grants the answer is 403, whether or not the run exists. With both, an unknown run and a run
without an issue return 404. A run whose start commits while the removal runs can return 404
too. Send the same request again then.

Tessera asks for both grants again after it wrote the audit entry and once more after the
commit. If one ended before the commit, the text stays. If one ended during the commit, the
text is removed. The answer is 403 in both cases. Send the same request again once both
grants are back to get the receipt.

The receipt holds `runId`, `executionId`, `contentVersion`, `sourceDigest` and `removedAt`
in milliseconds since the Unix epoch. Repeat an uncertain request with the same request ID
and reason to get the same receipt. Any other request after the removal returns 409 with
the reason `request`. A request ID belongs to one removal of an actor in a project, so its
use for another execution returns the same 409 and removes nothing.

A damaged record can be removed like any other, because the damage may be the very reason to
remove it. The receipt then holds the stored version and digest, which the text did not have
to match.

Each permitted request leaves one audit row with the action `write.removeSource`, the run and
the execution, unless the database fails. Its event names the outcome:

| Event | Outcome |
| --- | --- |
| `write` | The text was removed now. |
| `replay` | The same request had removed it before and got the first receipt. |
| `conflict` | 409: another request removed the text, or the request ID belongs to another removal. |
| `absent` | 404: the run is unknown or has no issue. |
| `lost` | 503: the run named an issue, but its record is missing. |

A 403 leaves one row with the result `denied` that names neither the run nor the request ID.
If the grant ended during the commit, the row of the outcome stays beside it. No row holds the
reason.

If the database fails, the answer is 503, nothing is removed and there is no row. The exception
is a commit that went through and lost only its answer. Then the text is removed and its row
exists, and a repeat of the same request returns the first receipt.

Afterwards the readers and commands answer like this:

| Reader or command | Answer |
| --- | --- |
| `/source` | 404 (`missing`) |
| `/plan` | The plan with `issue: "withheld"`. The host of the issue is not asked. |
| `/status` and `/issue-runs` | As before |
| `approve`, `resume` and a repeated start | 503 (`unavailable`) |
| `reject`, `pause` and `cancel` | As before |
| The next step that hands work to the agent | It stops with `Uncertain`. |

A damaged record is not a removed one: `/source` and `/plan` still return 503 for it.

Limits of a removal:

- Tessera removes a text only on request. There is no period after which it does so.
- A removal does not stop an agent that already works. It stops the next handoff, so cancel
  the run if it should not go on.
- A step that asks the host about its issue looks at the record again after the host allowed
  the handoff and the current policy was checked. It stops with `Uncertain` if the record was
  removed or replaced meanwhile. If the host refuses, it still stops with `Denied`. A removal
  or replacement in the short time between this look and the prompt has the effect of one
  right after the prompt: the handoff happens and the next one stops. No text of the issue
  reaches the agent through this.
- A removal does not check whether the caller may read the issue at its host. The two grants
  decide alone, and the receipt shows the version and the digest.
- The history of the executor, such as an OpenCode session, is out of reach. So are the
  files of the checkout, the output of a terminal and the issue at its host.
- Backups are out of reach as well. A restore from before the removal brings the text back
  until you [repeat the removal](../state/recovery.md#repeat-the-removals-of-captured-texts).
- PostgreSQL can keep the old row on disk until a vacuum, and longer in archived logs.
- The version and the digest that stay are not salted, and the version is a digest of the
  content too. Somebody who knows the rest of the record can test guesses for a short secret
  against both, so replace a leaked secret in any case.

## Images and documents

A run can give the agent PNG and JPEG images and PDF documents. Import each file first, then
name its reference in the start. The import only stores the file. An agent receives it when an
approved run sends its prompt.

### Import a file

Use the [terminal client](#terminal-client):

```sh
bun api/cli.ts import ./screenshot.png --project PROJECT-a
```

It prints the `type`, the `size` in bytes and a `reference` of the form
`ACTOR-owner/<sha256>`: the actor who owns the file and the digest of its bytes. The reference
holds no file name, and the client never sends the path. The same bytes from the same actor
always have the same reference.

The client reads only a regular `.png`, `.jpg`, `.jpeg` or `.pdf` file below its working
directory. A link must lead to such a file of the same type below that directory. To import from
another project, start the client there with the [launch flags](#launch-flags).

Other clients send the bytes as `application/octet-stream` to
`POST /v1/projects/{projectId}/inputs?type=image/png` and receive
`{ ownerId, digest, type, size }`. The type is `image/png`, `image/jpeg` or `application/pdf`.

The host must grant the import: `session.allow` receives the operation `importInput` with the
project. Without the grant the answer is 403, which says nothing about the file.

A file has these limits:

- An image has at most 3,932,160 bytes, and no side is longer than 2000 pixels. Reduce a larger
  photo or screenshot before the import. Tessera never converts a file.
- A PDF has at most 10 MiB and is not encrypted.

A file that cannot be used returns 422 with one reason, such as `{ "input": "Pixels" }`, and
nothing is stored:

- `Size`: the image has too many bytes. A PDF over 10 MiB returns 413 instead.
- `Type`: the file is empty or does not start like a file of the stated type.
- `Pixels`: a side of the image is longer than 2000 pixels.
- `Encrypted`: the PDF contains the name `/Encrypt`, even if only as text.
- `Damaged`: the file is incomplete, or its structure contradicts itself.

The terminal client reports each of these only as `invalid`, as it does a path that it refuses.
Check the limits above to find the cause. An accepted file can still be unreadable for a model,
because the import decodes neither the picture of a JPEG nor the pages of a PDF.

An import is kept for at least 30 days, and importing the file again extends that time. A run
does not extend it. Afterwards the file can be collected, even if a run still needs it.

### Start with files

Add `:required` or `:optional` to each reference. The import does not print this part. A
required file blocks the run if it cannot be sent, and an optional one is left out:

```sh
bun api/cli.ts start --project PROJECT-a --task TASK-a --profile guided \
  --run RUN-files --execution EXEC-files --actor ACTOR-owner --request REQUEST-files \
  --input 'ACTOR-owner/<first-sha256>:required' --input 'ACTOR-owner/<second-sha256>:optional'
```

`POST /v1/start` and `/tessera-start` of the [OpenCode plugin](#opencode-commands) take the same
references as a list in `inputs`. The `start` tool of the MCP server has no such field, because
only a person decides which file a model receives. The `--input` of the `ci` commands is
something else: a `<name>=<value>` pair for a workflow.

Name 1 to 8 files. Their order is the order in which the agent receives them. The same content
cannot appear twice, even under two owners. The server reads each file with the access of the
actor who starts the run, and it refuses the whole start in these cases:

- 404 or `missing`: a file does not exist, is not readable for this actor or is not a usable
  input. The answer does not tell which file or why. An optional file is no exception.
- 409 or `inputs`: the files together have more than 20 MiB.
- 409 or `request`: the request ID was used with another list or another order.

### What the plan and the status show

`/plan` lists the files in `inputs` with `digest`, `type` and `required`. It names no owner. To
open a file with `evidence`, an approver needs its reference and read access to it.

`/status` shows in `inputs` which files were selected for the prompt:

- `sent` lists the files to send. It is empty while a required file is missing.
- `omitted` lists the optional files that are left out, each with its reason.
- `missing` lists the required files that block the run, each with its reason.

The field is absent before the first selection and after the run failed or was cancelled. The
selection of such a run stays in the journal only.

The reasons are:

- `Unavailable`: the file was collected, or the actor who started the run lost access to it.
- `UnsupportedType`: the model or the [runtime adapter](../runtime/README.md#stage-negotiation)
  does not take this type.
- `Budget`: the file does not fit the estimated rest of the context window. Required files are
  counted first.

Every step before the prompt reads the files and the abilities of the model again. A changed
selection is saved first, and only a later step with the same selection sends it. While a
required file is missing, a step stops with `Evidence` and sends nothing. If the actor lost
access, grant it again. If the file was collected, its owner can import it again under the same
reference. You can also cancel the run.

### Paths and chat attachments

A file dropped into a terminal only types its path, and a path in a prompt or an issue is plain
text. An attachment in an OpenCode chat belongs to that chat. Tessera imports neither of them. An
attachment on a `/tessera-*` command is refused with a hint to import the file instead.

### Known limits

- The token cost is an estimate without the system prompt of OpenCode. If the provider still
  refuses the prompt, the attempt fails.
- Tessera checks that OpenCode stored the same files that were sent. What a provider does with an
  image afterwards, such as scaling it, is not visible.
- If OpenCode compacts the session, a file may no longer have been in front of the model. The
  attempt then counts as failed.
- Access that ends after the prompt was claimed for sending does not stop that prompt.
- If access or the abilities of the model change before every step, each step saves a new
  selection and nothing is sent.

See the [import and start tests](../local-inputs.test.ts) and the
[selection tests](../guided-inputs.test.ts) for complete exchanges.

## Pending decisions

An agent can stop and wait for a person: it asks a question, or a tool call needs a
permission. Tessera lists these native requests of one execution and sends one reply back.
Listing answers nothing. Tessera never answers by itself, not even when a deadline passes.

### Who decides what

There are four authorities, and none of them stands in for another:

| Authority | What waits | Possible reply | Where to reply |
| --- | --- | --- | --- |
| Question in OpenCode | The question tool of the session | A value for every field, or a dismissal | Here, with the grant `answerQuestion` |
| Permission in OpenCode | One tool call | `once` or `reject` | Here, with the grant `answerPermission` |
| Question of an Orca worker | One supervised worker | One text. If the question has options, it must be one of them. | In Orca. The [adapter](../runtime/README.md#decisions-in-orca) is not connected to a product route. |
| Tessera approval | The plan of a run | `approve` or `reject` | [`POST /v1/decisions`](#guided-http-api), by the assigned approver |

Tessera never sends the permanent permission `always` of OpenCode.

A reply to a native request leaves the Tessera approval of the run as it is, whether that is
absent or already consumed. Tessera reads the requirement "coordinator approval disabled and
enabled" as these two cases. Before the plan is approved there is no session, so nothing is
listed.

### Turn the operations on

Both operations are off by default. The trusted host turns them on in three places:

1. Pass `decisions: true` in the options of `openCode` or `openCodeExecutor`. This also
   [refuses projects with saved grants](../runtime/README.md#saved-grants).
2. Set `decisions: { windowSeconds: 900 }` in the `ClientSession`. The value is the time to
   reply in whole seconds, from 60 to 86400. It starts when Tessera stores a request. Any
   other value gives 503. Without `decisions` both operations give 404.
3. Let `session.allow` grant `pending` to list, `answerQuestion` to answer or dismiss a
   question and `answerPermission` to decide about a tool call. No grant includes another
   one. Each also needs the grant of the guided host to `read` the execution.

### List the requests

`GET /v1/projects/{projectId}/runs/{runId}/executions/{executionId}/decisions` returns the
stored `decisions` in any state, the oldest first. Every client sees the same requests:

- `decisionId`, `source` (`opencode` or `orca`) and `kind` (`question` or `permission`).
- `shown`: the question with its fields and choices, or the tool call with its action,
  resources and input. This text comes from a model or a tool, so do not trust it.
- `consequence`: a fixed sentence of Tessera that says what a reply leads to.
- `seen`: the digest of the shown text. A reply must repeat it.
- `deadline`: the end of the time to reply, in milliseconds since the Unix epoch.
- `state`: see [the states](#states-of-a-decision).
- `canAnswer`: whether this client may reply now. It does not look at the deadline, so
  compare `deadline` yourself.
- `receipt`: only for the actor who claimed the reply.

Beside the list, `route` is `tessera` if Tessera shows every open request, and `host-only` if
at least one can only be seen or answered at the host. `missing` names what the adapter
lacks: `decisions`, or a kind of reply that it cannot send.

`/status`, the run snapshot and its events do not change while a request waits. They reach
clients without the grant `pending`, and a view of the whole run must not reveal a question.
Call the list to learn whether something waits.

### Send a reply

`POST /v1/decisions/answer` takes `schemaVersion: 1`, `projectId`, `runId`, `executionId`,
`decisionId`, a new `requestId`, `seen` and one `reply`:

- `{ "kind": "answer", "values": { "<key>": "blue" } }` with a value for every field of the
  question. A field with `many: true` takes a list. There are no default values.
- `{ "kind": "permission", "decision": "once" }` or `"reject"`.
- `{ "kind": "dismiss" }` closes a question without an answer.

The body names no actor, because the session supplies it. The receipt holds `decisionId`,
`requestId`, `state`, `reply` and `recordedAt`, the time of the claim. Read its `state`: a
claimed reply is not always the one that won.

Tessera first saves the reply as a claim, checks the run and the grants again and then sends
it. If two clients reply at once, one claim wins and the other client gets `settled`. Repeat
an uncertain request with the same body and `requestId`: it returns the saved receipt. It
sends the saved reply again only if the request is still open in the same OpenCode process.
While the host does not respond, a repeat whose outcome is not known yet gives 503. Its
receipt stays in the list. If a client disconnects, a reply that has begun still goes on.

A refused reply is not sent. It gives 409 with one of these reasons:

| Reason | Meaning |
| --- | --- |
| `settled` | Another reply was claimed first, or the decision has ended. |
| `otherReply` | The request ID belongs to another reply or another decision. |
| `stale` | The text, plan or grant of the run is not the one of the request, or the run has ended or is stopping. |
| `expired` | The deadline passed before a claim. |
| `invalid` | The request does not take this reply, for example because a value is missing, blank or not offered. |
| `unsupported` | The adapter cannot send this kind of reply, or its host cannot be asked now. |

A missing grant gives 404, like an unknown execution or decision. If a grant ends before the
send, Tessera sends nothing and takes the claim back. If it ends after the send, the reply
took effect, but its receipt is hidden.

### Use a client

The [terminal client](#terminal-client) has two commands:

```sh
bun api/cli.ts decision list --project PROJECT-a --run RUN-guided --execution EXEC-one
bun api/cli.ts decision answer --project PROJECT-a --run RUN-guided --execution EXEC-one \
  --decision '<decisionId>' --seen '<seen>' --request REQUEST-answer --value '<key>=blue'
```

Give exactly one kind of reply:

- `--value <key>=<text>` for a field with one value, and `--item <key>=<text>` for each
  value of a list, in order. Both can stand in one answer.
- `--allow-once` or `--reject` for a permission.
- `--dismiss` to close a question.

The [OpenCode plugin](#opencode-commands) has the same two operations:

```text
/tessera-pending {"runId":"RUN-guided","executionId":"EXEC-one"}
/tessera-answer {"runId":"RUN-guided","executionId":"EXEC-one","decisionId":"<decisionId>","requestId":"REQUEST-answer","seen":"<seen>","reply":{"kind":"permission","decision":"once"}}
```

The [MCP server](#incoming-mcp-over-stdio) has no such tool. Its caller is an agent, and an
agent must not answer in place of a person.

### States of a decision

| State | Meaning |
| --- | --- |
| `pending` | Nobody has claimed a reply. |
| `intended` | A reply is claimed. Its effect is not proven yet. |
| `applied` | The native side has the outcome that the claimed reply asked for. |
| `superseded` | The native side has another outcome, for example from a reply in its own prompt. |
| `cancelled` | The native side closed the request without an answer. |
| `lost` | The wait ended before anybody claimed a reply, for example after a restart of OpenCode. |
| `expired` | A reply came after the deadline. Tessera did not send it, and the native wait goes on. |
| `uncertain` | The claimed reply may have taken effect. Nothing proves or excludes it. |

Only `pending`, `intended` and `uncertain` can still change. `expired` is stored when
somebody replies too late. Until then a late decision still reads as `pending`.

### While the host is away

`host-only` tells you to go to the prompt of the host, because Tessera cannot show or answer
at least one request. This happens in two cases:

- A request has a form that Tessera cannot show. The other requests stay answerable, and
  `missing` stays empty.
- The host cannot be asked: it does not respond, or its executor is missing, was changed or
  offers no decisions. The list then returns the saved decisions with their state and
  deadline, `canAnswer: false` and `missing: ["decisions"]`. New requests are not listed
  before the host answers again.

A new reply to an absent host is refused with `unsupported` and claims nothing, so any
authorized client can answer once the host is back. The deadline does not stop meanwhile.

A host that denies access is not away. Both operations then return 503 (`unavailable`).

### Limits of decisions

- A reply in the prompt of the host still wins if it comes first. The deadline stops only
  the reply through Tessera.
- After a restart of OpenCode the wait is lost. Tessera reports `lost`, or `uncertain` if a
  reply was claimed, and asks nobody again.
- `applied` for a permission can rest on the tool call alone. This proves that the tool ran
  or was refused, not whose reply did it.
- If the answer to a permission reply was lost, the state stays `uncertain` until the tool
  call ends. OpenCode writes a refusal down only after the whole step.
- If the process of Tessera dies between the claim and the send, the claim stays. Only its
  actor can repeat the reply, or somebody answers in the prompt of the host.
- If the first call takes its claim back while a repeat of it sends the reply, the decision
  can end as `superseded`. The native request still takes at most one reply.
- The requests of a child session are not listed. Answer them in OpenCode.
- The plugin writes its results into the inbox of the session. Tessera cannot take this text
  back after a grant has ended.
- Over HTTP a missing grant for one kind of reply looks like an unknown decision. In the list
  the same client sees `canAnswer: false`.

See the [decision tests](../local-decisions.test.ts) for complete exchanges, the
[store](../state/README.md#pending-decisions) for what is kept and the
[adapters](../runtime/README.md#pending-decisions) for what proves an outcome.

## Run progress

Use `GET /v1/projects/{projectId}/runs/{runId}/snapshot` for the committed
execution statuses, journal sequence and cursor. Open `GET` on the same
run's `/events` path with `Last-Event-ID` set to that cursor. Authenticate
both requests, including on reconnect. A run requires the `progress`
permission and read access to every execution in its snapshot.

The [SSE stream](../events/README.md) sends JSON data:

- `snapshot` replaces the view and cursor. It starts streams without a
  cursor and recovers expired positions or missing history.
- `progress` identifies the next committed event by project, run, sequence,
  execution and kind. Apply each position once and persist the SSE `id`
  with the updated view. Request a new snapshot on a gap.
- `ready` confirms attachment at the head without changing the cursor.

A cursor such as `PROJECT-a:RUN-guided:2` resumes after sequence 2.
Sequence zero requests replay from the beginning within the replay window.
Malformed, future or foreign cursors return 400. A closed stream is not
a terminal execution result. Reconnect with the last applied ID and
current credentials. Stop on denied access.

## Terminal client

Run [the Effect CLI](cli.ts) from the repository root with Bun 1.5.0. From any
other directory add the [launch flags](#launch-flags).
The trusted host passes the local server's `origin` and current bearer
in the child process environment as `TESSERA_ORIGIN` and `TESSERA_TOKEN`.
Use the same server's `path` as `TESSERA_SOCKET` for IPC, or omit it for
loopback TCP. A failed IPC connection does not switch transports. Keep the
bearer out of command arguments, shell history and project files.

```sh
bun api/cli.ts --help
bun api/cli.ts config --project PROJECT-a --task TASK-a --profile guided
bun api/cli.ts start --project PROJECT-a --task TASK-a --profile guided \
  --run RUN-guided --execution EXEC-one --actor ACTOR-owner --request REQUEST-first
bun api/cli.ts watch --project PROJECT-a --run RUN-guided
```

Use `--help` after a command for its flags. Negated or false-valued help
flags and oversized request bodies count as invalid input.
`config` and `start` accept
an optional `--profile`. Use `status` and `plan` with the project, run and
execution IDs to inspect the phase and frozen plan. For
`decide --action approve`, `decide --action reject`, `pause`, `resume` or
`cancel`, supply those IDs, the
ticket's `--digest` and `--cursor`, the authenticated `--actor` and a new
`--request`. For a run from an issue, `decide --action approve` also takes the optional
`--source-digest` with the `sourceDigest` that `source` printed, to
[approve only that record](#runs-from-an-issue). With `--action reject` the flag
is `invalid`. On a lost response the [client](cli-client.ts) retries once
with the same identity. If the result is still uncertain, repeat the exact
command. `evidence` takes `--project`, `--owner` and `--digest` from the
project and evidence reference and returns `{ ownerId, digest, base64 }`.

To start [from an issue](#runs-from-an-issue), add `--issue 'widgets-a#7'` to
`start`. Quote the value, because a shell can interpret the number sign.
`issue-runs` takes `--project` and `--issue` and lists the runs of that issue
that you may read. `source` takes the project, run and execution IDs and prints
the captured issue with its brief. `remove-source` takes the same IDs, a new
`--request` and a `--reason`, and [removes that text](#remove-the-captured-text)
for good. A blank or too long reason is `invalid`.

An issue can contain characters that change what a terminal shows. The client
prints control characters, marks that change the direction of text, and line and
paragraph separators as JSON escapes such as `\u202e`, in results, progress and
errors. Each line still parses to the original value, and letters of every script
stay as they are. Look-alike letters and other invisible characters are not marked.
A tool that prints a parsed value, such as `jq -r`, prints the original characters.

`trigger list --project PROJECT-a` prints what the [trigger rules](#triggers)
decided. `trigger refresh` has them judge one object now, for example after a
missed delivery:

```sh
bun api/cli.ts trigger refresh --project PROJECT-a --repository widgets-a --object issue/7
```

An ignored or deferred object is an answer with exit code 0, so read `result` and
`reason`.

Successful commands print one JSON result to stdout. `watch` instead prints
one JSON object per line with `event`, `data` and, for snapshots and progress,
`id`. Resume with `--after PROJECT-a:RUN-guided:2` using the last applied
ID, not the ticket cursor. The client can reconnect once per invocation,
resuming after the last printed ID or requesting a snapshot on a gap.
Interrupting `watch` leaves the execution running.

Exit code 0 means success. On failure, read the JSON `error` on stderr:
1 `unavailable` (including a dropped stream after retry), 2 `invalid`,
3 `unauthorized` or `forbidden`, 4 `missing`, 5 `request`, `version`, `source` or `inputs`.
A refused `decision answer` also exits with 5 and prints one of the
[reasons against a reply](#send-a-reply). One of them is `invalid`, so the exit code tells
it from malformed input.
See the [subprocess tests](../local-cli.test.ts) for complete exchanges.

## Launch flags

Bun reads `.env`, `bunfig.toml` and `tsconfig.json` or `jsconfig.json` from the
directory where it starts, before Tessera's first line. In a directory that Tessera
does not control these files could redirect the session token or run foreign code
with it. Name Tessera's own files whenever a script starts outside the checkout root:

```sh
tessera=/absolute/path/to/tessera
bun --config="$tessera/bunfig.toml" --tsconfig-override="$tessera/tsconfig.json" \
  "$tessera/api/cli.ts" --help
```

Write each flag with `=`, before the script. Any launcher must do the same: an MCP
client configuration, an Orca command or a service unit. TypeScript launchers can
take both flags from `launchArguments` in [launch.ts](../launch.ts).

The flags do not cover the cache where Bun keeps compiled code. Give every launcher
an absolute `HOME` that only its user can write to, and the same for
`XDG_CACHE_HOME` if it is set. Bun resolves an empty or relative value against the
working directory and could run compiled code planted there. If
`BUN_RUNTIME_TRANSPILER_CACHE_PATH` is set, it replaces both and needs the same care.
Its value `0` turns the cache off, the safest choice where you cannot vouch for `HOME`.
Set it in the environment that starts Bun: in an `--env-file` it has no effect.

The clients, the installer and the stack check refuse to use their environment if
a flag is missing or names another file, or if the Bun version is not the pinned
one. The terminal client then reports `invalid`. This finds a mistake but is not a
protection: by then foreign code may already have run, or replaced the script
altogether, and then nothing is reported.

After a launch in an untrusted directory without the flags or with an empty or
relative cache path, or after any launch with a cache that others could write to, assume
that foreign code ran as your user and may still be running. Stop the Tessera host and
do not enter new credentials from that account. Treat everything it could reach as
compromised, including the database. Cleaning the cache or the checkout does not undo
this. Neither does a new password in the settings file: PostgreSQL keeps the old
password and its open sessions. Recovery of a compromised machine is outside this
guide.

## Incoming MCP over stdio

Launch `api/mcp.ts` with Bun for one trusted session. MCP clients usually start a
server in the user's project, so pass both [launch flags](#launch-flags). Use the
same environment as the [terminal client](#terminal-client) and set
`TESSERA_MCP_SCOPE` to a JSON string with the session's actor, project and
explicit tool grants:

```json
{ "actorId": "ACTOR-owner", "projectId": "PROJECT-a", "tools": ["configuration", "status"] }
```

The [adapter](mcp.ts) requires a nonempty list of distinct supported names.
Malformed settings exit with code 2. Negotiate MCP `2025-11-25` with
`initialize` and `notifications/initialized`. Stdout carries only newline-delimited
JSON-RPC messages. `tools/list` advertises the granted schemas; `tools/call`
enforces the same list even without discovery. Only JSON-RPC 2.0 requests
with a string `method` and a string or integer `id` can invoke tools. A
`tools/call` notification is ignored without reaching the local API.

Keep each frame within 1 MiB before the newline. The adapter discards
oversized lines through the next newline. Malformed JSON within the limit
returns `-32700`; the next frame can still be processed.

- `configuration` reads public settings for `taskId` and optional `profile`.
- `status` reads the ticket, phase and evidence reference for `runId` and
  `executionId`.
- Grant `start` explicitly to request approval for a new run. Supply `taskId`,
  `runId`, `executionId`, `requestId` and optional `profile` and `issue`. The host
  supplies the actor, project and initial version. Approval, run control, both
  issue routes, the [removal of a captured text](#remove-the-captured-text) and
  [pending decisions](#pending-decisions) stay outside this tool set.
- `triggerState` reads what the [trigger rules](#triggers) of the session's project
  decided. It takes no arguments.
- Grant `triggerRefresh` explicitly to have the rules judge one object. Supply
  `repository` and `object`. The call can start a run, which waits for approval.
  Only `start` and `triggerRefresh` are announced as tools that change something.

The [shared client](client.ts) authenticates every call with the host's bearer.
The API checks current access, including on replay. A successful call returns
the API result as `structuredContent` and JSON text. Unknown or ungranted
names return JSON-RPC error `-32602`. Invalid tool arguments and API failures
return `isError: true`; API failures use the CLI error names.

The JSON-RPC `id` identifies a single exchange. Keep the same `requestId`
and command fields across clients or reconnects to recover one receipt. The
adapter retries a lost reply once. `notifications/cancelled` interrupts the
pending request, never the run. A start may already have committed; retry
the original command to resolve uncertainty. See the [stdio tests](../local-mcp.test.ts).

## OpenCode commands

Use OpenCode 2.5.1 with the [server plugin](opencode/index.ts). Add its
absolute directory to `plugins` in the user's global
`~/.config/opencode/opencode.jsonc`:

```json
{ "plugins": ["/absolute/path/to/tessera/api/opencode"] }
```

Launch `api/opencode-host.ts` with Bun and both [launch flags](#launch-flags)
from the trusted workspace. Give the [launcher](opencode-host.ts) the
[terminal client](#terminal-client) environment, a separate random
`OPENCODE_PASSWORD` (at least 32 characters) and `TESSERA_OPENCODE_SCOPE`,
a JSON string such as `{"actorId":"ACTOR-owner","projectId":"PROJECT-a"}`.
Use the principal of the authenticated local API session.

The launcher checks the installed version and starts `opencode serve --stdio`
on an ephemeral loopback port. Connect to the printed JSON `url` as `opencode`
with the OpenCode password. Use a dedicated service with trusted plugins,
configuration and clients: all of them share the service's authority.

The launcher retains the Tessera bearer and transport settings. It passes
OpenCode only its own password, path, home and XDG directories and a plugin
marker. In stdio mode OpenCode removes its password from the environment
before loading plugins or starting tools. The launcher keeps stdin open for
the service lifetime and handles plugin requests over a separate private
process channel. It accepts commands only for its working directory.
The [API client](opencode-client.ts) binds the actor and project and rechecks
access through the server on each call.

Pass one JSON object as the command text, up to 64 KiB, without attachments,
agent mentions or skills. For example:

```text
/tessera-profile {"taskId":"TASK-a","profile":"guided"}
/tessera-start {"taskId":"TASK-a","profile":"guided","runId":"RUN-guided","executionId":"EXEC-one","requestId":"REQUEST-first"}
/tessera-attach {"runId":"RUN-guided","executionId":"EXEC-one"}
```

- `profile` resolves a task's public settings. Repeat the selected `profile`
  on `start`; omitting it uses the task default. No session stores the choice.
- `attach` returns the execution `status` and one run progress `frame`.
  They are separate reads. Pass the last applied frame ID as `after` to
  get the next change, a replacement snapshot or `ready` at the head.
  Keep the previous ID on `ready`. Reattach from another session using the
  same run and execution IDs. Disconnecting leaves the run in Tessera.
- `evidence` takes `ownerId` and `digest` from `status.evidence` or
  `plan.inputEvidence` and returns
  the authorized bytes as `base64` with their reference.
- `plan` takes `runId` and `executionId`. In the assigned approver's service,
  inspect the frozen plan before `/tessera-decide`. Send its ticket's `runId`,
  `executionId`, `digest` and `cursor` (as `expectedVersion`), a new `requestId`
  and `action` (`approve` or `reject`). For a run
  [from an issue](#runs-from-an-issue), `approve` also takes the optional
  `sourceDigest`. No plugin command shows it, so read it with the `source`
  command of the [terminal client](#terminal-client).
- `pending` lists the [pending decisions](#pending-decisions) of an execution, and
  `answer` replies to one. Neither approves a plan.

Read results in the session inbox (`session.inbox.list`, synthetic
`payload.text`). They can enter a later model context; use only sessions
trusted for the returned plan or evidence. The command itself requests no
model turn. Failures return `{"error":"..."}` with the terminal client's
error names. A dropped response gets one retry. If the result is still
uncertain, repeat the exact command and `requestId` even after a reload.
A changed command with that ID conflicts. See the [live service tests](../local-opencode.test.ts).

## Orca terminal

Run the [Orca bridge](orca.ts) with Bun and both [launch flags](#launch-flags)
in a local Orca terminal at the checkout root of the task. The trusted launcher
supplies the [CLI environment](#terminal-client) to this process, `TESSERA_ORCA_CLI` (absolute path to the installed `orca`
executable) and `TESSERA_WORKTREE` (canonical checkout root). Keep the
bearer out of the Orca launch command and terminal history. Use the same
`ORCA_USER_DATA_PATH` as the runtime when selecting an isolated profile.

The bridge requires `ORCA_TERMINAL_HANDLE` and checks `orca worktree show
--worktree path:<root> --json` against the working directory and expected
root before each command. Use the explicit selector because Orca 1.4.308
can omit detached worktrees from `active` discovery or choose their parent.
Discovery runs without Tessera credentials. The API checks access using
the authenticated session. To reconnect, use the original
project, run and execution IDs:

```sh
tessera=/absolute/path/to/tessera
tessera_orca() {
  bun --config="$tessera/bunfig.toml" --tsconfig-override="$tessera/tsconfig.json" \
    "$tessera/api/orca.ts" "$@"
}
tessera_orca status --project PROJECT-a --run RUN-guided --execution EXEC-one
tessera_orca plan --project PROJECT-a --run RUN-guided --execution EXEC-one
```

- Use `config` and `start --profile` for a new execution only. For a handoff,
  compare the plan's context version and workspace ID with the previous
  client. Inspect `inputEvidence` with `evidence` if authorized.
- The assigned approver can `decide` using the pending ticket. To recover
  a lost receipt use the original request ID and payload. Refresh `status`
  after a stale decision.
- `resume` advances a paused execution with its current ticket. To follow
  pending work use `watch` or `status`. Closing the terminal leaves the
  execution and its workspace with Tessera and the original workspace owner.

The [live handoffs](../local-orca.test.ts) use Orca 1.4.308 on macOS
(`serve` on loopback with pairing disabled), real PTYs, OpenCode 2.5.1,
PostgreSQL and a controlled model endpoint. Set `TESSERA_TEST_ORCA` to
the absolute Orca CLI path and `TESSERA_TEST_POSTGRES=1` for this suite.
The bridge supports the terminal CLI only. Native panels, remote or paired
terminals, Orca-managed dispatch and creating or deleting worktrees through
Orca are outside this integration.

## Reconnects, forks, undo and lost panes

Tessera holds the run, its session, its checkout and the lease on that checkout. A
client only shows them. Tessera recognizes the work by the session ID, the operation,
the checkout and the directory that it saved before the prompt. A title, a copied
metadata record, a summary or a comment proves nothing.

### Reconnect or change the client

Closing a client changes nothing in the run. Attach again from OpenCode or from a
terminal with the same run and execution IDs. Both clients show the same run, and no
second prompt is sent.

### Fork, undo or write in the session

- **Fork:** a fork is a new session with its own ID, although it copies the history
  and the metadata. The run stays with the original session, and an answer in the
  fork does not count. Start a new run for work that you want from the fork.
- **Undo:** while an undo is open, Tessera cannot confirm the work and the run does
  not finish. Redo it, and the same session counts again. If the undo changed files
  after the check, a delivery is blocked. See
  [deliver again](../workspace/README.md#deliver-again-after-a-change).
- **Final undo:** once an undo is committed, OpenCode removes the undone messages. An
  empty history does not prove that nothing was sent, so the outcome is unknown.
- **Your own prompt:** a prompt that you send to the session of a run hides which
  result belongs to the run. The outcome is unknown.
- **Compaction:** if OpenCode compacts the session before Tessera saw the end of the
  work, the outcome is unknown.

With an unknown outcome Tessera sends nothing again and keeps the lease. Look at the
session and the checkout, and decide yourself what the work is worth. To repeat it,
start a new run in another checkout.

### A lost pane of an Orca worker

This is about a worker that the host enrolled for a run. Closing a terminal of the
bridge does not affect the run.

The lease stays until Orca reports the process of the worker as `exited`. A missing
pane, a sleeping machine or an unknown state is no proof, because the worker may still
write. If the pane was closed before the worker reported a result, the attempt then
ends as failed. A new terminal with the same title or a second worker for the task
does not take its place.

Bring the machine back, or wait until Orca reports the end. Start a new run if you
still need the work.

### Schedules and automations

A schedule of Orca or an automation of OpenCode can start an agent or send a command
of Tessera. The command has the rights of its user and follows the same rules as one
that you type.

- It gives no extra rights. Only a user with the rights of the approver can approve a
  plan this way.
- Its own status never ends a run and never releases a lease. In Orca `dispatched`
  means that the prompt was handed over, and `completed` that the agent ended its turn.
- A failed precheck in Orca gives `skipped_precheck` and starts no agent. With
  `--reuse-session`, a busy session gives `skipped_unavailable`.
  `orca automations run <id>` skips the precheck, so do not use a precheck as a
  protection.
- Do not let it write into the session of a run. That prompt counts as your own.

### Two starts at the same time

- The same start from two clients gives one run. Repeat a lost start with the same IDs
  and the same `requestId`.
- The same `requestId` with changed inputs is refused, and the saved run stays as it
  is. Use new IDs for the changed start.
- Two different runs can name the same checkout, but only one gets the lease. The
  other opens no session and stays in the phase `allocating`. It cannot be retried,
  even when the checkout is free again. Start a new run then.

The live checks ran on macOS. Windows was not tested.

## Triggers

[Trigger rules](../orchestration/README.md#triggers) can start a run for an issue
or save new evidence for the runs of a change. The trusted host supplies them as
`triggers` of the [client session](../local-access.ts), with the repositories, the
webhook subscriptions and the stage of its reads. No client can send a rule. A
session without `triggers` answers both operations with 404.

- `GET /v1/projects/{projectId}/triggers` returns the newest 100 `decisions` and
  the last `evidence` of the runs that they name. It asks no repository host.
  Decisions about runs that the caller may not read, or about repositories that are
  no longer configured, are left out of these 100.
- `POST /v1/triggers/refresh` judges one object now:

  ```json
  { "schemaVersion": 1, "projectId": "PROJECT-a", "repository": "widgets-a", "object": "issue/7" }
  ```

  `object` is `issue/<number>` or `change/<number>`. An issue is judged by the rules
  for issues, a change by those for changes, pushes and CI. An unknown alias
  returns 404.

The refresh returns one entry in `outcomes` for each rule, with its `ruleId`,
`result`, `reason`, `runIds` and `changed`. If no rule fits, one entry has the
reason `no-rule`. An ignored or deferred object is a normal answer. `changed` is
`true` only if this call started a run or saved new evidence.

`session.allow` decides about `triggerState` and `triggerRefresh` separately. A
start that follows a refresh also needs the grants of an ordinary start. The refresh
names the same run as a delivery would, so calling it again starts no second one. It
settles no inbox entry.

### Empty the inbox

```ts
const { wake } = yield* serveTriggers(session);
```

[serveTriggers](../local-api.ts) runs a worker in the calling scope. It drains the
[inbox](../state/README.md#webhook-inbox) once at its start, which also picks up what
waited since the last process ended, and once after each `wake()`. One drain runs at
a time, and at most one more waits. A failed drain logs an error and leaves the rest
of the entries open. The worker goes on with the next wake. For a session without
`triggers` the worker does nothing.

The receiver and the worker do not know each other. The trusted host connects them:
let `accepted` of the [receiver](#open-the-listener) call `wake` of the worker for
that project. "Redeliver" at the repository host then also retries a deferred object.

See the [trigger tests](../local-triggers.test.ts) for complete exchanges.

## Webhook receiver

[serveWebhooks](webhook.ts) opens a listener for the signed deliveries of a
repository host. It is off by default. No command starts it, so only a trusted
host process can open it. A public address and a tunnel are not adopted.

The receiver itself starts nothing. An accepted delivery is a hint that something
changed. The [triggers](#triggers) read the [inbox](../state/README.md#webhook-inbox)
and then ask the repository host for the present state.

### Open the listener

```ts
const { origin } = yield* serveWebhooks({ host: "127.0.0.1", port: 8787 }, services);
```

`host` must be `127.0.0.1` and `port` a whole number from 1024 through 65535.
Any other setting is refused. A failed start is a `LocalServerError` with the
reason `invalid`, `busy` or `unavailable`. The calling scope owns the listener.
Its end interrupts the running deliveries and closes their connections.

The trusted host supplies these `services`:

- `subscription` reads one subscription by its ID. The receiver asks again for
  every delivery, so a revocation needs no restart. Decode stored values with
  the [Subscription](../policies/subscription.ts) schema first. The receiver
  does not check them against it.
- `reserved` lists every alias that the API, a host or an agent uses. A key
  under one of these aliases never proves a delivery.
- `secrets` builds [localSecrets](../policies/local-secrets.ts) around the
  `authorize` and `consume` callbacks that the receiver passes.
- `formats` lists the supported hosts. Supply [githubFormat](github-webhook.ts)
  alone, as [GitLab](#signatures) stays disabled.
- `inbox` connects `accept` to `acceptEntry` and `refuse` to `countRefusal` of
  the [PostgreSQL inbox](../state/postgres-inbox.ts). Provide the database and
  turn every error into `InboxFailure`.
- `log` writes one line with the ID of a known subscription, the outcome and
  the number of bytes read.
- `accepted` is optional. The receiver calls it with the project ID after the
  outcomes `accepted` and `duplicate`, which can wake the [triggers](#empty-the-inbox).
  It must return at once. An error that it throws does not change the answer.

### Adopt a subscription

A subscription binds one repository at one installation to one project. Every
field is required:

```json
{
  "id": "<at least 32 random letters and digits>",
  "projectId": "PROJECT-a",
  "provider": "github",
  "apiRoot": "https://api.github.com",
  "repositoryId": "101",
  "kinds": ["issue", "change", "push", "ci"],
  "secrets": [{ "secret": { "owner": "harness", "id": "webhook-widgets-a" }, "until": null }],
  "revoked": false,
  "limits": {
    "bodyBytes": 1048576,
    "backlog": 100,
    "retentionMs": 86400000,
    "freshnessMs": 300000
  }
}
```

The limits above are examples, because the schema has no defaults. `bodyBytes`
can be at most 26,214,400 (25 MiB). `backlog` limits the accepted events that
nobody handled, and `retentionMs` says how long such an event waits.
`freshnessMs` limits the distance between a signed time and now, in both
directions.

The host calls `/v1/webhooks/<id>` below the origin. The body must be a JSON
object, so select the content type `application/json` at GitHub. `kinds` allows
these events:

| Kind | GitHub event | GitLab event |
| --- | --- | --- |
| `issue` | `issues` | `Issue Hook` |
| `change` | `pull_request` | `Merge Request Hook` |
| `push` | `push` | `Push Hook` |
| `ci` | `check_run`, `check_suite`, `workflow_run`, `status` | `Pipeline Hook`, `Job Hook` |

A `ping` of GitHub with a valid signature gets 202 and leaves no entry.

### Order of checks

1. The method and the address. Then the number of deliveries in progress.
2. The subscription, for its body limit. An unknown one gets 1 MiB.
3. The declared length. The body of a larger delivery stays unread.
4. The body, which is read to its end or just beyond the limit.
5. The subscription again, in its present state.
6. The signature over the raw bytes, with every usable key, the newest first.
7. The signed time, if the host signs one.
8. The event name and the form of the body.
9. The repository ID in the body, then the kind.
10. The inbox. The answer follows its commit.

### Answers

The answer is a status without text:

| Status | Outcome | Meaning |
| --- | --- | --- |
| 202 | `accepted` | The inbox holds the event, or a `ping` needed no entry. |
| 202 | `duplicate` | The inbox already knew the same content. |
| 400 | `malformed` | The body does not have the form of its event. |
| 401 | `unauthenticated` | Nothing proves the sender. |
| 401 | `stale` | The signed time is too far from now. |
| 403 | `repository` | The body names another repository. |
| 403 | `kind` | The event is not supported or not allowed. |
| 404 | none | The address or the method is another one. |
| 409 | `conflict` | A known delivery ID came with other content. |
| 413 | `oversized` | The declared length is above the limit. |
| 503 | `backlog` | Too many accepted events wait. |
| 503 | `failed` | The receiver could not finish. |
| 503 | none | 16 deliveries are already in progress. |

An unknown subscription, a revoked one and a wrong key all get 401. Two
differences remain. The response time can tell a subscription with a usable key
from an unknown one. A revoked subscription with a limit of its own can answer
413 where an unknown one answers 401.

A body without a declared length can grow past the limit. The receiver then
counts it as `oversized` and closes the connection without a status.

After `failed` the event can already be stored, for example when only the log
failed. A repeat is then a `duplicate`. The receiver never asks a host to
deliver again, and `failed` opens no [gap](../state/README.md#gaps). Watch the
log for this outcome. A 404, a 503 for a full listener and an upload that breaks
off write no log line.

### Signatures

A valid signature proves that the sender knows the key and that the signed
bytes are unchanged. It grants no access and approves no action. A missing or
repeated signature header proves nothing.

- **GitHub** sends `X-Hub-Signature-256` with `sha256=` and the hexadecimal
  HMAC-SHA-256 of the raw body. The key is the secret as UTF-8 text. GitHub
  signs neither the time, the delivery ID nor the event name, so an old delivery
  can be sent again. The inbox then finds the same content. The body itself must
  fit the event name, and a body with the subject of another event is
  `malformed`.
- **GitLab** sends `webhook-id`, `webhook-timestamp` and `webhook-signature`.
  A signature is `v1,` and the Base64 HMAC-SHA-256 of the ID, the time in seconds
  and the raw body, joined by dots. The key is Base64, with or without the prefix
  `whsec_`. `X-Gitlab-Token` is not read, so a delivery with this token alone
  gets 401.

GitLab stays disabled until
[G-20](https://github.com/oberemokis/tessera/issues/95) observes a real
installation. The code does not enforce this. Leave
[gitlabFormat](gitlab-webhook.ts) out of `formats` and adopt no GitLab
subscription. Without its format such a subscription answers 503.

### Rotate a key

A subscription holds one key, or two during a rotation. The newest comes first,
and only that one may have no end. The aliases must differ.

1. Store the new key under a new alias.
2. Put it first in `secrets`. Give the old key an `until` in epoch milliseconds.
3. Replace the key at the repository host before that time.
4. After `until` the old key proves nothing. Remove it from the subscription and
   from its store.

To withdraw a leaked key at once, remove it from `secrets`. Set `revoked` to
`true` to end the whole subscription.

### Limits and exposure

- The listener takes 16 deliveries at a time. It allows 16 KiB of headers and
  10 seconds for a complete request.
- Reading the subscription, judging the delivery and counting a refusal may each
  take 10 seconds. The first two then end as `failed`. A lost count does not
  change the answer.
- The receiver shares no address and no credential with the
  [control API](#local-http-server). It takes no bearer and has no route to a
  command or to a repository host.
- Every process of the machine can reach a loopback listener. Only the signature
  separates a delivery of the host from any other request.
- The listener speaks plain HTTP. A relay in front of it sees the content of the
  deliveries.

The [tests](webhook.test.ts) send synthetic deliveries on the loopback.

## Browser checks

A check stage of a harness can open one page of the candidate in a browser, act
on it and compare what it shows. This section is for the person who writes such
a check. The host must have
[registered a browser](../runtime/README.md#browser-checks) first. The code of
the input and of the report is in [core/browser.ts](../core/browser.ts).

Two tools take the same input. Both contracts have the version `1`:

- `browser-view` only looks at the page, so its `steps` must be empty. It needs
  the capability `browser.view`.
- `browser-check` can click and fill in fields first. It needs `browser.act`.

### Write a check

This check fills in a field, expects the new value and a button, and asks for a
picture:

```json
{
  "path": "/settings?tab=profile",
  "marker": { "role": "heading", "name": "Profile" },
  "steps": [
    {
      "action": "fill",
      "target": { "role": "textbox", "name": "City" },
      "value": "Riga"
    }
  ],
  "assertions": [
    {
      "id": "city-filled",
      "kind": "value",
      "target": { "role": "textbox", "name": "City" },
      "equals": "Riga"
    },
    {
      "id": "save-offered",
      "kind": "visible",
      "target": { "role": "button", "name": "Save" }
    }
  ],
  "capture": true
}
```

Put it as JSON text into `tool.input` of the check stage and name the tool in
`tool.contract`. All five fields are required, and any other field is refused:

- `path` is a path of the candidate with one leading `/`. It can have a query and
  a fragment. It cannot name a host or end with white space. A `..` segment, a
  backslash and a control character are refused, also in percent-encoded form.
- `marker` names an element that proves that the expected page is open. The check
  waits up to 15 seconds for it.
- `steps` lists up to 20 actions in their order: `click` with a `target`, or
  `fill` with a `target` and a `value`. An empty `value` clears the field.
- `assertions` lists 1 to 20 expectations about the page after the last step.
  Each has an `id` of its own from lowercase letters, digits and hyphens, at most
  64 characters long.
- `capture` asks for a picture. Without the picture such a check cannot pass.

An assertion has one of three kinds. `visible` expects that the element is there.
`text` compares its rendered text and `value` the value of a form field, both
with `equals`. An element without a text or a value never equals an empty
`equals`.

A marker, a target of a step and a target of an assertion are each a `role` and
the whole accessible `name`. Both must match exactly, with the same case and
spaces, and exactly one element may match. Each text has at most 2,048
characters. The whole input may have 4,096 characters in the plan.

### Read the result

| Status | Meaning |
| --- | --- |
| `passed` | Every assertion holds, and the picture is there if the check asked for it. |
| `failed` | At least one assertion does not hold. |
| `inconclusive` | The page or the browser did not allow a decision. |

An assertion whose element is missing is `failed`. If several elements match, it
is `inconclusive`. One `failed` assertion makes the whole check `failed`, even
when another one is `inconclusive` or the picture is missing.

Only an `inconclusive` check can have a `reason`. It has none if just an
assertion was ambiguous. With the reasons `candidate` and `gate` the check is
`inconclusive` whatever its assertions say:

| Reason | Meaning |
| --- | --- |
| `unavailable` | The host offers no browser. |
| `isolation` | The browser cannot guarantee an isolated profile. |
| `lost` | The page or its browser is gone. |
| `stale` | The browser, the profile or the page is not the saved one, or a step did not find exactly one element. |
| `moved` | The page left its address or was loaded again. Orca [cannot tell](../runtime/README.md#what-each-adapter-can-prove) a new load at the same address. |
| `unfocused` | The page did not have the focus that the picture needs. |
| `refused` | The browser refused an operation, the page was [too long to describe](../runtime/README.md#limits-of-opencode-desktop), or the picture was not accepted. |
| `uncertain` | The answer to the opening or to an action was lost, or the process that ran the check ended. Nobody knows what took effect. |
| `marker` | The marker is missing or appears more than once. |
| `profile` | A foreign cookie proved that the profile is shared. |
| `candidate` | The candidate changed during the check, so no verdict counts. |
| `gate` | Something was too large or there were too many requests, so the page is incomplete. |

The result also names the candidate, the adapter and the build of the browser.
`gate.refused` counts everything that the gate stopped. `cleanup` is `left` if
the page may still be open, which changes no verdict. The result contains no text
of the page.

Nothing repeats an action whose outcome is unknown. A repeated call for the same
attempt gets the saved result. After an `inconclusive` check, find the cause and
start a new run. The evaluator of the host should judge the result with
`judgeResult`. It accepts only a `passed` result for exactly the expected
candidate.

### What is stored

- **The row.** `tessera_browser_checks` holds the result, the candidate, the
  local address and the identity of the page, see
  [Browser checks](../state/README.md#browser-checks) in the state. No code
  removes it.
- **The report.** It is a JSON file with the result and the digest of the check.
- **The picture.** It is a PNG file of at most 5 MiB. It shows what the page
  showed, so treat it as private if the candidate contains private data.

The report and the picture are artifacts, and `report` and `capture` in the
result name them. They belong to the owner that the host has set. The owner can
read them. Any other actor of the project needs a grant from the owner. The host
also sets how long they are kept at least. A check that was only cleaned up after
a lost process has neither of them.

The harness saves the result with its run. Everyone who may read the run can read
the result, but not the two files.

### Limits of a check

- A call may take 120 seconds. It opens one page and works in no second one.
- The browser reaches the candidate through a gate on the loopback. The gate
  refuses a redirect to another origin, a download, another protocol, a request
  body above 1 MiB, an answer above 10 MiB and every request after the first 500.
- TLS, WebSocket and service workers do not work. Server-sent events arrive only
  after their stream has ended.
- The gate is no complete barrier for the network. `preconnect` links in the page
  and WebRTC can still reach other addresses.
- A script of the candidate controls its own page and can even empty it. A check
  proves what the page showed, not how the candidate works inside.
- The marker is checked only before the first step. Add an assertion for it if it
  must still be there at the end.
- The digest of the picture proves that the stored bytes are unchanged. It does
  not prove who made the file, because every process of the same user can write
  to the directory of the pictures.
- If the answer to the opening is lost and no page is found, the page counts as
  closed. It can still appear later.
- If the process ends while the page opens and another browser process answers
  later, the page of the old one is not found and counts as closed too.
- A saved run knows its browser only by the registered name. Do not register
  another browser under a name that a run still uses.
- A repeated start of a saved run is also refused as `Invalid` while its browser
  is away.
- A guided run cannot use these tools. Its check calls a tool without an attempt,
  and the call then fails without a result.
- The checks ran on macOS only. Windows and Linux were not tried.

## Local installation and recovery

Install from a reviewed source revision on a **single-user macOS or Linux**
machine. The [workspace owner checks](../workspace/roots.ts) require these
platforms. The Windows pipe is a transport option, not a Windows installation
procedure. Use a private local filesystem, a trusted local Docker engine
and an account with no untrusted access to its Docker socket. The instance
owner can read the database password and all application data.

Use Git, Bun 1.5.0, Docker with Compose v2 or newer supporting `up --wait`,
and `postgres:18.7-alpine`. Node.js is not needed. See
[pinned dependencies](../docs/development.md#prerequisites-and-versions).
The local process is Bun; DBOS runs inside it. Set `context` to a trusted
local Docker context available with just `HOME` and `PATH`. Verify its socket
and engine ID against your inventory before use. Record both on first setup.
Use the same `engine` helper for every Docker and Compose operation, including
inventory and removal. With a trusted checkout as the current directory:

```sh
set -eu
umask 077
git --version
bun --version
context=default
engine() {
  env -i HOME="$HOME" PATH="$PATH" docker --context "$context" "$@"
}
engine context inspect "$context" --format '{{.Endpoints.docker.Host}}'
engine info --format '{{.ID}}'
engine version
engine compose version
git rev-parse HEAD
bun scripts/check-runtime.ts
bun install --frozen-lockfile
bun api/cli.ts --help
```

Keep source releases separate from settings, working repositories and
backups. Use clean release directories without `.env`, private registry
overrides or user edits. Keep the revision and lockfile with the inventory.
This installs the API, client and storage for a [trusted host](#guided-http-api).
It does not invent an actor, grant permissions or dispatch a workflow.
For the OpenCode and Orca bridges use the client instructions in this guide.

### Reserve one instance

For a **new** installation only, choose an unused lowercase name and an
unused loopback port. Save both in the private inventory. In a new shell
restore these values, the context and helpers, `set -eu` and `umask 077`.
Recheck the engine identity. Run from the release root.

```sh
instance=tessera-local-01
port=55433
data="$HOME/$instance"
volume="${instance}_postgres-data"
engine ps -a --filter "name=$instance"
engine network ls --filter "name=$instance"
engine volume ls --filter "name=$instance"
```

Stop on any existing resource or directory. Never attach an unknown volume.
For an existing development or legacy instance, keep its original settings,
project and volume as described in [development setup](../docs/development.md#setup).
Do not rerun creation or change its Compose namespace. Initialization
variables do not rotate credentials on a nonempty volume.

```sh
mkdir -m 700 "$data"
(
  set -C
  {
    printf '%s\n' POSTGRES_USER=tessera POSTGRES_DB=tessera "POSTGRES_PORT=$port"
    bun -e 'console.log("POSTGRES_PASSWORD=" + require("node:crypto").randomBytes(32).toString("hex"))'
  } > "$data/postgres.conf"
  cat > "$data/local.yaml" <<END
services:
  postgres:
    container_name: $instance-postgres
volumes:
  postgres-data:
    external: true
    name: $volume
END
)
engine volume create "$volume"
```

Keep both files owner-only (`0600`) under the `0700` directory, with no
additional ACL grants. Back them up privately. Never print the settings,
expanded Compose configuration, tokens or raw service logs. The override
replaces the fixed development container name and makes a missing volume
an error instead of silently creating an empty replacement.

### Start and initialize

Define these helpers again in each shell. They exclude inherited PostgreSQL
settings and use the explicit private file.

```sh
db() {
  engine compose -p "$instance" \
    --env-file "$data/postgres.conf" -f compose.yaml -f "$data/local.yaml" "$@"
}
local_bun() {
  env -i HOME="$HOME" PATH="$PATH" bun --env-file="$data/postgres.conf" "$@"
}
identity() {
  db exec -T postgres psql -X -v ON_ERROR_STOP=1 -U tessera -d tessera \
    -Atc 'select system_identifier from pg_control_system()'
}
db up -d --wait postgres
db ps
db port postgres 5432
identity
```

Require healthy PostgreSQL, `127.0.0.1` with the selected port and the
expected volume. Record the initial cluster identifier privately. On every
restart compare it with that inventory **before** running migrations or
starting workers. Stop on mismatch. The identifier cannot detect a rollback.

```sh
local_bun api/install.ts init
local_bun api/install.ts check
```

[Initialization](install.ts) requires an empty `public` schema. It installs
the [journal](../state/migrations.ts) through 016, guided, harness,
OpenCode, continuity and knowledge tables in one transaction. Success prints
`Tessera schema ready.` after cleanup. A nonzero exit is not permission to
recreate the volume. `check` uses a read-only transaction to verify the live
target, ordered migration names, table inventory with
`tessera_browser_checks` and OpenCode read grant column. It does not validate
every constraint, row or DBOS workflow.

### Diagnostics and stop

```sh
db ps
local_bun api/install.ts check
local_bun scripts/check-stack.ts
bun run test api/local-server.test.ts
```

The [stack probe](../docs/development.md#what-the-smoke-check-proves) writes
its own `stack_check` schema. Run it only on a verified live target. The
transport suite opens temporary authenticated listeners, then releases them.
Neither supplies a project binding. To serve a project, the trusted host
must provide [current authorization and launch inputs](#guided-http-api),
own the [server scope](#local-http-server) and pass a fresh bearer privately
to the [terminal client](#terminal-client). Use a short private socket path
and a separate free API port. Keep runtime secrets with their original owner.

If startup fails, check the Docker context, port conflicts, volume name,
file ownership, configuration completeness, database identity and version.
A connection refusal is not an empty database. A schema refusal can also
mean a restore hold, conflicting migrations or a lock timeout. Preserve the
store and investigate privately; never remove a hold to make diagnostics pass.

Stop intake, reconcile outstanding work and drain workers and delivery
before closing the API scope and shutting down DBOS and PostgreSQL clients.
A disconnected terminal does not stop a remote task. Then run:

```sh
db stop postgres
db ps -a
```

To restart use `db up -d --wait postgres`, compare `identity` and run
`local_bun api/install.ts check`. Resume only after these checks pass.

### Upgrade, interrupted setup and removal

1. **Upgrade:** quiesce the host while the original database is available.
   Take and verify the [complete backup](../state/recovery.md#take-a-consistent-backup).
   Retain the old release. Install the next reviewed revision in a new
   directory with its frozen lockfile. Compare Compose changes and worker
   compatibility before switching. Reuse the same private files, project,
   port, volume and cluster identifier. Stop every MCP client, Orca command and
   service that starts the old release, then point it at the new directory and
   its Bun. A launcher from a Node.js release also needs both
   [launch flags](#launch-flags): replacing `node` with `bun` alone can hand its
   bearer to foreign code. To return to such a release, use `node` and remove the
   flags. Unlike Node.js, Bun expands `$NAME` in the private settings file, even
   inside single quotes. If you set your own password with a `$`, write it as `\$`
   inside double quotes (`"pa\$word"`), which Bun and Compose read the same way.
   Node.js keeps the backslash, so restore the old form with an old release.
   The file must name the database's current password: editing it does not change
   the password in an existing database.
   A changed Compose service recreates the container and keeps the volume.
   With PostgreSQL running, execute
   `local_bun api/install.ts upgrade` then `local_bun api/install.ts check`
   and the diagnostics above. The supported journal inputs are the exact
   prefixes from 001–004 through 001–015 and the full 001–016
   sequence. A failed transaction rolls back; a committed upgrade is
   forward-only. Never downgrade a migrated store in place.
2. **Interrupted setup:** inspect the private directory, Docker resources and
   cluster identifier before resuming. Retry a failed frozen install in a
   fresh release directory. If no volume was ever created, finish the missing
   creation step only after verifying the settings and namespace. If a volume
   exists, preserve it and its original credentials. Resume `db up` and check
   the identity, then run `check` first. Success means initialization already
   committed. Retry `init` only on a confirmed new empty database, or
   `upgrade` on the verified original prefix. If files are incomplete, the
   volume disappeared, PostgreSQL initialization itself failed or the outcome
   is uncertain, stop. Recover from the private inventory and
   [inspect an isolated restore under a hold](../state/recovery.md#restore-under-a-hold).
3. **Remove:** after quiescing and backing up, run `db down` and verify
   `engine volume inspect --format '{{.Name}}' "$volume"`. Remove only the
   disposable release directories after checking for local edits and linked
   worktrees. Retain the volume, private files, repositories, checkpoints,
   inventory and backups. Never use volume pruning as an uninstall step.
   To reinstall, repeat the frozen install in a fresh directory, then use
   the restart procedure with the retained settings.
