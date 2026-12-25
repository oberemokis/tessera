# Policies

## Scoped access

Run [authorize](access.ts) before lookup, dispatch and every retry. Supply
the requested actor, project, action and opaque target ID separately from a
trusted Effect that resolves current facts. Bind the operation to the returned
scope. A failure blocks the operation; an earlier success is not a token.

The resolver owns authentication, project selection, resource ownership,
the actual operation, stage and environment. Supply the complete grant
lineage from root to child for the authenticated actor. Each grant must
match the exact context. Reviewers can read a repository; implementers
can also write and start executions. Every ancestor must allow the action.

Report every reachable tool by its effective capability on this same target.
Reject routes with unknown coverage, broader targets or unrestricted tools
such as shells. The adapter must enforce that inventory; policy evaluation
does not sandbox processes or discover hidden tools.

## Durable approval decisions

[Approval rules](approval.ts) govern the [PostgreSQL ledger](../state/postgres-approvals.ts).
Supply a trusted, repeatable resolver for the authenticated project role,
the authoritative plan (including assignee and expiry) and the original
operator's current access facts. Use opaque IDs and immutable plan revisions.
Never accept identity, grants or plan facts from a client.

Only the assigned approver can approve or reject. The operator can cancel
a pending request. Override attempts fail. A successful answer consumes
the request and records one intent. Revalidate with `retry` before dispatch.
`valid` identifies the same operation; it does not authorize redispatch
after an uncertain outcome. Reconcile that outcome first.

The audit trail keeps scoped IDs and stable reason codes independently of
run events. A project auditor can query by request ID. Keep database access
private to the adapter. No automatic deletion policy is assumed.

## Merge adoption

A [MergeAdoption](change-merge.ts) is the recorded decision of the owner to
permit merges into one branch of one repository by one account. It names the
required checks, the number of approving reviews and whether discussions must
be resolved. The only method that it can name is `merge`. Without a decision
no merge is available. The rules of the host must enforce everything that the
decision requires, except the workflow of a check. A decision replaces no
approval: `change.merge` needs the role `implementer` and an approval of its
own. See [controlled merges](../orchestration/README.md#controlled-merges)
for the refusals and the limits.

## Credential boundaries

Persist only a validated [reference](secrets.ts), for example
`{"owner":"harness","id":"build"}`. Use opaque aliases assigned by trusted
configuration. Never build aliases from credentials or accept storage paths
from a task. A runtime reference stays with its native credential manager.

At composition time bind [localSecrets](local-secrets.ts) to one authenticated
operation, its allowed aliases, an environment record and a trusted consumer.
The authorization callback checks current policy for that actor, operation,
target and alias before lookup and again before use. Bound callbacks must
finish promptly. Use `macKeychain()` for macOS generic passwords. Other
platforms must supply their own reader; there is no fallback to another source.

Read the redacted value only inside the consumer. Honor cancellation, keep
plaintext out of telemetry and return no private result. The handle is revoked
on exit; this cannot erase copies retained by the consumer. A failed operation
may already have taken effect. Reconcile before any retry.

## Webhook subscriptions

A [subscription](subscription.ts) binds the signed deliveries of one repository
at one installation to one project. It names the allowed kinds of events, the
limits and one or two keys. Each key is a harness reference under an alias that
nothing else uses. These rules choose the usable keys, admit or refuse an event
and give each outcome its status. They grant no access and approve no action.
See the [webhook receiver](../api/README.md#webhook-receiver) for its setup and
the [webhook inbox](../state/README.md#webhook-inbox) for what is stored.

## Responsibilities

- Decide whether an action is allowed for a task, agent and workspace.
- Define concurrency, time, retry and usage limits.
- Identify actions that require a human decision.
- Return explicit decisions and reasons that can be recorded and inspected.

## Collaboration

[Orchestration](../orchestration/README.md) checks policy before dispatch;
[runtime](../runtime/README.md) and [workspace](../workspace/README.md)
apply supported controls at their execution boundaries.

Usage estimates and observed spending are distinct from hard limits, which
require enforcement by the execution engine or provider.
