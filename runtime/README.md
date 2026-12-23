# Runtime

Effect contracts for agent execution engines. OpenCode is the first adapter and
the only production executor. The controlled runtime is a test fixture.

## Responsibilities

- Create and locate engine sessions and submit work.
- Observe execution progress, retrieve results and request cancellation.
- Translate engine-specific responses and failures into harness contracts.
- Preserve the identifiers needed to reconnect to an existing execution.
- Expose enough status information for reconciliation after a lost connection
  or harness restart.

## Collaboration

[Orchestration](../orchestration/README.md) controls task progression;
runtime handles the engine interaction for each attempt. A timeout or lost
connection requires status reconciliation before assuming execution stopped.

This logical layer covers execution adapters; the long-lived Tessera process
composes multiple layers. Additional production adapters are a future extension.

## Stage negotiation

Supply [Effect services](runtime.ts) at the composition boundary. Translate
wire values, handles and failures inside the adapter. Never return SDK objects
or provider diagnostics. Bind the same adapter instance and authorized
workspace lease throughout one decision. Deterministic procedures need no
agent services. Session handles are opaque and local to their adapter.

Call [negotiate](negotiation.ts) before dispatch and again on resume. Resolve
the stage requirements, current policy allowlist and remaining budget first.
The probe checks the adapter's advertised capabilities for that operation,
workspace and snapshot without opening a session. It cannot certify a live
agent or tool profile. Stale identifiers, invalid limits and probe errors
block the route. Required names take precedence over optional duplicates.
Report optional gaps even when a hard requirement blocks entry.

A hard offer promises adjustable enforcement up to the stated maximum, in
the same units as the resolved resource settings. Use the tighter ceiling.
Omit unsupported dimensions. Never infer enforcement from estimates or a
`usage` report. A `loadSession` capability does not imply `confirmCancellation`.
Only requested, permitted and supported names enter the enabled set.

The workflow owns authorization, intent persistence and dispatch. Pass the
negotiated limits and enabled set to submission. Recheck if the assignment
or permissions change. On resume, locate existing work and reconcile by
operation ID. A missing session or a cancellation request does not establish
termination. Unknown outcomes block repeat submission. Observations do not
replace acceptance checks.

## Executor registry

A host registers every executor it trusts in the [adapter registry](adapters.ts).
A registration declares the adapter ID, contract version, support and a service
identity without secrets. Launch selects one executor for each agent stage and
saves the binding. A binding made for an assigned place covers its directory and
workspace. Later steps recall it and refuse a missing or changed adapter without trying
another. A harness host's `admit` receives the name of the executor each stage really
uses, after launch from the saved binding. A rule that restricts services must judge
that name, because the plan can leave the choice to the host's default.

A withdrawn admission, an expired deadline or an ended execution stops a harness
run even while a tool, another stage's executor or a native grant is missing. The
pending agent stage's own executor must still be available to drain it. On its own, a
missing tool or other executor holds the run. A submitted prompt still finishes first,
and the run then holds before its next stage. With no stage left, the run completes even
if a finished stage's tool is gone. A withdrawn native grant that the pending stage
requires holds it before the prompt and stops it afterwards. Watching a submitted prompt
needs only `observe` from the runtime. A required capability that the runtime stops
offering therefore does not end the watch.

A revocation between the last authorization check and session creation can still leave
one session. It stays without a prompt, because the prompt needs its own claim. With
OpenCode, creating that session first reads the project location, which runs the
project's plugins. The executor's `allow` callback must therefore read the same current
permissions as the host.

An executor that keeps operation records supplies a store with its tables,
migration, schema check and reads. Launch checks only the selected executor's
store and records nothing if the check fails. [Restore](../state/recovery.md)
reads operations through the same stores.

## Native outputs

