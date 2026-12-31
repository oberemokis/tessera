# Orchestration

Resolves run settings before coordination and dispatch.

## Responsibilities

- Turn a task and workflow into executable stages.
- Validate proposed plans, select agents and schedule eligible work.
- Coordinate execution, evaluation, human decisions and bounded retries.
- Reconcile persisted attempts with execution engines after interruption.
- Begin with sequential routes; extend scheduling to dependencies and parallel
  work when required.

## Collaboration

Uses [core](../core/README.md) decisions and
[workflows](../workflows/README.md) definitions to coordinate the other layers.
[Policies](../policies/README.md) constrain actions before they are dispatched
through [runtime](../runtime/README.md). LLM-generated proposals pass
deterministic validation before changing execution state.

## Guided execution

The [local entry point](../guided.ts) runs one `plan → approve → implement →
test → review` route. Supply a resolved snapshot, proposed plan, commit ID
and assigned approver to `startGuided`. The launch digest binds those inputs,
the project registration, OpenCode origin and model. The authority callback
must resolve current identities and permissions independently of the request.
The host owns access to the project, a restricted OpenCode service and trusted
read-only checks. Keep credentials and live service handles out of the launch.

1. Install the journal migrations, `migrateOperations` and `migrateGuided`.
   Register `registerGuided` with the local Effect runtime before `DBOS.launch`.
2. Read the stored proposal with `readGuided`. Only `actGuided` with a current
   ticket and the assigned approver can release it. Pause and resume use the
   approved boundary before allocation. Editing a profile does not edit a run.
   An unauthorized answer leaves the gate open. If the assigned approver
   encounters an expired or stale grant, the run fails in the same transaction.
3. Start the registered workflow with the ticket. Recover an interrupted DBOS
   invocation by ID. After a normal wait, a decision or a new observation can
   wake a new invocation with the latest ticket. See the [worker](../guided-worker.ts)
   and [restart test](../guided.test.ts) for the local wiring.

The [journal](../state/guided-journal.ts) records the approval and outcome.
[PostgreSQL steps](../state/postgres-guided.ts) record each intent before
allocation, session creation, submission, interruption or testing. A stale
cursor cannot write. The [runtime coordinator](guided.ts) looks up an existing
session and reconciles a submitted operation. An ambiguous allocation, missing
session or lost test result needs reconciliation; the engine cannot resubmit it.
After runtime lookup, the submission transaction rechecks the approved grant
and commits the observation cursor with the runtime claim. A denied grant
leaves an audit record and no submission. Restoring policy and write access
cannot reactivate a revoked approval.

A completed prompt only permits a checkpoint. The [review](guided-review.ts)
requires fresh observations for every frozen check on that candidate and
attempt. The store rechecks the grant and policy in the transaction that
verifies and pins the report. If the grant was revoked or policy rules out
the result, the run fails without crediting the check or repeating it.
A lost reply stays uncertain. A failed check can start a distinct attempt
within the frozen bound. Missing evidence cannot pass.

The requester can stop an owned session after losing write access. Keep the
lease and grant observation and interruption until the session stops. Recovery
from an unacknowledged interrupt (`cancelling`) checks for a terminal result.
If still running, it reports `Uncertain`. A fresh `cancel` on the latest ticket
authorizes another interrupt after reconciliation. An acknowledged request
(`draining`) only needs observation. A late completion retains its reference
without turning cancellation into success.

