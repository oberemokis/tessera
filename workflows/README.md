# Workflows

Defines stage order and validates bindings before execution.

## Responsibilities

- Define stage order, inputs, outputs and acceptance criteria.
- Describe which agent roles and evaluation steps a stage needs.
- Define retry, escalation and human-decision points.
- Start with sequential routes; express dependency graphs when parallel
  scheduling is introduced.

## Ordered harnesses

A [version 1 plan](../core/harness.ts) starts with a single check, agent or
sequence. Children reference a parent sequence by stage ID. Siblings run in
declaration order. `always` runs unconditionally; `selected` requires the
stage ID in the objective. A failed child blocks its parent unless its
failure route is `continue`.

A null input inherits the enclosing binding. A named input consumes the
checked output of an earlier, unconditional, blocking sibling. A sequence
names one such required child as its result. The output preserves the
producer, operation, objective revision and evidence reference.

[Validation](harness.ts) checks even inactive branches. A child can only
narrow its parent's grants. Siblings partition the parent allocation at
launch. A leaf spends one unit per attempt, including the first; unused
units cannot transfer. A `retry` passes the diagnostic to a new attempt.
Correction stops when a diagnostic repeats anywhere in that leaf's history,
the leaf runs out of attempts or units, or the tree runs out of retries.

The tree permits one active leaf, up to 64 descendants, depth 8 (root at
zero), 128 units, eight corrections and a one-day deadline.
These units count work attempts, not provider charges or tokens.

## Engineering stages

[Engineering route](engineering.ts) replays a private, ordered history for
one run. Freeze the [version 1 plan](artifacts.ts) before work starts.
`preparation` lists the selected stages in order. Include `requirements`
once. For example, `["requirements", "architecture", "research"]` asks
for a design before investigating its assumptions. Specification proposals
and planning are optional too. Requirements must preserve the agreed check
IDs and descriptions. Plan tasks can depend only on earlier tasks and must
cover every check.

A `ready` decision names the next stage, producer ID, input receipt and
source revision. The host authorizes the stage, binds that ID and revision
to a [harness](../orchestration/README.md#nested-harnesses) and reconciles
the original execution on recovery. Append its successful `output` and
decoded `artifact` together. Use `artifactReference` for the evaluator's
reference: SHA-256 of compact UTF-8 JSON with recursively sorted object keys.
For testing, producing a checked report can succeed even when a test fails.
The [route checks](engineering-checks.ts) decide what that report permits.

- Development records a complete change inventory with trusted sensitivity
  flags. Bind the project, revision and effective input digest to the actual
  workspace snapshot, including [proposed changes](../evaluation/changes.ts).
  When selected, documentation identifies updates already in that snapshot.
- Testing uses [fresh evidence](../evaluation/README.md#candidate-evidence)
  for each pinned command, tool and trial. Exact observation replays count
  once. A correction needs new observation IDs even for the same trial.
  A failed check sends the failed IDs and report receipt back to development.
  Require a new candidate, repeat selected documentation and retest.
  Stop on a repeated candidate, a repeated set of failed checks or
  `maxRework` (zero to eight corrections).
- Code review is required. Add security review if `securityReview` is set
  or any attempt touched a sensitive item. Verify each review's owner and
  payload digest. A rejection or blocking finding stops the route.
- Acceptance records verdicts, sample IDs and all input receipts for the
  current candidate. It grants no permission to integrate or publish.

Supply only authenticated receipts, role assignments and inventories from
the host. Refresh `current` (null until development) and `verified` from
authorized reads on every replay. Never take that envelope from a model.
A malformed or stale chain throws. Missing evidence returns `blocked`;
replay with restored evidence before requesting more work. See the
[route tests](engineering.test.ts) for the handoffs and correction paths.

## Standalone studies

A [research](research.ts) or [experiment](experiment.ts) result can finish
a task without a changeset. Freeze the versioned [study](study.ts), including
project, run, revision and question, before dispatch. Store the goal separately
so the same measurements can answer different acceptance criteria.

- `researchRoute` starts with `result: null`. Pin each required source by
  owner and digest. Return approaches, findings with passage locators,
  uncertainties and testable hypotheses. The evaluator checks the claims;
  the route requires citations for every finding and every declared source.
- `experimentRoute` starts with empty `history`. Version 1 tests strict
  improvement over the control on **every** planned input. Specify the input
  recipe, variants, metric, unit and direction. The sample plan is one pair
  per seed in order (1–128 distinct unsigned 32-bit seeds). Record either the
  measured pair or a failure reason, plus uncertainty and a report reference.
  `fixed` consumes the plan. `first-counterexample` stops on the first tie
  or regression, or at the end of the plan.

Bind each `ready` request to a checked harness as for engineering stages.
The host authenticates the output and verifies the observation against the
source or report. Use [fingerprint](artifacts.ts) of the decoded findings or
trial as the checked reference. Keep the output and artifact together. Refresh
`verified` from authorized reads on each replay. Missing evidence blocks the
route. Stale bindings, altered artifacts and post-stop trials throw.

A counterexample refutes the claim even if another trial failed. Without a
counterexample, any failed trial makes the result `inconclusive`. Only a
complete set of strict improvements supports the claim. In the
[encoding experiment](study.test.ts), `0000` shrank from four bytes to two,
`0101` grew to eight, and seed 16 exceeded the four-bit width. The refutation
satisfies `investigate` and fails `improve`. Both decisions retain all three
observations. The comparison makes no estimate for unseen rows.

## Collaboration

Definitions follow contracts in [core](../core/README.md).
[Orchestration](../orchestration/README.md) executes them,
[evaluation](../evaluation/README.md) checks their criteria, and
[policies](../policies/README.md) constrains execution.

Workflow definitions describe the route; per-task progress belongs to
[state](../state/README.md).