A trusted host registers one [output reader](native-output.ts) per producer and selects
it through the [registry](#executor-registry). `openCodeOutputs` and `orcaOutputs` read
files that OpenCode and Orca work leaves in its assigned directory. A reader receives
that place and a claim: relative path, size, SHA-256 and media type. It returns the
bytes only if they prove the claim. It accepts `image/png`, `application/json` and
`text/plain` up to 5 MiB. The PNG check covers the signature and chunk order, not the
image data.

A reader refuses:

- a path outside the assigned root, or a root reached through a link;
- a symbolic link as the file or a parent, also when a parent link appears during the
  read, and a file with a second hard link;
- a directory, pipe or other non-regular file;
- a file that is cut, exchanged or changed during the read;
- a missing file, or content of another size, digest or type.

The path rules follow the running system. A unit test covers the Windows rules, but only
for the path check. No reader has run on Windows, which offers no `O_NOFOLLOW`. A link
in place of the file is noticed there only by the later comparison of the file's
identity.

The reader opens only local files. It fetches no address, runs no command and uploads or
shares nothing. This follows from the code; no test asserts it. Orca share links were not
observed.

The claim must come from the producer's side. A claim calculated from the file itself
proves nothing.

- OpenCode 2.5.1 keeps the path and content of a completed, untruncated `write` call in
  the session history. The host calculates the size and digest from there and states the
  media type. Import such a file as an attachment.
- Orca has no channel for the size and digest. The host that starts the command must
  supply the claim. Today only a [test producer](../api/orca-producer.ts) does.

Only the output of a command that the host started itself can be a report. An agent can
write a file that looks like one, and a matching claim does not change that.

The artifact interface of OpenCode 2.5.1 is experimental and off by default. In a probe
it answered "Artifacts are disabled", so Tessera does not use it. Its absence never
justifies reading another place.

One risk remains. The runtime offers no `openat`, so a process that can write to a parent
directory could exchange that directory and restore it between two checks. The content
must still match the claimed digest.

[Controlled tests](native-output.test.ts) cover every refusal listed above. The
[live test](../local-orca.test.ts) "import OpenCode and Orca outputs and read each from
the other client" uses a real OpenCode session with a scripted model and a real Orca
terminal. It imports one JSON file from each and refuses a decoy in another directory.
The OpenCode file is an attachment that claims success, and its criterion stays
`inconclusive`. The Orca file is the report of a command that the test started, and its
criterion passes. The test deletes both native files, then checks that a second actor
reads each stored file through the other client only while a grant exists. It does not
cover images, text files or links.

A production host has to refuse files with secrets before the
[import](../state/README.md#protected-evidence). No such host exists: only tests connect
a reader to the import.

## OpenCode service

[openCodeStore](operations.ts) owns the operation table. Run its `migrate` after
the state migrations, as the [installer](../api/install.ts) does. Register the
service in a guided or harness host with [openCodeExecutor](opencode.ts), which
binds `openCode` to each assigned directory and workspace. Supply the pinned
2.5.1 service origin, credentials in headers only and the model. A direct
`openCode` call also needs the canonical directory and workspace. The trusted
`allow` callback checks the current actor, assigned target, workspace lease and
action. Bind a client per assignment, with exclusive control of its
single-prompt session. Use a non-retrying transport. No tools or model ceilings
are enforced here.

The adapter binds the `allow` callback once, when its layer is built. Replacing
it in the options later has no effect on that layer. It is asked before each
request, again after each reply that carries session or research data and before
a failed reservation, claim or grant is reported. Once it refuses, the call
returns `Denied` and sends nothing more. A callback that throws counts as a refusal
and its error is not reported. A session created as access ends is still saved.
Its creator can `locate` it when access returns.

The ordinary adapter relies on the host for those restrictions. The
session-free probe covers only the capabilities it advertises. It reads only the
service version, because reading the project location makes OpenCode 2.5.1 run
the project's plugins. A wrong directory or project is therefore found when the
session is created or located, after the intent is saved, and blocks the run.
The restricted research path below also checks live tools after inbox
initialization. The [proposed native checks](../docs/specs/runtime.json) do not
extend either path's current guarantees.

Persist workflow intent before calling `Sessions.create` outside a transaction.
The adapter reserves the operation, records the returned session, then fences
submission in a separate transaction before sending the prompt. To commit
workflow intent with that claim, pass a [submission guard](operations.ts) as
the second argument to `openCode`. Use the same SQL client. The guard runs
after remote checks. Return false to commit any audit records the guard wrote
without claiming the operation. A failed transaction blocks dispatch.

After uncertainty, call `locate` and `reconcile` with the original target.
A lost creation response or a crash between the fence and submission can
leave a permanent blocker. Neither permits automatic resubmission.

Observation reads ascending pages (up to 256 messages), collapses identical
adjacent duplicates and checks prompt correlation, active state and session
outcome. Ambiguity blocks progress. Completion references identify remote
idle events, not acceptance evidence. `requestCancellation` acknowledges an
interrupt. A cancelled session does not prove external tool termination;
`confirmCancellation` is unsupported.

The PostgreSQL suite starts an isolated authenticated OpenCode CLI service
with a local model fixture. It discards the prompt acknowledgement and
reconnects through a new client and database runtime.

## Outbound research

Use [openCodeResearch](research.ts) for one exact read per operation on a
trusted, isolated OpenCode 2.5.1 service. Give the service exclusive control
of its sessions and permission replies. Review the native configuration,
plugins, model destination and source implementation before granting the
workspace lease. A local MCP process runs with its host's privileges.
OpenCode owns connection setup, credentials and execution. Tessera never
copies settings to a worktree or switches shared connections.

Supply a [read profile](read-profile.ts) from trusted composition. Use public
identifiers and selectors only. Pin the server, account, instance, project,
revision and the SHA-256 of the live tool definition (UTF-8 JSON, original
field order). `allow` must check the current assignment and profile for
`create`, `dispatch`, `grant` and `observe`. The operation binds the profile
digest, directory, service origin, build, OpenCode project and model to the
target, including its workspace and snapshot.

The supported source contract adds two requirements to native MCP:

- The authenticated resource catalog must publish exactly one `current-access`
  entry for the selected server. Its URI is `urn:access:<scope>`, where
  `scope` is the SHA-256 of `JSON.stringify([instance, account, project, revision])`
  using the effective account. Omit the entry when unauthorized.
- The reviewed reader must enforce this `scope` argument atomically with
  access to the selected resource using read-only credentials. Return one
  untruncated text item containing JSON `{ scope, complete: true, result }`.
  An account can change after a permission check. A name, schema or echoed
  digest alone cannot enforce the source's side of this contract.

`submit` initializes the inbox without a model turn, cancels its own marker
and checks the live session tools in the assigned directory. The pinned
`build` agent must already allow the reader for `*`. Tessera checks the
last matching native rule before dispatch, on reconnect and before grant.
Only literal actions and simple trailing wildcards are supported. The
remote service may run on Windows. The last matching rule must allow the
read under both case-sensitive and case-insensitive action matching.
An inherited `ask` or `deny` under either interpretation blocks the read.

Tessera rejects saved permissions and restricts the session to one reviewed
reader with a one-shot ask. All other actions, including shell, Code Mode,
delegation and writes, are denied. Missing tools, disconnection, missing
identity and drift block the read. The caller decides whether an optional
source gap can be tolerated.

Call `grant` while the read is pending. `waiting` means no request was
available. Only the exact native call and arguments in the correlated
history can receive `once`. A native request marked `metadata.required` needs
human approval. Tessera returns `Denied` and leaves the request pending
without recording a grant. The database fences both prompt and grant before
sending. After a lost reply use `observe` with the original profile and
target. Never replay a fenced operation. A crash can leave an unknown outcome.

Losing access while `submit` prepares the session leaves the operation blocked,
even after access returns. If access ends once the research prompt is sent,
`submit` returns `Denied` but the read continues. Use `grant` and `observe`
when access returns. An accepted permission reply still reports `sent`.

Tessera checks the workspace lease before and after each history page. It accepts
identical adjacent repeats and rejects conflicting duplicates.

`observe` rechecks access and reports provenance only for a complete,
correlated tool result and matching terminal session. It returns the source,
input and result hashes, a call fingerprint, the message ID, observation time in
Unix milliseconds and assignment identifiers. Private content stays within
the authorized OpenCode session and its model. A digest is not evidence that
a provider-specific claim is true.

The [integration suite](research.test.ts) uses real OpenCode, Git worktrees
and PostgreSQL with synthetic accounts, a local MCP peer and a controlled
model. It does not certify third-party YouTrack or GitLab installations.
