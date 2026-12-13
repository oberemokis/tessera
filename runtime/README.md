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
