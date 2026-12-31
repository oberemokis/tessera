# Runtime

Effect contracts for agent execution engines. OpenCode is the first adapter and
[Claude Code](#claude-code) the second. Both are production executors. The
controlled runtime is a test fixture.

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
composes multiple layers. Further production adapters are a future extension.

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

A stage can carry a [restriction](#restricted-opencode-stages). An adapter that
was built for a route reports the evidence about the startup controls in
`observations` and its own restriction in `Offer.restriction`, whatever the stage
says. A refused result lists the failed controls in `blockers`. If the restriction
of the adapter is not the one of the stage, the stage is refused as well, and
`differences` names how they differ. A ready result describes the admitted
restriction in `restriction`: its digest, the tolerated `gaps`, the `isolated`
conflicts and the judged `gate`. That gate is always `activation`, so the later
ones are still open.

An adapter that can send [images and documents](../api/README.md#images-and-documents)
implements the optional method `Dispatch.media`. It returns the media types, the context
window and the output reserve of the model that would receive the prompt, or `undefined`
if the service does not list the model. A failed or empty answer stops the step with
`Uncertain`. An adapter without the method takes no files: optional ones are left out as
`UnsupportedType`, and a required one blocks the run.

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

To judge reports with [evaluateImports](../evaluation/evidence.ts), name the project that
stores them in the check and the operation of each report as `operationId` in its
observation. If no observation of a criterion names its operation, two runs with equal
reports cannot be told apart, and a skipped run can stay unnoticed.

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

## Merge providers

A [MergeProvider](change-merge.ts) translates the wire format of a merge for one host.
It reads the rules, the change, the relation of two commits and a single commit. It
builds the request of a merge and never sends it. The contract has no way to build a
squash, a rebase or a queue entry. [githubMerge](github-merge.ts) is the only provider
for a real host. The [controlled second form](change-merge-fixture.ts) is a test double
with another wire format. It shows that the contract does not depend on GitHub, and it
certifies no other host. [Controlled merges](../orchestration/README.md#controlled-merges)
describes when a request is sent.

## GitLab pipeline evidence

[inspectPipelines](pipeline-collection.ts) collects the evidence about one merge
request and its pipelines. It returns the same record as
[inspectChange](change-inspection.ts), which reads a change on GitHub.
[Required pipeline jobs](../evaluation/README.md#required-pipeline-jobs) describes how a
policy judges this record.

```ts
const reading = yield* inspectPipelines(host, gitlabPipelines(instance), request, {
  projects: ["555"],
});
```

`projects` is trusted configuration, like `host`. Never take it from a request, because
Tessera checks the access of a caller for the target alone.

The collection also reads the source project of the merge request, although no
configuration names it. The author of the merge request chooses this project, and nobody
checks whether the caller may see it. Its pipelines, jobs and log excerpts still reach the
caller. This stays so only because no route with GitLab is enabled. Whoever enables one
must decide about this first.

[gitlabPipelines](gitlab-pipelines.ts) translates the wire format of GitLab. The lowest
supported release is GitLab 19.2, because the collection needs the list `trigger_jobs`.
The adapter is `controlled`, so no route with GitLab is enabled. All requests are reads.

### What a collection reads

- The merge request, its newest version and the tip of its target branch.
- The changed files. A file whose changed lines GitLab withholds has no line counts. A
  file whose type changed, such as a symbolic link that became a file, has two entries
  with one path: `removed` and `added`.
- The pipelines of the merge request. For those of the newest commit it also reads the
  jobs and the trigger jobs, each with every attempt.
- The pipelines that these trigger jobs started, up to two levels deep, with their jobs
  and trigger jobs.
- The logs of failed jobs, each as a redacted excerpt.

It reads jobs and logs only for pipelines of permitted projects. These are the target
project, the source project and the projects that you list in `projects`. The rule is the
same for a pipeline that the merge request lists and for one that a trigger job started.

Before it reads the logs, it looks at everything except the files again, also at each
started pipeline. If something moved, it discards the whole attempt and collects once
more, provided that at most 40 seconds passed and no rate limit is known. A list that
now has another coverage moved too. Items of two attempts are never joined.

`superseded` marks an attempt that a later one of the same name replaced. The highest ID
is the latest attempt, whatever the order of the list. If the list is incomplete,
`superseded` is `null` for every job, because the latest attempt can be missing.

### What a collection leaves out

- `checks`, `statuses`, `runs` and the top-level `jobs` are `unavailable`. The jobs of
  GitLab stand below their pipeline. Reviews, threads and comments are absent.
- If the list of the merge request names a pipeline of another commit or of a project that
  you did not permit, its `jobs` and `triggers` are `unavailable`. A started pipeline is
  read whatever its commit is, and `sha` names that commit.
- A started pipeline in a project that you did not permit is not asked for. It stays
  visible in `downstream` of its trigger job.
- GitLab may leave out pipelines that the account cannot see, without a refusal. The
  collection could not notice that. This was not observed.
- `mergeSha` is always `null`.

### Limits of a collection

| Part | Limit |
| --- | --- |
| Changed files | 50 pages, 20 files requested on each |
| Pipelines of the merge request | 3 pages, 100 requested on each |
| Pipelines of the newest commit whose jobs are read | 10, the highest IDs first |
| All pipelines whose jobs are read | 20 |
| Jobs of one pipeline | 5 pages, 100 requested on each |
| Trigger jobs of one pipeline | 2 pages, 100 requested on each |
| Logs | 5 failed jobs in the order below. No log is started later than 50 seconds after the start. |
| One log | The first 10 MiB are searched. The excerpt holds at most 200 lines and 16 KiB. |

The logs are read in this order:

1. Jobs of a current pipeline that no later attempt replaced.
2. Jobs of an older pipeline that no later attempt replaced.
3. Attempts that a later one replaced.

A pipeline is current if it is the newest one of the newest commit for its project and
source. A started pipeline is current if a trigger job of a current pipeline started it
and no later attempt replaced that trigger job.

A sixth failed job has no excerpt. A cut excerpt can still be `complete`, because the log
was searched to its end. A log is `truncated` if GitLab Runner cut it at its own limit, or
if it does not end with the line `ERROR: Job failed` that the runner writes last. Such a
log also loses its last lines, because they could hold a part of a secret. An empty log
stays `complete`.

### Why a part is incomplete

A list is `complete` only if it was read to its end and the second look confirmed it. The
files also need the same number in the count of GitLab. An empty list can be `complete`
too. Any other part names its reason, where it has one. If a later page fails, the part is
`truncated` and keeps the items before it.

| Reason | Meaning |
| --- | --- |
| `refused` | GitLab refused the request. Without any item the part is `forbidden`. A refusal in the second look gives `truncated`, also without items. |
| `rateLimited` | GitLab limits the requests. Nothing more is sent after that. |
| `changed` | The part moved, and a second attempt was not possible or moved too. Its items are dropped. |
| `invalid` | An answer has another form, names another pipeline, has an unknown state or does not say whether another page follows. |
| `limit` | A limit above or the call budget left something out, also a permitted pipeline below the second level. It also stands for a list of files that GitLab cut and a log that GitLab Runner cut. |
| `count` | An item came twice, or the number of items differs from the count of GitLab. |
| No reason | The request failed in another way, the part was not asked for, GitLab gave no count of the files, a log was not started within 50 seconds, or a log lacks the line of the runner at its end. |

The whole call fails in these cases:

- The reference names no merge request.
- The reader was built for another installation or provider than that of the target. The
  reason is `Misconfigured`, and no token is read.
- The verification of the target fails, for example with `Refused` for a project that the
  account cannot see.
- The first read of the merge request fails, in either attempt.
- Tessera withdraws the access.
- GitLab refuses the second read of the merge request.
- The time of the work ends.
- The connection is unsafe.
- Another project stands behind the target or the source.

Any later refusal of GitLab makes only its part incomplete, except in the cases below. A part
that stays unconfirmed is never `complete`.

- A failed read of the newest version, at first or in the second look, leaves the files, the
  pipelines and every list of jobs and trigger jobs unconfirmed. So does a second read of the
  merge request that fails but does not end the call.
- A failed read of the target branch, at first or in the second look, leaves the files
  unconfirmed.
- The second look confirms the jobs and the trigger jobs of one pipeline together. If it
  cannot read one of the two lists, both stay unconfirmed.

### Collect again before a merge

One collection can still miss a job that is retried after the second look. A pass
therefore holds only for the time in `comparedAt`. Collect and judge again directly
before a merge.

## OpenCode service

[openCodeStore](operations.ts) owns the operation table. Run its `migrate` after
the state migrations, as the [installer](../api/install.ts) does. Register the
service in a guided or harness host with [openCodeExecutor](opencode.ts), which
binds `openCode` to each assigned directory and workspace. Supply the pinned
2.5.1 service origin, credentials in headers only and the model. A direct
`openCode` call also needs the canonical directory and workspace. The trusted
`allow` callback checks the current actor, assigned target, workspace lease and
action. Bind a client per assignment, with exclusive control of its
single-prompt session. Use a non-retrying transport. Without a restricted route
the adapter withholds only the tools for
[child sessions and automations](#limit-child-sessions). It enforces no ceiling
for the model of the prompted session.

The adapter binds the `allow` callback once, when its layer is built. Replacing
it in the options later has no effect on that layer. It is asked before each
request, again after each reply that carries session or research data and before
a failed reservation, claim or grant is reported. Once it refuses, the call
returns `Denied` and sends nothing more. A callback that throws counts as a refusal
and its error is not reported. A session created as access ends is still saved.
Its creator can `locate` it when access returns.

The ordinary adapter relies on the host for all other restrictions. The
session-free probe covers only the capabilities it advertises. It reads only the
service version, because reading the project location makes OpenCode 2.5.1 run
the project's plugins. A wrong directory or project is therefore found when the
session is created or located, after the intent is saved, and blocks the run.
The restricted research path below also checks live tools after inbox
initialization. Give the stage a [restricted route](#restricted-opencode-stages)
if the adapter itself must prove these controls.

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

Observation reads ascending pages (up to 256 messages per session), collapses
identical adjacent duplicates and checks prompt correlation, active state and
session outcome. It also accounts for the
[background work](#native-background-work) of the session, so a finished
session alone does not complete a stage. Ambiguity blocks progress. Completion
references identify remote idle events, not acceptance evidence.

`requestCancellation` saves the cancellation, then asks OpenCode to stop the
session and all work below it. An accepted request does not prove that a
process ended. Observe again to learn that. `confirmCancellation` is
unsupported.

The PostgreSQL suite starts an isolated authenticated OpenCode CLI service
with a local model fixture. It discards the prompt acknowledgement and
reconnects through a new client and database runtime.

### Upgrade an existing database

The answers to permission requests are saved in the table
`tessera_opencode_answers`, which belongs to `migrateOperations` in
[operations.ts](operations.ts). Run that step again on an existing database before
this version runs, also if you use no restricted stage.

## Native background work

An agent can start child sessions and background commands that outlive its
answer. A stage therefore ends only when all of this work is accounted for.

A unit of work is the turn that Tessera prompted, one round of a child session,
one background command or one dispatch of an Orca worker. Each enrolled unit is
a row in `tessera_work` with its identities at the host, so a restarted Tessera
finds the same work again. `openCodeStore.migrate` creates the table. An older
installation fails `check` until its owner runs the
[upgrade](../api/README.md#upgrade-interrupted-setup-and-removal).

The [shared decision](work.ts) knows neither OpenCode nor Orca. It keeps four
facts about a unit apart, and none of them proves another: the outcome of the
task, the verdict of its check, the end of its process and the release of its
terminal.

| Stage | Meaning |
| --- | --- |
| `running` | A unit still runs, or a needed outcome or a release is pending. |
| `unknown` | Something is not proven, or the host reports work that nobody enrolled. |
| `completed` | Every unit ended, and every needed outcome and check is good. |
| `failed` | Every unit ended. A needed task failed, or a needed check did not pass. |
| `cancelled` | Every unit ended after a cancellation. |

A settled task whose process can still write holds the stage open. While a stage
is `running` or `unknown`, keep its
[lease](../workspace/README.md#candidate-checkpoints) and start no replacement.

An attempt has room for 32 units besides its turn. Children and commands share
this limit. Work beyond it stays unenrolled and blocks the stage.

### Resolve an unknown stage

First observe again. A stage is briefly `unknown` while the result of background
work is on its way to the parent session. If the state stays, find the reason:
read the saved record with `read` of the [work store](work-store.ts) and pass it
to `decideWork`. If this record looks complete, look at the sessions in OpenCode:
reports about unenrolled work are not saved, and neither is the fact that a
session works again after its saved end. The stage also stays `unknown` until the
parent session confirms its own end.

| Reason | What to do |
| --- | --- |
| `missing`, `outcome-unknown` | Find the work at its host under the saved identities, then observe again. |
| `exit-unproven` | Make sure that the work has ended. The host must report the end. If a session works again after its saved end, wait until it rests, then observe again. |
| `release-unknown` | Check in Orca what became of the terminal, then observe again. |
| `unassociated` | Look for work at the host that the record does not name. |
| `contradiction` | Compare both reports with the host. No later report resolves it. |

Tessera has no command that declares work finished. If the host can no longer
prove the end, the stage stays blocked.

### Limit child sessions

By default a stage without a [restricted route](#restricted-opencode-stages)
cannot start a child session: its session gets no tool `subagent`. To allow
direct children, pass `children` in the options of `openCode` or
`openCodeExecutor`. Three limits then hold for all children of an attempt
together. Each counts as reached at its value:

| Limit | Set by | Reached when |
| --- | --- | --- |
| Depth | Fixed at one level | A child has a child of its own. |
| Time | `elapsedMs` | This many milliseconds passed since the first child was created. The time ends with the last child at rest. |
| Use | `cost.atMost` in the `cost.unit` `usd` or `tokens` | The children used this much. In `usd`, a child with tokens but no cost also counts, because its model has no price. |

`openCode` and `openCodeExecutor` throw if `children` stands beside `restricted`
or if a limit is not a positive finite number. `elapsedMs` must also be whole.
Registration copies the limits. They belong to its identity, so changed limits
make another registration.

Every observation of an unfinished attempt judges the limits, and so does
`reconcile`. If one is reached, the call saves the cancellation, stops the work
like `requestCancellation` and observes again. The stage stays `running` or
`unknown` until every end is proven, then it is `cancelled`. Until then each
observation that finds a limit reached sends the stop requests again. The caller
therefore needs the right `requestCancellation`. Without it, the observation
returns `Denied` once a limit is reached. If the use of any child cannot be
read, the observation returns `UnknownOutcome` and stops nothing. An attempt
that has already ended at the observation keeps its result, even if its children
used more than a limit. If every end of the recorded work is saved but a session
of another client still works, the reached limit stops that session and the
attempt keeps its result. Its reference can then name a later idle event.

Once the limits have stopped everything, `requestCancellation` finds nothing to
stop and returns `UnknownOutcome`. Unless every end was saved before, the
cancellation is saved.

No session of a stage without a restricted route gets the tools for automations,
with or without `children`. An automation could start work after the stage ended.

Know what these limits do not cover:

- A limit takes effect at the next observation, not at the moment it is reached.
  Children can use more than the limit until then.
- The time is measured with the clock of Tessera against the times that OpenCode
  reports. Keep both clocks in agreement.
- Only the cancellation is saved, not the limit that caused it.
- Work that a command starts itself, such as another `opencode` process or a
  request to the service, is not a child. Nothing here bounds it.
- A session keeps the rules it was created with. One that an older Tessera
  created can still start children and automations.

### Work in OpenCode

These rules hold for OpenCode 2.5.1:

- An idle parent session proves nothing. The adapter asks OpenCode for all
  sessions below the prompted one. It reads the history and the commands of each,
  the running jobs, and after an interrupt the inbox.
- A background command of the prompted session or of a child that it started
  counts as a check. Exit code 0 passes. Any other code, a signal or a timeout
  fails the stage. A command that OpenCode killed on request counts as cancelled.
- An interrupt ends the call of a foreground command, but not always its process.
  The adapter follows such a command and every background command until OpenCode
  reports the end.
- A session below the prompted one that has no recorded start blocks the stage
  while it works, while its last call has no proven end or while it lacks a
  result of its own work. Its commands hold the stage until they end, but their
  exit codes do not count. OpenCode also gives each answer of such a session to
  the session above it. The stage then stays blocked, because no recorded start
  explains that result. A session with entries but without any prompt cannot be
  read, so the attempt stays `UnknownOutcome`. A session without any entry still
  holds nothing back.
- Before the attempt advances, the adapter lists the sessions below the prompted
  one once more. If a session appeared, the attempt waits for the next
  observation. Otherwise the adapter reads the history of the prompted session
  and of each session below it once more. If one of them did anything in the
  meantime, or if its last call has no proven end, the attempt waits too.
- No read covers a prompt that the history does not show at the second read, or a
  session that another client creates after the second list. If this observation
  completes the attempt, nothing makes a caller observe it again, so such work
  can go unnoticed. Do not write to these sessions yourself.
- A session that OpenCode does not place below the prompted one is never read.
  Neither it nor its jobs get a stop request, unless the attempt recorded it as a
  child earlier. While such a job is listed, a cancellation does not return
  `requested`.
- If a result of background work wakes a session, and it then continues a session
  whose earlier call had failed, the attempt stays `UnknownOutcome`. A person has
  to resolve it.
- A child that starts a child of its own keeps the stage from completing. With
  [limits](#limit-child-sessions) the next observation cancels the stage. A
  prompt to a child that its parent did not send blocks the stage for good. Do
  not write to a child session yourself.
- OpenCode forgets its commands when it restarts. The end of such a command is
  proven only if Tessera saved it earlier or the session already received a
  completed result. Otherwise the stage stays blocked. Do not restart the
  service while a command runs.
- An interrupted or cancelled session does not prove that its processes ended. A
  process that a command detached stays invisible, even after the end of the
  stage.
- A saved operation is bound to the address of the service. Give the service a
  fixed port. After a start on another port the work stays blocked until the
  service answers at its old address.

`requestCancellation` sends nothing and returns `UnknownOutcome` if it reads that
the attempt has already ended. Otherwise it saves the cancellation, unless every
end was saved before. The right to cancel is asked again after the wait for the
record. If the right has ended, the call saves no cancellation, sends nothing
and returns `Denied`.

The call then stops the work in at most five passes 250 ms apart. It does so
even when the work cannot be read completely. The requests are for the prompted
session, the sessions that OpenCode places below it and the children that the
attempt has recorded. The recorded children get theirs even if the list of
children is lost. A lost list keeps the pass from confirming the stop.

A pass that does not find everything at rest sends its requests in three phases:

1. It cancels the jobs of these sessions, except a job that runs a child session.
   That child gets an interrupt instead.
2. It interrupts the working sessions below the prompted one.
3. It interrupts the prompted session.

At most 16 requests of the first two phases are under way at once. Each of these
two phases begins no further request after 15 seconds, and the next pass goes on
with the rest. The prompted session gets its request in every such pass, unless
its earlier request lost its answer.

A job that cannot be read gets no request and keeps the pass from confirming the
stop. The readable jobs are still cancelled.

A request whose answer was lost is not sent again in the same call, but the
other requests still go out. The work behind it can therefore go on until you
request the cancellation again. If the call has not seen everything at rest by
the last pass, it also returns `UnknownOutcome`.

In an attempt without a saved cancellation, a saved end wins over a later
cancellation. If every end was saved before, the attempt keeps its result. The
call saves no cancellation and returns `UnknownOutcome`. It still sends the stop
requests in three cases:

- The work cannot be read.
- Something else still holds the observed end back, such as a working session of
  another client.
- Another client saved the last end after this call had read the work.

If the cancellation was saved before, a repeated call stops what still works
below the session. It can return `requested`, also when every end is saved.

A command that a session of another client starts after the end never makes the
stage cancellable, but it holds the next step back until it ends. Only a new
command of the prompted session or of one of its children, or a new child of the
prompted session, makes the stage cancellable again. A cancellation is then
saved. A new command or child of the prompted session counts only if it came
without a new prompt there. After such a prompt the history of this session
proves nothing.

A cancellation stops any other new round that another client starts in the
prompted session or in one of its children, but it saves nothing. The stage then
needs a person, because no later read proves its end again. After a new prompt
in the prompted session every observation answers `UnknownOutcome`. After one in
a child the state stays `unknown`. Both also hold without a cancellation.

A stop reaches more sessions than an observation can read:

- It reaches the prompted session and every session that OpenCode places below
  it, also archived ones and those in another directory.
- A session that cannot be placed gets no request, unless the attempt recorded it
  as a child. A pass whose search leaves one out does not confirm the stop. The
  causes are an unreadable entry, another parent, a second place, a lost page or
  a limit: 1024 sessions, 64 pages for one session or the time of the search. A
  session with a second place still gets the request for its first one.
- A child that another client restores from the archive while the two lists of
  children, the present and the archived ones, are read can be missing from both,
  and the stop then does not see it unless the attempt recorded it.
- No pass begins once two minutes have passed since the first one began. A begun
  pass runs to its end, so that the prompted session still gets its request. The
  read and the save before the passes are not part of this limit.
- If more sessions hang than the passes can reach, the rest get no request. A
  repeated call starts over in the same order. If it does not reach all of them,
  interrupt the sessions that remain in OpenCode directly. Then request the
  cancellation again.
- In each pass the search for sessions gets at most 30 seconds, and a request
  that is under way then may still finish. What the search did not reach keeps
  this pass from confirming the stop. A later pass that finds everything can
  still confirm it.
- An observation returns `UnknownOutcome` if a session below the prompted one is
  in another directory or if there are more than 256 of them. The stop does not
  change that: the attempt stays unknown and its lease stays held.

`UnknownOutcome` does not say whether the cancellation was saved. Observe first.
If the stage has not ended, request the cancellation again. A repeat is safe, and
a cancellation that was saved stays saved. A stage with a saved cancellation
becomes `cancelled` once every end is proven. A stage whose every end was saved
before keeps its result. A late success or failure stays in the record and does
not undo the cancellation.

Three rules apply only to [restricted stages](#restricted-opencode-stages):

- Once a cancellation is saved, observing the stage answers no permission request.
- A stage that offers the tool `subagent` is refused, even if the route approves
  it, because nothing proves the limits of a child. The refusal names the
  control `children`. If the restriction lists `children` as optional, the
  refusal becomes a reported gap.
- Cancellation needs no passing settings, but it sends nothing until the process,
  the session and the saved operation [match](#cancel-a-restricted-stage).

### Work in Orca

[orca-work.ts](orca-work.ts) observes, stops and releases one worker through the
command line of Orca 1.4.310. Only tests use it; no product route does.

- Save the run, task, dispatch, workspace and terminal of the worker at its
  start. Every answer of Orca must match them. Never take them from chat text.
- `worker_done` settles the task, not the process. Only `exited` proves the end
  of the process. `lost`, `stop_unknown` and `release_unknown` stay unknown.
- Orca gives no verdict of a check. If the stage needs one, record your own.
  Without it the stage fails.
- `stopWorker` and `releaseWorker` look first and then send at most one command.
  A stop needs an unsettled task. A release needs a settled task, a terminal that
  Orca calls `reclaimable` and the `liveness` `live`, `unverifiable` or `exited`.
- A settled worker whose terminal is `active` or `retained` gets neither
  command. Close the terminal in Orca, then observe again.
- Another client attaches with the saved identities and `observeWorker`. This
  starts no second worker.

Limits: none of this was run on Windows. The Orca states `liveness: "live"`,
`stop_unknown` and `release_unknown` were tested only with recorded answers.

## Pending decisions

A session can hold a question or a permission request open. A
[DecisionAdapter](decisions.ts) reads these requests and sends a reply. The
[API](../api/README.md#pending-decisions) decides who may reply, and the
[store](../state/README.md#pending-decisions) keeps the claim.

### Contract of a decision adapter

An executor offers the adapter with the optional function `decisions(place, target)`. It
is not part of the declared support, so saved bindings stay valid. Without it, the API
reports `missing: ["decisions"]`. The adapter is bound to one session.

| Member | Contract |
| --- | --- |
| `replies` | The kinds of reply that the adapter can send. |
| `list` | The requests that are open now. `hostOnly` counts those that only the host can show. A failure never means that nothing waits. |
| `find` | What became of one request, without changing it. |
| `reply` | Sends one claimed reply with its saved retry ID. Neither success nor failure is an outcome, so call `find` afterwards. |

`find` compares the native outcome with the claimed reply:

| `found` | Meaning |
| --- | --- |
| `open` | The request still waits. |
| `same` | It has the outcome that the reply asked for. |
| `other` | It has another outcome. |
| `cancelled` | It was closed without an answer. |
| `gone` | The host does not hold it any more and names no outcome. |
| `unknown` | The host cannot tell. |

`sameInstance` says whether the report comes from the instance that opened the request.
Only an `open` request on the same instance permits sending a saved reply again.

An adapter without its host must fail. The API treats every failure of `list` as an absent
host, except `Denied`.

### Decisions in OpenCode

The [adapter](opencode-decisions.ts) works with OpenCode 2.5.1. Turn it on with
`decisions: true` in the options of `openCode` or `openCodeExecutor`. On a
[restricted route](#restricted-opencode-stages) this key has no effect.

It sends an answer, a permission decision (`once` or `reject`) and a dismissal. An
instance is one process of the service. These facts prove an outcome:

- **Question:** OpenCode keeps the form with the answer that won. The adapter compares it
  with the claimed answer. OpenCode reports a dismissal and a native cancellation in the
  same way, so after a claimed dismissal both count as `same`.
- **Permission:** OpenCode takes only the first decision and then forgets the request. If
  it accepts the reply, that proves the winner within the same call. Otherwise the tool
  call decides: a completed call proves `once`, and a refused one proves `reject`. This
  proves the effect, not whose reply caused it.

A forgotten permission request does not name its tool call. The adapter finds the call
again by its input. Several calls with the same input prove a decision only if they agree.

Limits:

- OpenCode writes a refusal down only after the whole step. If the answer to a permission
  reply was lost, its outcome stays unknown until then.
- A restart of OpenCode ends every wait. The adapter cannot restore it.
- Only the host can show a form that the question tool did not open, a field that is
  neither text nor a list of texts, a choice whose value differs from its label and a
  permission request without a tool call in the history.
- The requests of child sessions are neither listed nor counted.
- A forked session is refused, because its history began elsewhere.

See the [adapter tests](opencode-decisions.test.ts).

### Saved grants

A saved grant of OpenCode lets a tool run without a request, so nobody would be asked.
With `decisions: true` the adapter therefore reads the saved grants of the project before
it creates a session. It returns `Denied` if there is one, or if the list does not prove
that there is none. This happens before the reservation, so the same operation can start
once the grant is removed.

The grants are read only at this moment. If somebody saves one later, its tool runs
without a request. Without `decisions: true` no grants are read.

### Decisions in Orca

The [adapter](orca-decisions.ts) reaches the questions of one supervised worker. No
product route uses it. Only tests do, and each [live test](../local-orca.test.ts) starts
one real worker.

- It sends only an answer: one text, which must be one of the options if there are any.
  Orca itself would take any text. A dismissal and a permission are not supported.
- It reads with `check --peek`, so the messages stay unread for the coordinator. A question
  is open only while the worker can take an answer.
- Orca records an accepted reply under its retry ID. `request-show` with the state
  `completed` proves `same`. The state `absent` proves nothing.
- Orca does not record a refusal. `answer_conflict` proves `other`, and
  `dispatch_inactive` proves `gone`. Only the adapter that sent the reply remembers them.
- An escalation of the worker is no question, so it is not listed. A reply to it in Orca
  approves nothing in Tessera.

See the [adapter tests](orca-decisions.test.ts) with recorded answers.

## Claude Code

The [adapter](claude.ts) runs agent work with an installed Claude Code (`claude -p`). Its
adapter ID is `claude`. It needs no service, and neither OpenCode nor Orca has to run.

### Register the executor

Add `claudeExecutor` to the [registry](#executor-registry), alone or beside
`openCodeExecutor`:

```ts
import { createRegistry } from "./adapters.ts";
import { claudeExecutor } from "./claude.ts";
import { openCodeExecutor } from "./opencode.ts";

// The result is a failure if two entries share one adapter ID.
const executors = createRegistry([
  openCodeExecutor(openCodeOptions),
  claudeExecutor({
    executable: "/absolute/path/to/claude",
    model: "haiku",
    tools: ["Read", "Edit", "Write"],
    stateDirectory: "/absolute/path/to/private-directory",
    allow: isAllowed,
  }),
]);
```

- `tools` takes only `Read`, `Edit` and `Write`. An empty list allows no tool.
- `stateDirectory` must exist, be private (mode 0700) and lie outside every worktree.
- `allow` receives the target and the action. Every step asks it again.
- A saved binding covers the program path, the model, the tools and `stateDirectory`. If
  one of them changes, a saved run is refused. The version is not part of the binding.

A guided run has one agent stage. Set `runtime.adapter` or the `adapter` of the stage
`implement` to `claude`. The `adapter` of the stage `test` selects the tool of the check,
not an executor. To use both executors in one run, start a harness with one agent stage
that names `opencode` and another that names `claude`.

### Example runs

**One executor, from any terminal.** Put the choice into the developer settings of the host.
Neither OpenCode nor Orca has to run:

```json
{
  "version": 1,
  "runtime": { "adapter": "claude" }
}
```

Start the task with the [Tessera CLI](../api/README.md). The `plan` command then shows the
adapter `claude`, the file that chose it and the gaps of the stage.

**Both executors in one harness.** Claude Code writes a file, a check reads it with a pure
tool, and OpenCode gets the reference that this check accepted:

```json
{
  "schemaVersion": 1,
  "projectId": "PROJECT-a",
  "runId": "RUN-mixed",
  "executionId": "EXEC-mixed",
  "objective": {
    "revision": "0123456789abcdef0123456789abcdef01234567",
    "brief": "Draft a note and review it",
    "selected": []
  },
  "bounds": { "depth": 1, "children": 3, "concurrency": 1, "timeoutMs": 600000, "retries": 0 },
  "stages": [
    {
      "_tag": "sequence",
      "id": "STAGE-root",
      "parent": null,
      "input": null,
      "when": "always",
      "failure": "block",
      "units": 3,
      "grants": ["check", "loadSession", "dispatch", "observe", "requestCancellation"],
      "result": "STAGE-review"
    },
    {
      "_tag": "agent",
      "id": "STAGE-draft",
      "parent": "STAGE-root",
      "input": null,
      "when": "always",
      "failure": "block",
      "units": 1,
      "grants": ["loadSession", "dispatch", "observe", "requestCancellation"],
      "maxAttempts": 1,
      "adapter": "claude",
      "instructions": "Write the draft to note.txt."
    },
    {
      "_tag": "check",
      "id": "STAGE-note",
      "parent": "STAGE-root",
      "input": null,
      "when": "always",
      "failure": "block",
      "units": 1,
      "grants": ["check"],
      "maxAttempts": 1,
      "rule": "The note is complete.",
      "tool": {
        "contract": { "id": "file-text", "version": "1" },
        "input": "{\"path\":\"note.txt\"}"
      }
    },
    {
      "_tag": "agent",
      "id": "STAGE-review",
      "parent": "STAGE-root",
      "input": "STAGE-note",
      "when": "always",
      "failure": "block",
      "units": 1,
      "grants": ["loadSession", "dispatch", "observe", "requestCancellation"],
      "maxAttempts": 1,
      "adapter": "opencode",
      "instructions": "Review the note."
    }
  ]
}
```

The host supplies a tool for the contract `file-text` and the evaluator that judges the check. The
second session never sees the prompt or the answer of the first one. The
[harness tests](../harness.test.ts) run this arrangement in both orders.

### Migrate the store

Run [`claudeStore.migrate`](claude-store.ts) after the migrations of the state and before
the first run. It creates the table `tessera_claude` and can be repeated. The
[installation](../api/install.ts) does not do this. A host without this executor needs
nothing, and saved OpenCode runs keep their adapter.

If the host registers the executor without the table:

- A launch that selects `claude` is refused before anything is recorded.
- An old run without saved bindings cannot continue, because its operation is searched in
  every registered store. The missing table gives `UnknownOutcome`.
- A run with a saved binding to OpenCode is not affected.

### What runs

Each operation gets one process. A small [launcher](claude-launch.ts) starts it and ends
at once, so the process outlives the host and a closed Orca terminal.

- **Files.** The process reads the prompt from a private file and writes its events to
  another one. Both lie in `stateDirectory`, beside a file with the error output. They
  hold prompts and answers. Nobody removes them, so plan their removal yourself.
- **Login.** The process uses the login of the account that runs the host.
- **Environment.** It receives `HOME`, `PATH`, `USER`, `LANG`, `TMPDIR` and
  `DISABLE_AUTOUPDATER=1`, and nothing else. An API key of the host does not reach it.
- **Rights.** It starts in the assigned directory with the registered tools only. It has
  no shell and loads no MCP server, no hooks and no settings of the project. If the session
  reports another tool or an MCP server, the attempt fails.
- **Protected paths.** Claude Code itself refused to write to `.git`, `.claude` and
  `.mcp.json` when this was tried. The adapter adds no rule of its own for them.

### Recover and cancel

A start is claimed once and never repeated. An observation reads the event file first and
then looks for the process:

| Evidence | State |
| --- | --- |
| A successful result | `completed` |
| An abort after a saved cancellation | `cancelled` |
| No such end, and the process lives | `running` |
| Another result, and the process is gone | `failed` |
| No result, the known process is gone, and a cancellation was saved | `cancelled` |
| No result, and the process is gone or was never found | `unknown` |

`unknown` blocks the run and keeps its workspace. A restart of the machine during the work
also ends there, unless a cancellation was saved before.

A cancellation is saved first. Then the group of the process gets an interrupt and up to
ten seconds to end. The answer is `confirmed` if the next observation says `cancelled`, and
`requested` otherwise. The adapter does not declare confirmed cancellation as a capability,
because it cannot confirm the end of a process whose identity was lost.

An event file above 32 MiB is refused as `InvalidReport`, and the run then never ends by
itself. A cancellation still saves the stop and interrupts the process, but its outcome
stays unknown. A person has to decide about the worktree.

### Not supported

- [Images and documents](../api/README.md#images-and-documents) as inputs.
- Questions and permission requests. The API reports `missing: ["decisions"]`.
- [Restricted stages](#restricted-opencode-stages) and limits for child sessions.
- Hard budgets. The option `--max-budget-usd` of Claude Code ends only the next turn, so
  the adapter does not offer it as a limit.
- The usage report `opencode/usage-report`, which only OpenCode has.
- Shell and search tools, subagents and MCP servers.
- API keys and several logins.
- Windows.

A required capability that the adapter lacks refuses the launch, and an optional one is
recorded as a gap. A required file blocks the run before its prompt, and an optional one is
left out as `UnsupportedType`.

### Versions and checks

The adapter was checked with Claude Code 2.1.358. It accepts version 2.1.355 and later ones
below 3. Before it sends work, it asks the program for its version and its login. Another
version or a missing login gives `Unavailable`.

Set `TESSERA_TEST_CLAUDE` to the absolute path of the program to run the live cases. They use
your login and start small sessions of the model `haiku`. The cases in an
[Orca terminal](../local-orca.test.ts) also need `TESSERA_TEST_ORCA`. CI skips all of them.
The [other tests](claude.test.ts) use a stand-in for the program.

## Restricted OpenCode stages

A stage can require restrictions that the native settings of OpenCode cannot
widen. Describe them as a [restriction](restrictions.ts) of the stage and as a
`RestrictedRoute` of the [adapter](opencode-settings.ts). Pass the route as
`restricted` in the options of `openCode` or `openCodeExecutor`. Registration
copies it, so a later change by the caller has no effect. Without a route the
adapter works as described above.

The shared decision knows nothing about OpenCode. An adapter reports evidence
for each control: `allow`, `deny` or `unknown`, with the kind of source and a
rule. A `deny`, an `unknown` and a control without evidence block the stage,
unless the restriction lists the control as optional.
[Some findings](#what-an-optional-control-does-not-excuse) block even then. The
refusal is `Denied` and lists the stage, control, source and rule as `blockers`. It contains no
path, text or digest.

Three gates use the decision:

- `activation`, before a request that opens the project, also for a lookup of a
  saved session. A refusal prevents the plugins, hooks and MCP connections of
  the project. This gate judges only `plugins`, `mcp`, `hooks` and `warming`. A
  ready negotiation of a restricted stage therefore does not prove the agent,
  the model, the tools or the native grants. The gate judges the settings file,
  not what the service has loaded.
- `submission`, before the prompt is sent. A refusal prevents any model call. The
  adapter judges this gate twice: before it claims the session and directly
  before the prompt. After the claim it first asks again which process answers.
  A refusal after the claim spends the operation, so a later `submit` of the same
  work sends nothing either.
- `resume`, while a submitted prompt runs and before a session counts as
  completed. A refusal withholds the answer to a waiting native request, or the
  result.

The gates `submission` and `resume` judge every control. They also compare the
settings that the service has loaded with the approved file. Among other things
they refuse:

- Another variant of the model than the approved one.
- A part of the model context whose origin is unknown.
- Approved skills if the session does not offer the tool `skill`, because no skill
  could load.

While the adapter creates a session, it asks again which process answers: before
each read of the agent and directly before it creates the session. A refusal
after the reservation spends the operation.

An existing database needs an [upgrade](#upgrade-an-existing-database) first, as
for every use of OpenCode.

### Start a dedicated service

A restricted stage needs a service that Tessera starts for it. Do not start one
by hand, because a route that names a `service` is refused without the record of
the start.

1. Compile the settings into `opencode.jsonc` in a directory of its own. Nothing
   else may lie there. Use only the keys that `documentEvidence` accepts, switch
   off `automations`, `lsp` and `formatter`, and set `update` to `"disable"`.
   The keys `skills` and `instructions` are refused, because they can name a
   remote source. Write each value in the form that OpenCode reports. `model` and
   `agents.<id>.model` are objects: `{ providerID, model, variant? }`. Use no
   `{env:…}` or `{file:…}` references, no short forms of `permissions` and no
   unknown nested keys. OpenCode rewrites or drops anything else, and the stage
   is then refused as `Differs`.
2. Call [startDedicatedService](opencode-dedicated.ts). Every path in its plan is
   absolute, and every directory exists. The working directory, `settings`, `data`
   and `home` lie outside of the checkout, and the working directory also lies
   outside of `data`. `home` is neither the home that the environment of Tessera
   names nor that of the account, also not through a link. A plan that breaks these
   rules, or whose compiled settings cannot be read, fails as `Unavailable` before
   the program runs. No other service may use the data directory.
3. Give the adapter the returned `baseUrl` and `headers`. Put the returned
   `service` into the route, with the SHA-256 digest of the compiled
   `opencode.jsonc` and the same `variables` as in the plan. If the stage uses a
   variant of the model, name it as `variant`.

The program must lie outside of the checkout too. The service gets only those
entries of `PATH` that are absolute and lie outside of the checkout. A path that
leads through the checkout by any link does not count as outside, even if it leads
out again. The start refuses such a path in the plan, and such an entry of `PATH`
falls away. If a given `PATH` has no entry left, the start fails as `Unavailable`.

On Windows the plan must also give `PATH`, `COMSPEC`, `SYSTEMROOT` and `WINDIR`,
because the parent process would add its own value for a missing one. The last three
must be absolute and lie outside of the checkout. Otherwise the start fails as
`Unavailable`. `HOMEDRIVE` and `HOMEPATH` name the private home of the service there.
Tessera also sets `NoDefaultCurrentDirectoryInExePath` on Windows, so that an MCP
server that is named without a path is not taken from the checkout.

Temporary files of the service go to `tmp` in the data directory. The start creates
this directory if it is missing. It fails as `Unavailable` if it cannot, or if the
path may lead into the checkout. On macOS and Linux only the current user has access
to a directory that the start creates. On Windows a new directory inherits the
access of its parent directory.

An existing `tmp` keeps its access rights. If it is a link, the start follows it
unless it leads into the checkout. Give the service a data directory that only the
current user can use. Tessera never empties `tmp`, so remove old files yourself
while no service uses it.

The service gets a free port on `127.0.0.1` and a new password. The start is
recorded in `tessera-service.json` in the data directory: the process ID, the
checkout, the settings directory, the data directory, the home, the digest of the
compiled settings and the names of the variables. If the settings change during the
start, it fails as `UnknownOutcome` and writes no record. A failed start ends its
program at once. The end of the scope closes the input of the service and kills it
after 3 seconds if it still runs.

A service serves only the checkout that it was started for. Another checkout needs
a service of its own.

A saved session belongs to the address of its service. A restarted service gets
another port and cannot continue the session, so the work needs a new attempt.

The service loads no personal, ancestor or worktree settings and does not follow
later changes of its settings file. New settings need a new service and a new
route.

A dedicated service does not load the approved instructions at the root of the
checkout, such as `AGENTS.md`. Put their approved text into the payload exactly
once, for example with [`Plan.required`](../memory/packet.ts). Otherwise the
submission is refused, and the refusal lists the blocker.

Any other service can load such a file itself. This copy counts only with the
approved text and at its real place, which is where its links lead. A loaded copy
with another text blocks the submission, whatever the payload holds.

The checkout must be the root of its own repository or linked worktree. A `.git`
directory needs `HEAD`, `objects` and `refs`. `HEAD` must name a ref below `refs/`
or hold a commit of 40 or 64 hexadecimal digits. The content of a `.git` file is not
checked. OpenCode 2.5.1 keeps the directory of such a file as its project, also if
the file is unusable. This was observed on macOS.

OpenCode must also report the checkout as the directory of its project. If
`core.worktree` in the Git settings names another directory, the call ends as
`UnknownOutcome`. This check comes only after the project has opened.

The service must answer on `[::1]` or an IPv4 address that starts with `127.`. The
adapter throws for any other address when it is built, also for `localhost`,
because a name can lead to two services.

### Keep a proxy away from the service

A proxy between Tessera and the service would receive its password. The adapter
of a restricted stage therefore throws when it is built if the process of Tessera
has a nonempty `HTTP_PROXY`, `HTTPS_PROXY` or `ALL_PROXY`, in any case of letters,
and no exception covers the service.

Set `NO_PROXY` to a comma-separated list that holds the exact host of the service,
such as `127.0.0.1` or `[::1]`, or `*`. If `no_proxy` is set as well, both lists
must cover the service, because runtimes prefer different ones.

Bun 1.5.0 sends even a loopback request with its `Authorization` header to such a
proxy. Node 24 does so only with `NODE_USE_ENV_PROXY=1`. The check does not depend
on the runtime.

### Choose the variables of the service

The environment of the service starts empty. These variables reach it:

- `PATH`, or on Windows the variables that every program needs.
- Its own `HOME`, data, cache, state and temporary directories, OpenCode settings
  and password. On Windows also `NoDefaultCurrentDirectoryInExePath`.
- Each variable that you list in `variables`. Proxies and provider keys are
  missing unless you name them.

A listed name that begins with `OPENCODE_` or that the service sets itself ends
the start as `Unavailable`. The names `TMPDIR`, `TMP` and `TEMP` belong to the
service on every platform, so you cannot list them. On Windows the same holds for
`NoDefaultCurrentDirectoryInExePath`, in any case of letters.

Each listed variable must have a value in the `environment` of the plan. Otherwise
the service does not start, and the failure is `Unavailable` too. The route and the
record hold only names, never values. Treat each named variable as visible to the
`shell` tool and to every MCP server of the service. That the real service and its
MCP servers can read a named variable is not proven.

### What an optional control does not excuse

The stage stays blocked in these cases, even if the restriction lists every
control as optional:

- The checkout is not the root of its own repository or linked worktree.
- The service answers without a password. The adapter sends one `GET /api/info`
  without credentials before it opens the project. Only the status 401 passes. Any
  other answer is `Denied` with the source `service` and the rule `Unapproved`. No
  answer gives `UnknownOutcome`. The one exception is a
  [cancellation](#cancel-a-restricted-stage) with proven settings, which opens the
  project without this request. This request goes through your `fetch` option too.
  A function that adds credentials itself makes the check meaningless. Put them in
  `headers` instead.
- An approved root instruction does not reach the model exactly once. The copies in
  the payload and those in the session context count together. They are counted only
  at the `submission`. If the service reports no live context there, the copies
  cannot be counted, and the stage is refused as well.

These cases also block if the route names a `service`:

- Another process answers than the named one.
- The compiled settings do not have the approved bytes, or they changed after the
  start.
- The service has loaded other settings from the compiled file than the approved
  ones, or none.
- The data directory has no record of the start, or one of another start or for
  another checkout.

Without a `service` the route names no process. The stage is still refused if
another process answers when the same call asks again. These calls ask again:

- A creation, before each read of the agent and directly before the session.
- A submission, after its claim.
- A cancellation, at its second look.
- An observation, before its first answer to a waiting request and at the end of a
  completed stage.

A listing of the models asks only once.

Set `disclose` in the options of the adapter to receive the other gaps of an
optional control. With this receiver they do not block. A gap without a receiver
ends the call as `UnknownOutcome`, and so does a receiver that throws. The receiver
is synchronous: nobody waits for a promise that it returns.

These judgements call it, also with an empty list:

- `activation` before a call opens the project. Only this one sends the anonymous
  request. It judges the files before and after that request.
- `activation` after the claim of a submission, for the process that answers then.
- Every `submission` and every `resume`.

One submission passes `activation`, `submission`, `activation` and `submission`,
in this order. A submission with inputs also lists the models before the first
`submission`, and each listing passes one more `activation`. The adapter repeats
the listing every 250 milliseconds for up to 5 seconds, until it names the model.

The claim itself and a repeated judgement of the process during a creation or an
observation disclose nothing. A cancellation neither sends the anonymous request nor
discloses anything. If access has ended in the meantime, a refusal names no blockers.

### Conflicting settings

A shared service loads every setting as soon as a project opens. The route is
therefore refused before that, and each blocker names the conflicting place as
`personal`, `ancestor` or `worktree`. On a dedicated service the same conflicts
are reported as `Isolated` and do not block. No settings file is changed.

A dedicated service also loads the settings of the machine: the system directory
and, on macOS, the managed preferences. OpenCode has no switch for them. Their
presence alone therefore refuses the stage before the project opens, with the
source `system`.

OpenCode also loads settings from an organization or an OpenCode Console account
when a project opens. It keeps these sources in its data directory. The adapter
therefore reads the database of the service there and refuses such a source
before the project opens, with the source `account`. A database that it cannot
read and an old `auth.json`, which OpenCode would import, are refused as well.

### Reads and their answers

The session denies everything except an ask for each approved tool. The adapter
answers a waiting read once, after it has checked the current access, the
requested path and the real path. It refuses:

- A path outside the checkout.
- A path with a protected name in it, in any case of letters: a file or directory
  named `.git`, a name that starts with `.env`, or a name that holds `.env` or
  `.envrc` with no further letter after it. `.envprod` and `process.env.ts` are
  therefore refused. `.gitignore` and exactly `.env.example` stay readable. So do
  names that start with `.environment`, unless a later part is an `.env` word, as
  in `.environment.env`.
- A file whose directory would add an unapproved `AGENTS.md`.
- A request that does not name its call, because no record could prove its answer
  later.

Every other request is rejected. OpenCode 2.5.1 ends the session at a rejection,
so the stage then ends as `cancelled`. The right to observe a stage is enough to
reject a request. An actor that may observe but not read therefore rejects a
waiting read.

If a running stage already holds a finished call that the rules below do not
permit, the adapter answers no further request and returns `UnknownOutcome`. It
reads the history again before each answer, not only once after it has listed the
waiting requests.

A completed session counts only if the settings still pass and its history holds
nothing but permitted parts:

- A completed read counts if the route permits it now and Tessera has recorded
  its own answer to it. After a permission of another client the outcome stays
  unknown. The access rule is asked at the answer and not again at the end.
- A failed `read` is harmless. So is a failed call of a tool that the route does
  not name, unless the restriction lists `tools` as optional.
- A call that ended with exactly `The user declined this tool call` is harmless,
  unless it is a call of `execute`.
- Any other failed call leaves the outcome unknown.
- A part of a model reply other than text, reasoning or a tool call leaves the
  outcome unknown, also while the stage runs.

A message that shows instructions must hold approved content in the form that
OpenCode 2.5.1 writes. Any other one gives `UnknownOutcome` with a blocker for
`instructions`, also while the stage runs.

Tessera records its answer after the service has accepted it. If the process ends
or the reply is lost in between, the session never counts as completed. Start a
new attempt then. The same holds for a session with reads that an earlier version
of Tessera answered, because that version kept no such record. A second process
that observes the stage in the same moment gets `UnknownOutcome` once and can
observe again.

Failed and cancelled sessions need no such proof.

### Cancel a restricted stage

Cancellation needs no passing settings, so a refused stage can still be stopped.
Before it sends a stop request, it checks:

- **The process.** It must be the one that the route names. Without a `service`
  in the route, the call remembers the first process and compares it with the one
  that answers its second look. A service of another version gets no stop request.
- **The session.** Its place and metadata must be those of the target.
- **The saved operation.** It must be submitted and name this session.

If one of them does not match, or if the service information, the session record
or the saved operation cannot be read, nothing is sent and the call fails. Nothing
is sent either if access has ended, or if the work cannot be observed and the saved
record that then decides cannot be read. Work that cannot be observed for another
reason is still stopped.

With proven settings the call opens the project to observe the work. It does so
without the anonymous `GET /api/info` that any other call sends before it opens
the project.

Without proven settings the saved record alone decides whether the stage has
ended. If it already proves the end, it keeps that result: the requests go out,
and the call returns `UnknownOutcome`. The requests of such a cancellation are
`server.info`, `session.get`, the list of child sessions, `session.active`,
`job.list`, `job.cancel` and `interrupt`. None of them opens the project. This was
observed with OpenCode 2.5.1 on macOS.

### Limits of a restricted stage

- The process ID is what the answering service reports about itself. It does not
  prove what the program does. Tessera trusts the installed OpenCode 2.5.1.
- The adapter asks again which process answers only at
  [certain points](#what-an-optional-control-does-not-excuse) of a call. Another
  process could take the address between such an answer and a later request.
- Another client can still answer a waiting read, and OpenCode then runs it. The
  adapter stops its own answers once that call has finished, and it withholds the
  result. A short window remains between its last look at the history and its
  answer. Give Tessera exclusive control of the permission replies.
- While the adapter answers a permission request, an interruption waits until the
  answer is recorded. A slow database delays it.
- Two approved root instructions are always refused if one contains the text of the
  other, because the shorter text then counts twice.
- An approved root instruction that is a symbolic link is refused at the
  `submission` under the rule `Differs`. This also holds for a link to a file of
  the same checkout. Put a regular file there, and approve it again if its digest
  has changed. For this rule the checkout itself may lie behind a link.
- An MCP server can outlive a service that had to be killed. Tessera does not look
  for it.
- The password of the service reaches neither the `shell` tool nor an MCP server.
  This was observed with OpenCode 2.5.1 on macOS. Other platforms are not verified.
  Another process of the same user can still find the password.
- A cancellation without proven settings still lists and cancels jobs, because
  `job.list` and `job.cancel` open no project.
- A dedicated service lists the skills in `.agents/skills` of its private home. It
  lists neither those of the checkout nor those in the home of the user. This was
  observed with OpenCode 2.5.1 on macOS. The session denies the tool `skill` unless
  the route names it. With the tool, every listed skill needs an approval. Without
  it, a route that approves a skill is refused, so approve none and put the text
  into the payload.
- The diagnosis of conflicts does not list the skills in `.agents` directories.
- The diagnosis of personal settings reads `.config` in the home directory of the
  route and does not follow `XDG_CONFIG_HOME`. A dedicated service loads neither.
- A file can change between the check of a read and the read itself. Give the
  stage exclusive control of its checkout.
- A later refusal does not undo a read that OpenCode has completed.
- Another client can save a native grant while the prompt runs. The adapter finds
  it only afterwards and then withholds the result.
- Settings and instruction files above 1 MiB count as unreadable.

## Browser checks

A check stage of a harness can look at a page of the candidate in a real browser.
This section is for the person who sets up the host. To write a check and read
its result, see [Browser checks](../api/README.md#browser-checks) in the API.

Four parties share the work:

- **The tool** is what a stage calls, `browser-view` or `browser-check`. It reads
  the candidate, claims the check in the database, stores the evidence and
  returns the result.
- **The runner** opens one page, waits for its marker, performs the steps, reads
  the page once more, takes the picture and closes the page. It compares the page
  with the saved one before and after each step. It repeats a failed reading
  once and never repeats an action.
- **The gate** stands between the browser and the candidate. It listens on the
  loopback under a random name for each check, shows the candidate in a frame and
  passes requests on to the candidate only.
- **The adapter** connects one browser. It opens, reads, uses, captures and
  closes a page by its ID. It has no operation for an upload or a second address.

### Register a browser

Get both tools from `browserTools` in [local-browser.ts](../local-browser.ts).
It is an Effect that needs the database. The numbered steps hold for every
browser, also for [OpenCode Desktop](#register-opencode-desktop). This example
registers Orca:

```ts
const adapter = orcaBrowser({ command, worktree, workspace, captureRoot });

const { view, check } = yield* browserTools({
  name: "orca",
  adapter,
  site: { candidate, serve },
  outputs: orcaOutputs.implementation,
  ownerId,
  permit,
  retentionSeconds: 86_400,
});

const registry = Result.getOrThrow(createRegistry([view, check]));
```

1. Run the migrations of the state first. The tools need
   `014_browser_checks`.
2. Let `site.candidate` read the project, the revision and the SHA-256 digest of
   the inputs. The tool asks before the page opens and again after the last
   reading. Another answer leaves the check open.
3. Let `site.serve` start the candidate and return its origin. Only the form
   `http://127.0.0.1:<port>` is accepted. Stop the candidate with the scope.
4. Name the owner of the evidence in `ownerId`. `permit` decides on each file
   before it is stored, and `retentionSeconds` is the shortest time to keep it.
5. Set `captureRoot` to the real path of the directory in which the browser
   leaves its pictures. An accepted picture is removed there after it was read. A
   refused one stays.
6. Pass the registry to the `operations` of the harness host. Grant
   `browser.view` or `browser.act` in `operations.authorize`, which is asked
   before and after each call. The right to look does not include the right to
   act.
7. Answer `operations.available` with `isBrowserReady(adapter)` for these tools.
   For a preflight, pass the result of `unavailableTools` as
   `Policy.unavailable`.

With the seventh step a launch is refused as `Invalid` while the browser is
missing or offers no isolated profile, and the refusal names the stage. During
the run no agent gets a prompt while the browser of a later check is away.
Without this step nobody asks, and the check ends as `inconclusive`.

### Register OpenCode Desktop

Use the adapter [openCodeBrowser](opencode-browser.ts) and the output reader of
OpenCode:

```ts
const adapter = openCodeBrowser({
  client,
  sessionID,
  workspace,
  captureRoot,
  desktop: { build: "2.6.4", profile: "browser-checks" },
});

const { view, check } = yield* browserTools({
  name: "opencode",
  adapter,
  site: { candidate, serve },
  outputs: openCodeOutputs.implementation,
  ownerId,
  permit,
  retentionSeconds: 86_400,
});
```

- `client` is a client of the OpenCode 2.5.1 service that the desktop is attached
  to. A service of another version is refused.
- `sessionID` names a session that you keep for checks. The desktop must show it,
  so open its tab there once. Never name the session of an agent stage.
- `workspace` is the workspace lease of the check.
- `captureRoot` is the real path of `opencode/browser-exports` in the cache
  directory of the service. The service must run on the same machine, because
  Tessera reads the pictures there.
- `desktop.build` is the version of the application. State it yourself, because
  OpenCode does not report it.
- `desktop.profile` names the profile of the desktop. Set it only for a desktop
  that has [its own profile](#give-opencode-desktop-its-own-profile).

### Give OpenCode Desktop its own profile

A desktop shares one browser profile among all its sessions and with the person
who uses it. `OPENCODE_BROWSER_PROFILE` does not change that: a second desktop
with the same home directory joined the running engine and received its cookies.
Only a desktop that the host itself started with its own home directory has its
own profile. Set `desktop.profile` only for such a desktop.

Without `desktop.profile` the adapter does not offer `isolated-profile`, and the
launch is refused. Tessera cannot verify what you state there. The gate still
counts foreign cookies. If one arrives before the marker is found, the check ends
as `profile`.

### Choose a browser

A stage names its browser in `tool.adapter`. Otherwise the default of the host
counts. If the chosen browser cannot be used, no other one takes its place.

- **Orca** and **OpenCode Desktop** each have an adapter. A host can register
  both, each under its own name. Neither replaces the other.
- **A headless browser** has no adapter. A host that supplies one registers it
  under a name of its own, such as `headless`. It then runs only where a stage or
  the default of the host names it.

### What each adapter can prove

Orca must run on the same machine, be ready and know the worktree. The adapter
was checked with Orca 1.4.310 on macOS.

OpenCode Desktop must be attached to the service and show the session of the
checks. The adapter was checked only with OpenCode Desktop 2.6.4 and the service
2.5.1 on macOS.

| Question | Orca | OpenCode Desktop |
| --- | --- | --- |
| Is it the same browser? | Yes. Orca names its version and its running process, so a restart ends the check. | Yes. The service names its version and its running process. A desktop that restarts loses its pages, which ends the check. |
| Is the profile isolated? | Yes. Each check gets a new profile, and it is deleted with the page. | As far as the host [states it](#give-opencode-desktop-its-own-profile). All checks of this desktop share the profile. |
| Is it the same page? | Yes. Every command names the page by its ID. | Yes. Every program names the tab by its ID. |
| Did the page leave its address? | Yes. Orca reports the address of the page. | Yes. The desktop reports the address of the tab. |
| Was the page loaded again at the same address? | Unknown. | Yes. The desktop counts the loads of a tab. |
| Did the page have the focus? | Unknown. The picture is taken by the ID of the page and needs no focus. | Yes, and the picture needs it. If another tab or session is active, the picture is missing and the check stays open as `unfocused`. |
| Did an action take effect? | Unknown. Only the reading after the steps shows it. | Unknown. Only the reading after the steps shows it. |

Both browsers describe a page as text, which has two effects on a check:

- The roles `textbox`, `searchbox`, `spinbutton` and `combobox` have a value and
  no text. All other elements have a text and no value. OpenCode Desktop hides
  the value of a password field, so such a field has neither.
- A button that shows only an icon gets its name as its text.

The [limits of a check](../api/README.md#limits-of-a-check) apply to every
browser.

### Limits of OpenCode Desktop

- The adapter sends a [fixed set of small programs](opencode-browser-code.ts).
  Each call runs one of them as an automation of the service. No model takes
  part, and nothing appears in the history of the session.
- The adapter removes an automation after its run. If the outcome is unknown, the
  automation stays in the list of the session, because its removal would hide a
  program that may still run. It can also stay if the answer to its creation or
  its removal was lost.
- The name of such an automation begins with `tessera-browser-`, and its trigger
  lies in 2099. You may delete it by hand when its program has ended.
- A page description longer than 30,000 characters is refused, because a part of
  a page never decides an assertion. The service also limits an answer to 32 KiB,
  which a text with many non-Latin letters reaches earlier. In both cases the
  check ends as `refused`.
- A picture that is not imported stays in the cache of the service.

The [live cases](../local-desktop.test.ts) run on macOS only. Set
`TESSERA_TEST_DESKTOP` to the absolute path of the installed `OpenCode.app` and
`TESSERA_TEST_POSTGRES=1`. They start a disposable copy with its own home
directory and never the application that a person uses.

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
sending.

The third argument of `openCodeResearch` is a `ReadApproval`. Build it with
`readApproval` to require one Tessera approval per read, or pass `noReadApproval`
for a read that needs none. The approval is bound to the operation ID and the
`readDigest` of the profile, and it has an expiry. Your function `consume`
receives these three terms. Let it compare them with the saved approval and
refuse any other one, so that one consumed approval serves one read. It runs in
the transaction that records the grant.

The terms are fixed when the layer is built. The `grant` of a layer built with
`readApproval` therefore serves only the operation that the terms name. `submit`
and `observe` do not ask for the approval. A layer built with `noReadApproval` has
no such limit.

A refused approval leaves the native request pending. In the same layer a later
`grant` works only before the expiry and only if `consume` then accepts the
approval, for example once it has been granted. Another operation or a new expiry
needs a layer built with a new `readApproval`. A pending request does not depend on
the layer. The `grant` of a new layer with the same options and profile can still
answer it.

If access ends after the grant is recorded, the approval is spent without a read.
A new operation then needs a new approval. After a lost reply use `observe` with
the original profile and target. Never replay a fenced operation. A crash can
leave an unknown outcome.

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
