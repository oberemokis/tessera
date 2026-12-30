# GitHub and GitLab integration

[Architecture](architecture.md#capability-contracts) · [Specification](specs/git-hosting.json) · [Delivery plan](PLAN.md#git-hosting)

**Status:** proposed product capabilities. The shared adapter rule is accepted.
The [local delivery path](../workspace/delivery.ts) updates a checked local
target. The [OpenCode research path](mcp.md) reads selected evidence.
Remote writes need a separate grant. The GitHub issues in the
[development backlog](tasks/README.md) track Tessera itself.

## One workflow on either host

A developer supplies a configured issue, pull request (PR) or merge request
(MR) link. Tessera resolves the repository and account, checks access and
shows what it could verify. For example:

1. Start a run from issue 42. Save its cited description and comments, the
   selected project, workflow and start request. A retry finds this run.
   The same number on another instance identifies a different resource.
2. Inspect a change from a fork. Keep the source repository and commit,
   destination repository and branch, diff base and tested candidate.
   A failed job with a later retry is useful diagnostic evidence. The
   evaluator still needs all required results for the intended candidate.
3. After verification, request a branch update, then open or update a PR
   or MR. If the second request times out, reconcile it using its own
   operation record. Keep the successful push. A new review comment or
   issue update needs its own permission.
4. An authorized event can refresh the checks or start a configured route.
   A successful check alone cannot request a merge. A merge decision depends
   on current repository rules, approvals and the exact candidate.

Each step can run independently with its required inputs. A developer can
inspect an existing change without creating an issue, publishing a branch
or starting CI.

## Where a platform change belongs

| Owner | Shared responsibility | Provider-specific work |
| --- | --- | --- |
| `core`, `policies` | Typed identities, decisions, grants and approval conditions | Adapters supply verified identities. Shared rules stay independent of host SDKs. |
| `runtime` | Small services for issue, change, check, feedback, CI and merge operations | Account discovery, API versions, pagination, wire formats, enforceable conditions and receipts |
| `workspace` | Verified Git objects and conditional ref updates | Registered Git destination and its permitted transport |
| `orchestration`, `state` | Stage order, intents, fencing, correlation and recovery | Adapter-owned evidence returned through a typed contract |
| `memory`, `evaluation` | Cited snapshots, coverage and verdicts | Interpret normalized observations using project requirements |
| `api` | Bounded event intake and authenticated commands | Signature verification and event decoding for each supported subscription |

Register services independently of the executor, client and workspace.
Use a provider-neutral workflow with typed optional extensions. A provider
can support reads while lacking a safe merge or CI launch. A required
capability that cannot be enforced blocks that step. Switching the executor,
changing the default account or editing a Git remote cannot rebind a run.
A third provider implementing an existing contract adds its adapter,
registration and tests. The workflow, policy, evidence and recovery rules
stay the same.

For agent research, OpenCode retains its MCP connections and credentials.
A deterministic host operation needs an explicitly configured adapter and a
separate credential reference. No agent, webhook body or repository script
receives a general-purpose write credential.

## What to verify on each host

| Question | GitHub | GitLab | Shared check |
| --- | --- | --- | --- |
| Which object? | [Issues](https://docs.github.com/en/rest/issues/issues) can also return PRs. | [Issue](https://docs.gitlab.com/api/issues/) and [MR](https://docs.gitlab.com/api/merge_requests/) routes use project-scoped IIDs. | Resolve the configured instance, stable repository ID, resource kind and scoped identity. Preserve both sides of a fork. |
| What changed? | [PR](https://docs.github.com/en/rest/pulls/pulls) files, [reviews](https://docs.github.com/en/rest/pulls/reviews) and [review comments](https://docs.github.com/en/rest/pulls/comments) grouped into threads | MR diff versions and [discussions](https://docs.gitlab.com/api/discussions/) | Record the comparison base and head. Mark outdated threads, missing pages and truncated diffs. |
| What passed? | [Checks](https://docs.github.com/en/rest/checks/runs), [commit statuses](https://docs.github.com/en/rest/commits/statuses), [runs](https://docs.github.com/en/rest/actions/workflow-runs) and [jobs by attempt](https://docs.github.com/en/rest/actions/workflow-jobs) | [Pipelines](https://docs.gitlab.com/api/pipelines/), [retried jobs](https://docs.gitlab.com/api/jobs/), downstream and [merged results](https://docs.gitlab.com/ci/pipelines/merged_results_pipelines/) | Bind producer, candidate and attempt. Cover required children and external checks. An empty list, denied access and a failed check need different reports. |
| What will run? | [Workflow dispatch](https://docs.github.com/en/rest/actions/workflows) accepts a branch or tag. | Pipeline creation takes a ref. | A prior lookup cannot pin a moving ref. Require an enforceable condition for an exact commit. |
| What can merge? | PR merge accepts a head SHA; a [merge queue](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue) tests a merge group. | MR merge can guard the source SHA; [merge trains](https://docs.gitlab.com/ci/pipelines/merge_trains/) build combined results. | An unchanged head cannot prove an unchanged base. Recheck protections and enforce mandatory conditions at the write. Observe final completion separately. |
| What triggered the run? | [Signed payload](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries) and [delivery ID](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks) | [Webhook authentication and redelivery headers](https://docs.gitlab.com/user/project/integrations/webhooks/) vary by version and configuration. | Authenticate before interpreting content. Deduplicate deliveries and logical commands separately. |

Provider documentation reviewed on 2026-12-16. These are design inputs.
Record the actual deployment, API version, account type and observed
capabilities for each test. A cloud API reference cannot certify a
self-managed instance.

## Contract coverage

The [specification](specs/git-hosting.json) records the shared requirements
and failure cases. The [plan](PLAN.md#git-hosting) links each task to its
acceptance criteria. The table maps planned checks to tasks.

| Design pointer | Scenario | Owners |
| --- | --- | --- |
| `/design/binding`, `/design/services` | `/verification/0` | G-05 |
| `/design/change`, `/design/checks` | `/verification/1` | G-03, G-06, G-07 |
| `/design/intake` | `/verification/2` | G-08 |
| `/design/operation`, `/design/publication` | `/verification/3`, `/verification/4` | G-09 through G-12 |
| `/design/control` | `/verification/5` | G-04, G-13 through G-15 |
| `/design/merge` | `/verification/6` | G-16, G-17 |
| `/design/events` | `/verification/7` | G-18, G-19 |

The first provider to implement an operation contributes its shared
contract and tests in the owning module. A second implementation reuses
them. If both adapters are in progress, agree on the same fixtures first.
Provider-specific tasks own the live checks on their installations.

No GitLab installation is available yet. G-05, G-08, G-10 through G-12,
G-18 and G-19 check their GitLab adapters against controlled fixtures and
keep those routes disabled. G-20 owns the live observations and the decision
to enable each route.

## Safety and recovery

- Match links and Git remotes to registered origins and paths. Keep the
  [GitHub Enterprise API root](https://docs.github.com/en/enterprise-server@latest/rest/using-the-rest-api/getting-started-with-the-rest-api)
  and [GitLab API root](https://docs.gitlab.com/api/rest/) explicit.
  Treat redirects and renamed projects as identity changes to verify.
  Reauthorize before lookup, use, replay and release of evidence.
- A [Git push](https://git-scm.com/docs/git-push) has its own destination
  and expected previous ref value. Require absence on create or a checked
  fast-forward from the expected tip. Enforce the condition at the remote.
  Never infer push authority from local integration or review access.
  The [branch publication](../workspace/README.md#publishing-a-branch) does
  this for one accepted commit, which it copies and verifies before the push.
  A recorded decision enables it for one project, one repository, one
  account and one web origin, which receives the token and the commits. Any
  other target answers `disabled`, also after the configuration moves the
  installation to another web origin. The decision states three facts. The
  account cannot bypass branch protections or rulesets. Agents run as another
  user or in a container with its own process namespace, where they can
  neither read the token of a running Git process nor change the settings or
  hooks in the Git directory of the project. The installation serves the
  smart HTTP protocol of Git. Without it Git can fall back to WebDAV, which
  ignores the expected value.
  No product workflow calls it yet, so no route is enabled.
- A [review request](../orchestration/README.md#review-requests) is a write of
  its own with its own approval, never a consequence of a push. A recorded
  decision enables it for one repository and one account, and any other target
  answers `disabled`. The preview shows the approver the exact text of the
  write. A text with a hidden character is refused, because nobody could
  approve what it hides. No product workflow calls it yet. GitLab stays off
  until [G-20](https://github.com/oberemokis/tessera/issues/95).
- One delivery sends its write once. A second use of it sends nothing,
  whatever the first answer was.
- These [conditions](../orchestration/README.md#recorded-decisions) apply before
  a route is enabled. The code does not enforce them:
  - The caller owns the run that a review, a comment or a workflow start names.
  - The source of a push is the repository of the checkout. The code does not
    compare the two.
  - Both sources of read access use one policy.
  - No process below the project can read the environment of Git, which holds
    the token.
  - The owner accepts that the arguments of Git show paths, the address, the
    branch and the commit to other users of the machine.
  - The owner accepts that a review request or a comment can start workflows
    and other automation, which can read its raw text.
  - The owner accepts that a review request and a comment address the repository
    by its path. Another repository that an administrator puts there after the
    identity check would receive the text, and the result would stay
    `uncertain`. The notice `repository-by-name` tells the approver.
  - The owner accepts that the visibility of the target can change between the
    last read and the write.
- Record each remote intent in PostgreSQL before dispatch. Consume a
  required approval once for that action and input. After interruption,
  inspect the original target and receipts. If a matching result cannot be
  attributed to the intent, report uncertainty and stop. A similar comment,
  matching title or latest green run is insufficient.
  An accepted [workflow start](../orchestration/README.md#github-actions) keeps
  the ID of its run before anything else is read, so an interrupted start can
  still show that run. The ID proves no outcome, and a repeat sends nothing.
- Keep webhooks off the local command server. A trusted receiver may deliver
  verified events under a narrow subscription. Reload current state under a
  configured principal before a rule starts work. Retain a manual refresh
  path if event delivery is unavailable. No public receiver is selected.