For a run that [started from an issue](../api/README.md#runs-from-an-issue),
[judgeIssueStep](issue-start.ts) decides whether an approval, a resumption or a
step that gives work to the agent may proceed. The function is pure: its caller
supplies what the host reports about access and content, and the open items of the
brief. The local entry point asks before it allocates a workspace, opens a session
or sends work. Rejecting, pausing, cancelling and observing are never judged here.

## Nested harnesses

Use the [local harness entry point](../harness.ts) for one
[ordered tree](../workflows/README.md#ordered-harnesses) inside a dedicated,
authorized running execution. The caller owns the outer journal and decides
how to use the result. Install the journal, `migrateOperations` and
`migrateHarness` in that order. Register `registerHarness` before `DBOS.launch`
and start the workflow with the ticket from `startHarness`. See the local
[worker](../harness-worker.ts) and [recovery tests](../harness.test.ts).

The host authorizes each command, admits the plan under current policy and
supplies a versioned, synchronous, pure evaluator. Besides the plan, `admit`
receives the name of the executor or tool that each stage really uses: the
selected one at launch, the saved one afterwards. Use only approved inputs and
references. For agents, provide a restricted OpenCode service with current
workspace and operation checks. The snapshot binds the execution, plan,
evaluator version, service origin, workspace, directory and model. Credentials
stay in the adapter. A service observation identifies evidence; only a checked
verdict can release an output.

[PostgreSQL](../state/postgres-harness.ts) stores the frozen tree, deadline
and attempt ledger together. `readHarness` projects each child ID, reservation,
spend and result from this snapshot. Each advance locks the execution and
compares the cursor. The prompt claim and observation intent commit together
after a fresh policy check. After a crash, resume the same DBOS workflow by ID.
A replay catches up to the stored cursor. If a concurrent caller commits a
cancellation or submission first, the driver follows the newer cursor for
the same plan. It cannot allocate another child or resubmit the attempt.

`cancelHarness` takes a current ticket. Drive the stop with the workflow or
`stepHarness`. Expiry, an ended outer execution or withdrawn plan admission
also stops new work at a database transition. So does withdrawing a required
native grant after the prompt is submitted; before that, the run is only held.
Cleanup still requires driver and runtime permissions. A live prompt needs an
interrupt and a terminal observation before its branch settles. A late success
cannot release an output. DBOS wakes every second while the service confirms a
running prompt.

An uncertain session, submission or interrupt blocks automatic progress.
Reconcile the original operation before continuing with the latest ticket.
A newly requested interrupt is also sent while the state of the agent is
unknown, or cannot be read but the service still names its session. If the read
of the work fails, the lookup of the session also needs the grant `loadSession`.
Without it the interrupt is refused and nothing is sent. If the lookup fails
too, or names no session or another one, the interrupt stays pending and a later
step can send it. Once the state shows the agent running or unknown, the step
saves the interrupt as under way before it sends it. No later step sends it
again, also if the runtime refuses it. An agent that was read as ended gets
none. A new `cancel` asks for another interrupt.
The deadline bounds admission and result acceptance, not remote termination.

A restricted stage whose service or settings no longer pass their check refuses
the read with `Denied`. The interrupt stays pending until the check passes
again. Stop such a stage with `requestCancellation` of the runtime. It needs no
proof of the settings. It still needs the approved process.

## Private run settings

[resolveRun](settings.ts) takes the ordered files from
[resolveConfiguration](../workspace/configuration.ts) with trusted layer kinds
and logical roots supplied by the caller. Supply one developer's global `user`
defaults and `personal` overrides, and their `private` files for the registered
project. Use root-relative source names, never credentials or absolute paths.
Equal scopes retain import order. Resolution reads and writes no files.

Declare the [18 groups](../core/settings.ts) at file level or inside a named
profile's `settings`. Select a complete route by explicit choice, then a
`byTaskType` entry, then `defaultProfile`. A mapping key declares the task
type. Missing choices and unresolved selections block launch. Profile settings
follow harness settings and precede the selected agent's presentation, model,
agent and context preferences. Personal, private, parent and run layers follow.
A same-name definition replaces the ordered route. Its settings still merge
with earlier definitions; coordinator ceilings and approvals remain binding.

Scalar preferences override; maps and harness options merge by ID. Edit
ordinary lists with `{"replace":["a"]}` or `{"extend":["b"]}`. Requirements,
checks, approvals and denials accumulate; permissions and data access narrow.
Resource, tool, composition and retry ceilings take the minimum. Inspect
`values`, `origins` and `rejected` together. The snapshot masks runtime
connections, instruction variables and skill options. Other strings must be
non-secret identifiers or public content. Keep the frozen result private.

`paths` replaces a binding at a time. Relative paths start at the declaring
file; an `@alias` uses its definition's root. The result names logical project,
module, user or workspace locations. Filesystem grants, route dependencies,
durable storage and live policy enforcement belong downstream. A snapshot
is a launch preview, not authorization.

## Read-only preflight

Pass the frozen result of `resolveRun` to [inspectRun](preflight.ts) with
current actor-scoped policy and the consumed attempt counts for stages about
to run. Include the initial attempt in each limit. Omit completed stages from
the pending counters. Repeat before setup and each dispatch, including retries.
A non-null `validation` blocks execution. Inspect `snapshot.values`, `origins`
and `rejected` for explanations. Supplying an earlier snapshot adds the names
of changed fields. Only the redacted projection participates in comparisons.

The trusted caller supplies inert manifests keyed by `orchestrator:ID`,
`harness:ID`, `tool:ID`, `agent:ID` or `decision:ID`, including all transitive
capabilities, implementation `use` for configured harnesses and certified
checks. Mark every candidate-changing component `mutates`; `write` implies it.
Checks must follow the final mutation. Human review requires a decision.
Disabled stages cannot supply inputs, approvals or checks. `enabled` defaults
to true. One producer owns each output. No reordering or implicit retries.

Supply the intersection of original and current grants. Setup requires the
`setup` capability and the exact approved command sequence. Logical path
grants pin canonical destinations under registered canonical roots.
Inspection resolves symlinks but never imports extensions or runs setup.
It does not lock the filesystem or grant authority: use stable trusted roots
and enforce current policy and confinement at the actual operation.

## Trusted extensions

[SDK 1](extensions.ts) accepts a self-contained UTF-8 TypeScript script with
erasable types, a local `run` binding and no runtime imports. For example:

```ts
import type { Extension } from "./extensions.ts";

const run: Extension = ({ text }) => text.trim();
```

Type-check separately. The loader strips types with the pinned `amaro` package
and rejects syntax that needs generated code, such as `enum`.
Only synchronous string results are supported. This is full host process
trust, not isolation. Admit only reviewed self-contained code; the digest
does not cover ambient resources or additional code loaded by the extension.

The trusted resolver supplies the canonical source identifier, component ID,
exact stable `major.minor.patch` version and numeric SDK version. Decode source
strictly as UTF-8 without normalization. Persist `lockExtension`'s frozen
SHA-256 identity with the run. Inspection and locking never execute code.

Before each `runExtension`, obtain an independent explicit current grant
for that exact identity and actor after preflight. Pass `undefined` on denial
or revocation. A new approval cannot update an existing run's lock. Only
SDK 1 executes. Compilation and invocation use the same checked string.
Failures retain the original lock without source, input or exception text.

## Typed tools

[Register tools](tools.ts) as groups of trusted descriptors bound to a
built-in Effect, fixed script runner or external AbortSignal adapter.
Use strict JSON wire schemas. Script stdout is a single JSON value.
Pass only approved implementations; the agent supplies an ID and JSON
input, never a command, transport endpoint or permission. The script owner
must confine execution, bound streams and terminate children on interruption.

Call `startStage` once per actor, project, revision, access scope and
environment. Supply a resolved role-specific optional list and mandatory
calls from trusted policy. Mandatory calls run in order before the optional
interface exists. Keep `results` with the harness; a completed operation
may report a failed check. Evaluation and dispatch gates consume that
evidence. Expose only `tools` and `invoke` to the agent.

`authorize` must check current authority over the exact request, including
the target resource. Denial blocks lookup and delivery. Cache only pure
optional observations within the stage, keyed by fixed binding and exact
JSON input. Never mark writes or live observations pure. Each execution
consumes one slot, including replays and cache hits. `bytes` caps each wire
payload; `timeoutMs` limits each call to the smaller stage or tool deadline.
Effect interruption is cooperative. An abort signal does not confirm remote
termination. Adapters own durable intent and reconciliation for external
effects; this runner does not retry.

## Host writes

[Host operations](host-operation.ts) send one approved write to a repository
host. `runHostOperation` performs a write. `reconcileHostOperation` settles
one whose outcome is open. The trusted caller supplies the
[store](../state/postgres-host-operations.ts), the adapter, the confirmation
of both repositories and the current authority checks. The repositories are
confirmed right before each request, and also before an observation. A refused
confirmation ends the call before that step. Its cause is returned only to a
caller who may still read both repositories. Any other caller gets `forbidden`,
and the audit then holds that one entry for the call.

Read access to the source and the destination is checked before the lookup, in
the transaction that permits a request, and before an outcome or the denial
`stale` is returned. `read` reports who asks and where the alias leads now.
Another actor, project, API address or repository is `forbidden`, even with access
of its own. Each check asks for both repositories, and the audit entry names the
actor of the first answer. An actor of another project gets the entry in that
project, without the alias. Without any answer the actor is `unresolved`, and the
entry stays in the project that the intent names. The caller receives the same
`forbidden` each time.
The route that builds the intent must check that the run belongs to the project
and the actor.

A source or a destination that was saved for another project is refused with
`approval` before anything is stored. The store also computes the digest of the
intent itself. Another digest is refused with `approval`, whether or not an
operation exists, and the approval stays usable.

The stored state decides what a call may do:

- `recorded`: no request was sent. Both functions send the write.
- `dispatched`: a request may have arrived. A run returns `uncertain`.
  Reconciliation observes the host first.
- `absent`: no attempt had an effect, and none so far can have one later.
  A run returns `absent`. Reconciliation sends the write again.
- `observed`: one effect belongs to the operation. Both return its receipt.

A call sends at most one request, and each request needs a valid approval.
Reconciliation repeats an open request only if the host reports final absence
or still recognizes the operation ID. An unanswered observation sends nothing.
An observation with several effects under the operation ID, or with one that does
not match the write, stays `uncertain` and sends nothing. A refused repeat stays
`uncertain`, because the refusal says nothing about the first request. An existing
effect can be attributed without a valid approval. Access, the policy and the
expiry are checked in the transaction that permits a request. A change after that
commit can miss a request that leaves within ten seconds. An adapter that asks the
host anything before its write, as a push does, checks all of them once more. This
last check comes directly before the write. For a write over the API, it follows the
access facts and the call budget. If one of these two refuses the write, the approval
is not checked, because a failed check can revoke it. If access or the approval has
ended, the adapter sends nothing.

A sender can stop between its mark and its request. Two rules keep a late request
from causing a second effect. Each request carries the number of its attempt, and
the host refuses every attempt that it has reported as absent. A sender that needs
ten seconds or more from the start of its mark sends nothing. A last check must
permit the write within 30 seconds of that start. This longer time is subtracted
from the period in which a repeat is allowed.

A delivery gives the reason `unconfirmed` if its sender needs those ten seconds, if
its last check comes too late or if the store cannot complete that check. Nothing is
sent in these cases, and the operation ends as `absent`. If the store cannot save this
outcome, the operation stays `dispatched` and the call fails. A check that denies the
write is complete, so it never gives `unconfirmed`, even if it is slow.

A reconciliation that repeats an open request can meet the same cases. It then sends
nothing and reports no reason. The operation stays `dispatched`, because the earlier
request can still have an effect.

The [attempt trail](../state/postgres-host-attempts.ts) records each decision about
an attempt, in the transaction that makes it. If the entry cannot be stored, the
change is undone as well. An attempt with an open outcome has no `settle` entry.

| Event      | Result               | Reason              |
| ---------- | -------------------- | ------------------- |
| `dispatch` | `accepted`           | `attempt <n>`       |
| `settle`   | `observed`, `absent` | `attempt <n>`       |
| `dispatch` | `denied`             | `stale attempt <n>` |
| `settle`   | `denied`             | `stale attempt <n>` |
| `confirm`  | `denied`             | `stale attempt <n>` |

A stale mark has the number that it would have received. The winner has the same
number with `accepted`. An entry names the operation, the action and the alias,
but no content, revision, effect or host identifier. An accepted confirmation and
a mark that is unsafe to repeat leave no entry.

A `settle` entry with `absent` does not say why. A refusal by the host and a write
that was held back after its mark look the same there. The receipt of the call names
the reason. A review request and a comment also store that receipt. A push, a workflow
start and a merge do not, so only that call learns their reason.

An adapter must guarantee the following:

- `installation` and `settings` name the installation that it was built for and
  the fingerprint of the registration that it was built from. `action`, `apiRoot`
  and `principalId` name the only kind of write, API address and account that it
  uses. A write that names another one of these is refused with `approval` before
  anything is stored.
- `prepare` is optional and does slow work on this machine before a request. It
  runs before the repositories are confirmed and before the mark, so it does not
  use up the time limits. It asks no host and never fails. `dispatch` reports what
  went wrong. The adapter of a [publication](../workspace/README.md#publishing-a-branch)
  copies the accepted commit here.
- Each call of `dispatch` sends at most one request. A missing reply is `HostUnknown`.
- An adapter that asks the host anything first runs `mayStillSend` as its last
  check. Nothing that waits comes between the answer and the write. For `false` the
  adapter sends nothing and answers `"refused"`, unless a write of the same
  delivery has started before.
- An adapter that reads anything after an accepted answer runs `keepAccepted` first
  if no later observation can attribute the effect. The effect is then known even if
  the caller or the process stops during that read.
- The host itself enforces the expected revision.
- `"refused"` means that this request has no effect.
- An observation is `"absent"` only if no attempt up to the given number had an
  effect and the host refuses each of them from then on, even one that is sent
  later. A later observation with a lower number does not reopen an attempt. An
  adapter that cannot enforce this returns the list of effects. An empty list
  proves nothing.
- `idempotencyMs` is the time in which the host answers a repeated operation ID
  with its first effect, less the time that one request can take. It is `null`
  if the host treats every request as new. The database measures it, so its clock
  must not be set back. An age below zero never permits a repeat.
- Evidence has the declared shape. An answer with any other part counts as
  missing. An observed effect carries an operation ID only if the host stored it
  in a field that no other account can set. Without such a field the adapter
  reports no operation ID, and the write stays `uncertain`.
- A locator and a revision can start with `-`. An adapter that runs a command
  separates options from values.

Only a [controlled host](host-operation-fixture.ts) exists so far. A process
that stopped after `dispatched` may still have sent its request. The last check
before a request and its arrival are not one step, so a delay in the network is
covered only by the guarantees of the host. A call that ends with `stale` may
have sent its request, and a later reconciliation returns the outcome. An
`uncertain` write has no override. `recorded` in a restored older copy does not
prove that nothing was sent.

The adapters of a [delivery](host-delivery.ts) and a [publication](publication.ts)
copy `installation` and `settings` from the approved destination, so comparing them
with the intent proves nothing there. `recallBinding` compares the registration
at every request instead, and refuses another one or changed settings.

One delivery sends its write at most once, whatever the answer was. The first
dispatch that reaches the write holds it, even while it still waits for the last
check. A second one sends nothing, asks for no approval and leaves the answer of the
first one as it is. If the first one fails before its write, nothing was sent, and
the delivery can still use its one write. Each write also gets a connection of its
own, because Bun repeats a `PUT` by itself if the server closes a reused connection
without an answer.

A receipt names one reason for a refusal. An answer of the host comes first, then an
ended decision, then `unconfirmed`, and then the check that stopped the write.

`approval` does not say that nothing was sent: a request before it may have acted.
A revoked approval needs a new request ID, which can then repeat the effect, so
somebody has to check the target first.

### Recorded decisions

A recorded decision enables a route for one project, one repository and one
account. The route of a [publication](publication.ts) also names the web origin of
the server, because the token and the commits go there and not to the API address.
If the configuration moves the installation to another web origin, a new push is
refused as `disabled` until a decision names that origin.

A decision can end during a call. It is judged at each check of the approval, right
after the mark, and once more after the last check has passed. A call that finds no
decision sends nothing. Its receipt says `refused` with the reason of the route, such
as `disabled`. A decision that is missing only while a push is prepared does not end
the push. The rest depends on the moment at which the call finds that the decision is
missing:

| Moment                         | Operation  | Receipt        | Same command later |
| ------------------------------ | ---------- | -------------- | ------------------ |
| Before the operation is stored | none       | no `stored`    | sends the write    |
| Before the mark                | `recorded` | `stored: true` | sends the write    |
| After the mark                 | `absent`   | `stored: true` | sends nothing      |

The last column applies once the decision is back and while the approval is valid.
After the mark, another try needs a new request ID and a new approval. `stored` says
that an operation without an effect exists. It does not tell the last two moments
apart, and a receipt without it makes no statement.

A merge also compares the terms of its decision with those that the call planned the
merge under. Any difference ends the call as if the decision were gone, with the reason
`notAdopted`. The table above then says what stays in the store. A later call plans the
merge again under the decision that is recorded then. If the first call stopped before
the mark, the later one can still send the stored operation, also under changed terms,
as long as the decision requires the same checks. If it requires other checks, the
stored operation is another write. The later call is then denied as `conflict`, and the
merge needs a new request ID and a new approval.

The alias of a push can also leave the configuration during the call. This is no
missing decision, and nothing is sent. A call that finds it before the mark fails, and
a stored operation stays `recorded`. A call that finds it after the mark refuses the
push as `destination`, or as `unreachable` if the host is confirming the destination at
that moment.

A check of the approval that finds no decision leaves one denied entry in the audit
trail with the reason `approval`. The entry names the actor, the action and the alias.
A call that finds this after the mark leaves the `settle` entry with `absent`. It
leaves the denied entry too only if the last check itself finds it. Right after the
mark, and after the last check has passed, there is no denied entry.

Check these conditions before you enable a route. The code does not enforce them:

- The caller owns the run that a review, a comment or a workflow start names. The
  operation compares the actor and the project, but not the owner of the run.
- The source of a push is the repository of the checkout. The code does not compare
  the two.
- Both sources of read access, `read` and `caller` of the services, use one policy.
- The account of a push cannot bypass branch protections or rulesets.
- The installation of a push serves the smart HTTP protocol of Git. Without it Git
  can fall back to WebDAV, which ignores the expected value.
- No process below the project can read the environment of Git, which holds the
  token during a push. This covers every agent, hook and script of the project.
  Agents run as another user or in a container with its own process namespace, where
  they also cannot change the settings or hooks in the Git directory of the project.
- The owner has checked who can read the target of a push, a workflow start or a
  merge. The approvals of these writes name no readers, and nothing compares them.
- The owner accepts that the arguments of Git show paths, the address, the branch
  and the commit to other users of the machine.
- The owner accepts that a review request or a comment can start workflows and other
  automation, which can read its raw text.
- The owner accepts that every write addresses the repository by its path. An
  administrator can put another repository there after the last read that compares the
  ID of the repository, and that one can then receive the write. For a write through the
  API of the host this gap is less than 30 seconds, because the last check has to end
  within 30 seconds of the start of the mark. For a push the gap can last up to 60
  seconds more, because Git reads the branches again and uploads after the last check.
  The kinds of write differ:
  - A review request or a comment compares the ID in the last read before the write.
    The answer to a review request names the other repository, so the request stays
    `uncertain`. The receipt of a comment can say `published` with the approved ID,
    because its answer names the repository by its path at most. The notice
    `repository-by-name` tells the approver of both.
  - A push compares the ID in its identity check, because it reads no readers. Its
    receipt can say `published` with the approved ID for the same reason as that of a
    comment.
  - A workflow start compares the ID in its identity check. It names the workflow by
    its ID, and compares the repository and the workflow of the run only after the
    start. If one of them differs, the start stays `uncertain`. If the run cannot be
    read, the receipt says `published` without this comparison.
  - A merge compares the ID in its identity check. It sends the approved head, and the
    host refuses another one.
- The owner accepts that the visibility of the target of a review request or a comment
  can change in the same gap. The text can then reach more readers than the approval
  names. The notice `readers-can-change` tells the approver of a review request, and
  `unconditional` tells the approver of a comment.

## Review requests

A push never opens a review. [publishReviewRequest](review-request.ts) opens one
GitHub pull request or GitLab merge request, or changes one text of an existing
one. Each write is a separate [host operation](#host-writes) with its own
approval. `reviewPlan` returns what that approval covers without asking the
host. Call `previewReviewRequest` before asking for the approval. The preview
runs every check except the approval, writes nothing and reports the readers of the
destination, the review and the present commits of both branches. It also needs read
access to the source and the destination, and fails with `AccessDenied` without it.

`text` in the preview is the exact title and body of an opening, or the exact new
title or body of a change. Show it to the approver. A refused preview has it too.
It leaves out the marker of the operation. It is `null` for a change of the draft
state and for a change without a known form.

`visibility` in the preview says who can read the destination now, or is `null` if
the host was not asked. `review` is also `null` if the address of its page contains
white space or a hidden character.

Each request names the readers that the owner approves, in `visibility`. The preview
reads the present ones before any branch or review, and the write reads them last.
Other readers are refused as `audience`, and nothing is sent. The preview then shows
the present readers, but no commit and no review.

An opening names the source repository, branch and commit, the target branch and
commit, the title, the body and the draft state. [The policy](../policies/review-request.ts)
refuses it if a branch is not at its approved commit or if an open review
already proposes the same branches.

A change names one review by its number, the approved version, and one new title
or one new body. It is allowed only if the account of the operation opened the
review, the review is open, its target branch is the approved one and its
version is unchanged. The version covers the title, the body, the draft state,
whether the review is open, and both branches. A push does not change it. A change
with an unknown field, a further key or a value of another type is refused as `form`
before a payload exists.

A title or a body with a [hidden character](../policies/visible-text.ts) is refused
as `text`, because the approver could not see it. Hidden are control and format
characters, private and unassigned ones, half of a surrogate pair, the line and
paragraph separators of Unicode, and every character that Unicode ignores by
default. This includes an emoji that is joined with U+200D or styled with a
variation selector. A body can have line breaks and tabs, but a title cannot.

`routes` lists the recorded decisions. Each one names one project, one
installation, one repository and one account, and nothing in it is a wildcard. A
new write is refused before any request to the host in these cases:

- `disabled`: no recorded decision names its target.
- `source`: the provider cannot name the source of the opening.
- `text`: a line of the new body starts with `/` and a letter, also after spaces
  or tabs, and the host is GitLab, which can run such a line as a command.
- `draft-change`: the write changes the title of an existing review on GitLab,
  which keeps the draft state only in the title.

Before the operation is stored, these refusals leave no operation and no receipt.
Only the audit trail receives an entry. The approval stays usable, so the same
request and approval work after a missing route is enabled. If the decision ends
later in the call, there is [an operation](#recorded-decisions) and a receipt. An
earlier write keeps its outcome if its route is disabled later.

A new body ends with a marker that names the operation. After a lost answer, the
marker and the approved content attribute a review to its operation. A new title
has no marker, so its lost answer stays open.

Neither host accepts a condition with these writes, so a gap remains between the
last check and the write. The approved bytes name what can happen in it as
`notices`:

- `moving-head`: the source branch can move before an opening arrives. The review
  then shows the newer commit.
- `duplicate-race`: another client can open a review of the same branches at the
  same time.
- `unconditional-edit`: a change overwrites an edit of the same field. The other
  fields stay as they are.
- `source-by-owner`: a host that finds the source by its owner and branch can take
  another repository of that owner. Every opening between two repositories has
  this notice.
- `repository-by-name`: the host finds the repository by its path. Another repository
  that is put there less than 30 seconds before the write would receive the text. The
  [recorded decisions](#recorded-decisions) explain this gap.
- `readers-can-change`: the visibility of the repository can change in the same gap.
  The text can then reach more readers than the approved ones.

The receipt says what is known about the write:

- `published` names the operation that opened or changed the review. The host
  showed the approved content.
- `refused` means that this operation opened or changed nothing. It gives the
  reason only if this call saw one. A repeat of the same request sends nothing,
  except after a refusal as `disabled` [before the mark](#recorded-decisions) once
  the route is enabled.
- `uncertain` means that no answer proves the result. The call looks for the
  effect once and never sends the write again. A repeat of the same request looks
  again and sends nothing. If the effect stays hidden, compare `observed` with
  the approval and decide outside this operation.

A denied call fails with `HostDenied` and returns no receipt. The caller may not
write or see the outcome, the request ID belongs to another write, or another
participant changed the operation first. This proves nothing about the review,
because a request may already have acted.

`observed` is what the host shows after the outcome. It is `null` if that read
failed or if a value of the host does not fit the receipt, such as a page address
with white space or a hidden character. `review` describes the review of the
operation. If an opening has none, `review` is the one that the answer to the write
showed, or `null` without one. That review can differ from the approved one, and only
the call that received the answer can name it. `stale` names each branch of an opening
that is no longer at its approved commit. `others` lists further open reviews of the
same branches.

Each receipt is recorded in [`tessera_review_requests`](../state/README.md#review-requests)
without the title and the body. The caller supplies `record`, which stores it,
next to `store`, which holds the host operations. A request that is refused for
its form, or before its operation is stored as described above, adds no row.
Neither does a call that fails.

Known limits:

- Two openings of the same branches at the same time can both succeed on GitHub
  if their approvals name different operations. The later call lists the other
  review in `others`.
- A person can edit a review between the last check and a change. The change can
  overwrite that edit, and the receipt does not show it.
- The draft state of an existing review cannot be changed, because the REST API of
  GitHub ignores it without an error. Such a request is refused as
  `draft-change`.
- GitHub names a source only by its owner and branch. An opening from another
  repository of the same owner is refused there as `source`.
- For the same reason, an opening from a fork can create a review from another
  repository of the owner of that fork. The request names the fork in `head_repo`,
  but GitHub ignores a wrong name: on 2026-12-25 it answered 201 to a repository
  that does not exist. Tessera cannot prevent such a review and never reports it
  as `published`. A person must close it.
- The refusals of command lines and new titles on GitLab follow its documentation.
  The behavior itself was not observed. A command line in a code block is refused
  as well.
- The marker is recognized only with its own line ends. A rewrite to CRLF hides
  it, and a lost answer then stays `uncertain`.
- A review whose author was deleted attributes nothing. If one exists for the
  same branches, also a closed one, a lost answer stays `uncertain`.
- An opening on GitHub sends `maintainer_can_modify: false`, which asks GitHub not to
  let the maintainers of the target edit the source branch. The effect on a review from
  a fork was not observed on a live host.
- GitHub closes a review if its source branch is deleted. That is a decision of
  the host and no result of an operation.
- The commits, the title and the body are not searched for credentials.

## Run updates and review feedback

[publishFeedback](host-feedback.ts) posts one approved text as one new comment. An
`issue.update` goes to the issue that the run was started from, a `change.comment`
to a pull request or merge request as a whole, and a `change.finding` to one of its
lines. Each comment is a separate [host operation](#host-writes) with its own
approval. No comment is edited or deleted.

The owner approves the exact body, the readers of the repository, the issue or the
change, the commits that the text is about, and the line of a finding. `feedbackPlan`
returns what the approval covers without asking the host. Call `previewFeedback`
before asking for the approval. The preview runs every check except the approval and
writes nothing. It returns the body, the first reason against the comment, the page
and the present readers. It needs read access to the destination and fails with
`AccessDenied` without it.

`position` in the preview names the file, the side and the line of a finding, also of
a refused one. It is `null` if the finding was refused before its body existed. `url`
is `null` if the address of the page contains white space or a hidden character. It is
also `null` if the present readers are not the approved ones. `notices` lists what the
host cannot prevent. One of them is `repository-by-name`, because a comment addresses
the repository by its [path](#recorded-decisions).

The body names the run and the commit in its first line. The text follows in a
fence, so a mention, a reference or HTML in it has no effect.
[The policy](../policies/host-feedback.ts) refuses a text with a credential, a
private path, a reference to an artifact, an HTML comment or a line that looks like a
command. It also refuses the same hidden characters as in a
[review request](#review-requests), here as `hidden`. The path of a finding may
contain none of them either, and no tab or line break. An update of an unknown kind
is refused as `form` before a body exists. So is a finding with an unknown side, or
with a line that is no positive whole number. An address must lead to the destination.

These checks come right before the write:

- An update needs the actor, the repository and the issue of the start of its
  execution. Anything else is refused as `origin`. A closed issue is accepted.
- The readers must be the approved ones. An issue must not be confidential, and
  neither an issue nor a change may be locked.
- A change must be open and at its approved head. For a finding, the base and the
  start must match as well, and the host must show the line. A line that did not
  change is named by its new number only.

`routes` lists the recorded decisions. Each one enables some kinds of text for one
destination of one project. Any other write is refused as `disabled`, and a foreign
address as `link`. Both refusals send nothing. Before the operation is stored, they
leave no operation and no receipt. Only the audit trail receives an entry, and the
approval stays usable. If the decision ends later in the call, there is
[an operation](#recorded-decisions) and a receipt.

Every comment ends with a marker that names the operation. After a lost answer, only
a comment of our own account with this marker can belong to the operation.

The receipt says what is known about the comment:

- `published` names the operation that posted the comment. The host showed the
  approved content.
- `refused` means that this operation posted nothing. It gives the reason only if
  this call saw one. A repeat of the same request sends nothing, except after a
  refusal as `disabled` [before the mark](#recorded-decisions) once the route is
  enabled.
- `uncertain` means that no answer proves the result. The call looks for the comment
  once and never sends it again. A repeat of the same request looks again and sends
  nothing. If the comment stays hidden, look at the page before a new approval.

`observed` gives the ID and the address of a published comment, read again after the
outcome. If that read fails, they come from the answer to this call. `null` means
that the comment is not published, was not found or could not be read, or that a value
of the host does not fit the receipt, such as an address with white space or a hidden
character. `outdated` is `true` if the change no longer shows the line, and `null` if
the host does not say.

A denied call fails with `HostDenied` and returns no receipt, as for a
[review request](#review-requests). Each receipt is recorded in
[`tessera_feedback_receipts`](../state/README.md#run-updates-and-review-feedback)
through `record`, without the text and the path of a line. A request that is refused
for its form, or as `disabled` or `link` before its operation is stored, adds no row.
The caller also supplies `source`, which reads the captured issue of an execution.

Known limits:

- Private prose is not recognized, so the approval of the exact text is the control.
  The search for credentials also refuses harmless prose, such as a word behind
  `bearer`.
- The search for private paths does not recognize the name of a volume folder with
  more than four words, or with a comma or a semicolon.
- The same search refuses a short phrase behind some paths although it names no home,
  such as `/media/logo.svg is in docs/home/a.md`.
- The readers and the head can change after their last read, less than 30 seconds before
  the write leaves.
- A new request with a new approval posts a second comment.
- A comment changes the content version of its issue, from which another run may
  have been started.
- GitHub can cut a long patch without saying so. A line behind a cut between two
  hunks is refused as `position`.
- GitLab does not say whether a finding is outdated. Its format is not tested
  against a live host, so its route stays disabled until G-20.

## GitHub Actions

[startCi](ci-control.ts) starts one workflow that the owner has adopted. Each
start is a separate [host operation](#host-writes) with its own approval.
`ciPlan` returns what that approval covers without asking the host. Call
`previewCi` before asking for the approval. The preview runs every check except
the approval, writes nothing and returns the first reason against the start, the
terms of the approval and each action with the reason against it. `readCi` lists
the operations of one run of Tessera with the present state of their runs. It
never writes. Both need read access to the repository, and fail with
`AccessDenied` without it.

A client of the local API or of the CLI can preview a start, start it once the
owner has approved it, and read the state of a run. No client route approves,
repeats or cancels a run: the owner approves a start in the trusted host, and
the same request never sends a second start. Of two clients that race with one
request, the loser can receive `uncertain` and learns the outcome by repeating
the request. An alias that is unknown and an alias without a decision get the
same answers, so after the end of a decision only the state shows an earlier
start.

No action is enabled by default. `decisions` lists the recorded decisions of the
owner. Each one names the project, the repository, the account, one action, the
workflow with its path and the SHA-256 digest of its definition, one branch and
a rule for each input. `providers` maps each installation to its wire format and
enables nothing.

The approval covers the repository, the account, the actor, the workflow with
the recorded path and digest, the branch, its commit and the inputs. A decision
with another path or digest changes these bytes. The start then needs a new
approval, and a repeat of an earlier start fails with `HostDenied`. `readCi`
still lists that start.

[The policy](../policies/ci-control.ts) judges a request before anything is sent.
Before the operation is stored, a refusal leaves no operation. Only the audit trail
receives an entry, and the approval stays unused. If the decision ends later in the
call, there is [an operation](#recorded-decisions). A decision that changes during the
call has the same effect. The reason is `definition` for another path or digest, and
`workflow`, `ref` or `inputs` if the decision no longer covers the request. The policy
gives these reasons:

- `notAdopted`: no decision names this target and action, or the installation has
  no provider.
- `workflow`, `ref`, `inputs`: the request differs from the decision. A request
  that gives no valid operation is also refused as `inputs`, without an entry.
- `fork`: the destination is a change from another repository.
- `exactCommit`: the request needs one exact commit, but GitHub starts a workflow
  only at a branch.
- `attemptUnbound`: GitHub cannot limit a retry or a cancellation to the approved
  attempt, so it could affect a later one. No decision enables them, and no code
  can send them.

Then the call reads the workflow, its definition at the approved commit and, last,
the branch. It sends nothing if one of them differs from the approval.

The receipt says what is known about the start:

- `published` names the run and its first attempt. `revision` is the commit that
  GitHub showed right after the start, or `null` if that read failed.
- `refused` means that this operation started nothing. It gives the reason only
  if this call saw one. A repeat sends nothing, unless a missing or changed decision
  stopped the call [before the mark](#recorded-decisions) and the earlier one is back.
- `uncertain` means that this call did not prove a run of the approved workflow.
  GitHub returns neither the inputs nor an ID of the request, and a title proves
  nothing. So the operation stays `uncertain` for good, unless another call of the
  same request is still running. That call can store the receipt, and a repeat then
  answers `published`. Nothing is sent again in either case. Check `readCi` first. If
  it shows no run, check the runs at GitHub before asking for a start with a new
  request ID.

Once GitHub accepts a start and names its run, the call saves the ID of that run with
the operation before anything else is read. A saved ID survives if the caller ends or
the process stops while the run is read. It settles nothing: the `state` of such a
start stays `dispatched`, and a repeat still answers `uncertain` with `hostRun: null`
and sends nothing. `readCi` shows the run with its present state and its gate.

The call compares the repository and the workflow of the run with the approved ones only
after this save. If the call ended before that comparison, the saved ID alone does not
show that the run belongs to the approved workflow. `readCi` makes the same comparison
each time it reads the run, and the `gate` below is `mismatch` if the repository or
the workflow differs.

`gate` in the answer of `readCi` says what a run proves about the approved commit:

- `eligible`: the approved attempt finished with success on the approved commit.
- `failed`: it finished without success or was canceled.
- `mismatch`: the run uses another commit, or it is not the approved one.
- `inconclusive`: the run has not finished, could not be read or is not known.

Only `eligible` satisfies a gate. `published` says nothing about the result.

Known limits:

- The branch can move between the last check and the start. The run then uses
  another commit and can never satisfy the gate. The approved bytes name this as
  the notice `branch-can-move`.
- A started run costs minutes of the account, whatever its gate says.
- A process that stops between the answer of GitHub and the commit of the ID leaves
  no ID. `readCi` then shows no run.
- A caller who ends while the start request itself is still open leaves no ID, although
  GitHub may have accepted the start. `readCi` then shows no run.
- After a failed save the call goes on. No ID is left if the caller or the process then
  ends before the outcome is stored, if the outcome cannot be stored, or if the run is
  not one of the approved workflow. `readCi` then shows no run.
- The save of an interrupted call goes on after the caller has ended, so `readCi` can
  show the run a moment later.
- The digest does not cover what the workflow downloads while it runs.
- GitHub answers 401, 403 or 404 if the account lost its access. The checks then
  report a missing branch as `ref` or a missing definition as `definition`.
  Nothing starts in that case.
- `approved.ref` is the branch of the present decision, because the store holds
  the approved branch only within a digest.
- Only GitHub has a provider. A decision cannot enable GitLab.

## Controlled merges

[mergeChange](change-merge.ts) merges one approved pull request on GitHub with an
ordinary merge commit. Each merge is a separate [host operation](#host-writes)
with its own approval. Call `previewMerge` before asking for the approval. The
preview runs every check except the approval and writes nothing. It returns the
first reason against the merge, or the candidate with the terms of its approval.
`support` lists each method with the reason against it, and is empty if no host
was asked. The preview needs read access to the source and the destination, and
fails with `AccessDenied` without it.

The trusted host calls both functions. The local API and the CLI do not offer them.

No merge is enabled by default. `adoptions` lists the recorded decisions of the
owner in the trusted configuration. Each one names the project, the repository,
the account, one target branch, the method `merge`, the required checks, the number
of approving reviews and whether every discussion must be resolved. Text in a
repository, an issue or an agent cannot adopt a method. `providers` and `readers`
map each installation to its wire formats and enable nothing.

The approval names the head and the present tip of the target. It also covers the
target branch, the digest of the rules, the counted reviews, the required checks
and the message of the commit. Any change of them needs a new approval.

[The policy](../policies/change-merge.ts) names every reason for a refusal. Two of
them can follow from the request and the configuration alone. Before the operation is
stored, they leave no operation, and the approval stays usable. If the merge stops later
in the call because its decision [ended or changed](#recorded-decisions), the reason is
always `notAdopted`, and there is an operation. The two reasons are:

- `notAdopted`: no decision names this target and method, or the installation has
  no provider or no reader. Squash, rebase and a direct move of the branch always
  end here, because a decision can name only `merge`.
- `queue`: the request asks for a queue. No decision can adopt one, because an
  accepted entry is no merge.

Tessera reads before the merge, so only GitHub can refuse what changes in between.
The active rules of the target branch must therefore enforce the decision:

- `bypass`: the account can bypass a rule, or GitHub does not say whether it can.
- `queue`: the rules send every merge through a queue.
- `targetUnpinned`: no rule requires an up-to-date base. GitHub ignores such a rule
  without a required check, so it does not count then.
- `rules`: the rules do not permit a merge commit, or do not require the checks, the
  approving reviews or the resolved discussions of the decision.

The last reads before the merge have a fixed order:

1. The rules of the target branch, and whether the account can bypass them.
2. The reviews, the discussions and the checks.
3. The change, and then the present tip of its target.
4. Whether the head contains that tip.

[decideMerge](../evaluation/merge-decision.ts) judges these answers without another
request. Then the approval is checked once more, and one request names the approved
head. A refusal by these checks ends the operation. Another try needs a new request
ID and a new approval.

The receipt says what is known about the merge:

- `published` names the operation, the merge commit and its tree. The commit proves
  the merge: it has two parents, the second one is the approved head, its files are
  those of the head, and a line of its message names the operation.
- `refused` means that this operation merged nothing. It gives the reason only if
  this call saw one. A repeat sends nothing, unless the call stopped
  [before the mark](#recorded-decisions) and the cause is gone. Either a decision that
  requires the same checks is recorded by then (`notAdopted`), or a lost right
  (`forbidden`) is back and the approval was not revoked.
- `uncertain` means that a merge may have been sent, but this proof is missing. The
  call looks for the merge once and never sends it again. A repeat of the same
  request only looks again. The reason is `mergedElsewhere` if a repeat finds the
  change merged by a commit that does not name the operation.

A repeat needs a decision of the owner that requires the same checks. If the decision is
gone or requires other checks, the repeat fails with `HostDenied` and does not look for
the merge.

If the approval ends before anything is sent, the receipt says `refused` with the
reason `forbidden`. It does not say whether an operation is stored. An ended decision
gives its own reason instead, and an incomplete last check gives
[`unconfirmed`](#host-writes). Any other denied call fails with `HostDenied` and
returns no receipt.

Known limits:

- The rules can change between the last read and the merge. GitHub then applies the
  new rules, and the receipt does not show it.
- A merge can start workflows and close issues. The approved bytes name this as
  `notices`. A setting of the repository can also delete the source branch, which
  the notices do not name.
- Anyone with write access can report a status without a named producer. A required
  check therefore needs a rule that names the same application, and a required
  commit status is always refused as `rules`.
- A rule names no workflow. If the decision requires one for a check, only Tessera
  judges it.
- Tessera reads rulesets only. A branch with nothing but a classic protection is
  refused as `targetUnpinned`.
- Tessera does not learn from GitHub whether a discussion is resolved. If the rules
  require it, GitHub refuses a change with an open one, and the reason is
  `rejected`.
- The first parent of a published merge can differ from the approved tip, as long as
  the files are those of the head.
- Only GitHub has a provider.

## Triggers

A [webhook delivery](../api/README.md#webhook-receiver) only hints that an object
changed. [The flow](trigger.ts) reads the issue or the change again with the account
of the session, judges it by the [rules](../core/trigger.ts) of the trusted host and
[records](../state/README.md#triggers) what it decided. It writes nothing to a
repository host.

Each rule gives one of four results:

- `start`: the issue has its run. Only a rule for issues starts one, with the task and
  the profile that the rule names. The run waits for its human approval.
- `refresh`: the runs that published the change have its present head as evidence. A
  rule for CI adds the runs of its workflow at this head. Rules for changes, pushes and
  CI can only refresh.
- `ignore`: nothing is done, and the inbox entries of the object are settled.
- `defer`: the effect is not confirmed, and the entries stay open.

A rule grants no permission. Reading the inbox and the object needs `repository.read`.
A start passes the same checks as the start of a client. A refresh reaches only runs
that the actor may read.

The open entries of one object are judged together. An event that names no issue or
change, such as a push or a workflow run, reaches up to 20 changes that Tessera
published in the repository. Those that waited longest for a look come first. The rules
are read again for each object, so a rule that is switched off stops even within a
running drain.

The run, execution and request of a start are named `RUN-trigger-`, `EXEC-trigger-` and
`REQUEST-trigger-`, each with the first 40 digits of one SHA-256 digest. The digest
covers the project, the rule ID, the API address, the repository ID and the object, but
nothing of the delivery. A repeated delivery, an edit, a reopened issue and a manual
refresh therefore find the same run. Two rules can each start a run for one issue, and
so can one rule under a new ID. If you want a second run, use the ordinary start with
IDs of your own.

The first failed check names the reason of an `ignore`. The first three need no answer
of the host:

1. `no-rule`: no rule names this repository and event.
2. `disabled`: the rule is switched off.
3. `unproven-reader`: nothing proves that Tessera reads this host correctly.
4. `repository`: the answer is about another repository or another kind of object.
   Normally the read has already refused such an answer as `unreadable`.
5. `own`: the account of the session wrote the issue and Tessera's marker ends its text.
   Only a rule for issues checks this.
6. `actor`: the rule does not list the author, or the host names none. For a push the
   author of the change counts, because the delivery does not prove who pushed.
7. `closed`: the issue or the change is not open.
8. `untrusted-fork`: the commits come from another repository or an unknown one.
9. `workflow`: the workflow of a CI rule has no run at the present head.
10. `unlinked`: no run that the actor may read published the change.

`unlinked` without an object means that an event found no published change in the
repository. `rule-changed` means that a waiting start was ended, because its rule was
switched off or edited. A run that exists by then stays.

A `defer` has one of these reasons:

- `unreadable`: the host gave no usable answer, or nothing confirmed the start. An
  object that the host hides or no longer has also ends here, never as `closed`.
- `denied`: the present permissions do not allow the read or the start.
- `limit`: the rule has too many unfinished runs, or too many starts in its window.
- `claimed`: another actor holds the waiting start.
- `attempts`: the start was submitted as often as the rule permits.

One `defer` keeps every entry of its object open. The next drain judges the object again
with the rules and facts of that time. The command of a start is saved before it is
submitted. After a crash the same actor submits the saved command again, which returns
the first receipt instead of a second run.

Known limits:

- Tessera has no scheduler. Open entries wait for the next
  [drain](../api/README.md#empty-the-inbox), which needs another delivery, a repeat of
  an earlier one or a new start of the worker. Until then they count toward the
  [backlog](../state/README.md#backlog-and-retention) and can expire.
- If more than 20 published changes exist, the others wait for the next event or a
  manual refresh.
- Without `repository.read` the inbox is not read. The entries then stay open without a
  recorded decision.
- A start that used up its `attempts` keeps one place of the rule until the owner edits
  the rule. The next look at the issue then ends the old start as `rule-changed`, and a
  later one can start the run.
- A removed rule leaves its waiting start behind. The start goes on only if the same
  rule returns unchanged.
- A crash can leave a run or evidence without its recorded decision. The saved start
  still names the run.
- An issue can change between this read and its
  [capture](../api/README.md#runs-from-an-issue). The run uses the capture.
- The limits of a rule bound the number of runs, not their cost.
- Only GitHub's own service at an API version that Tessera observed live counts as
  proven. GitLab was checked only against controlled answers, so its rules end as
  `unproven-reader` until [G-20](https://github.com/oberemokis/tessera/issues/95).
  `controlled` on a repository of the session lifts this for tests alone.

See the [flow tests](trigger.test.ts) and the [local tests](../local-triggers.test.ts).
