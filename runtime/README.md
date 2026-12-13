# Runtime

Effect contracts for agent execution engines. OpenCode is the first planned adapter.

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
composes multiple layers. Additional engine adapters are a future extension.

## Stage negotiation

Supply [Effect services](runtime.ts) at the composition boundary. Translate
wire values, handles and failures inside the adapter. Never return SDK objects
or provider diagnostics. Bind the same adapter instance and authorized
workspace lease throughout one decision. Deterministic procedures need no
agent services. Session handles are opaque and local to their adapter.

Call [negotiate](negotiation.ts) before dispatch and again on resume. Resolve
the stage requirements, current policy allowlist and remaining budget first.
The probe must measure effective support for that exact operation, workspace
and snapshot without opening a session. Stale identifiers, invalid limits
and probe errors block the route. Required names take precedence over optional
duplicates. Report optional gaps even when a hard requirement blocks entry.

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

## OpenCode service

Run [migrateOperations](operations.ts) after the state migrations. Provide
[openCode](opencode.ts) with the pinned 2.5.1 service origin, credentials
in headers only, canonical directory and model. The trusted `allow` callback
checks the current actor, assigned target, workspace lease and action. Bind a
client per assignment, with exclusive control of its single-prompt session.
Use a non-retrying transport. No tools or model ceilings are enforced here.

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
