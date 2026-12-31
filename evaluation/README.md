# Evaluation

Verify results against stage acceptance criteria.

## Responsibilities

- Run or collect the checks required by a workflow stage.
- Inspect produced artifacts and record supporting evidence.
- Distinguish passing, failing and inconclusive results.
- Return structured outcomes that can guide completion, revision or escalation.

## Collaboration

[Workflows](../workflows/README.md) define acceptance criteria;
[orchestration](../orchestration/README.md) decides the next action from the
evaluation outcome. Agent claims are inputs to verification, not sufficient
evidence that a task succeeded.

## Candidate evidence

[Evaluate](evidence.ts) a trusted harness snapshot. The workflow pins the
project, immutable revision and SHA-256 of all effective inputs (including
the check plan, tool versions, configuration and relevant environment).
Recompute that identity on change. Each criterion names its tool, distinct
planned trial IDs and an optional required metric with units in the name.

Only the harness assigns provenance, trial and observation IDs. Record
sanitized argv, nested error paths, structured check outcomes and report
references from validated adapters. Never accept this envelope from an agent.
Supply `verified` from current authorized, integrity-checked artifact reads
for this project. The evaluator checks owner and digest against those reads;
it performs no storage I/O and cannot authenticate the producer.

Persist the returned `records` as private JSON through the workflow's store.
On recovery replay them with the current plan and fresh artifact checks.
Do not reuse a stored verdict. An exact replay collapses; conflicting
observation IDs or malformed data throw before any verdict is returned.
Retries keep their trial ID and get new observation IDs. Counts use the
first supported pass per planned trial. Sample IDs link back to records.
Keep failed attempts: a verified failed check overrides passing retries.
A skipped check, missing report or failed required read cannot support a
pass. Only a passing verdict for each required criterion permits completion.

## Required pipeline jobs

A policy of the [change gate](change-gate.ts) can require a job of a GitLab
pipeline. The [job rules](pipeline-gate.ts) judge only evidence that was
already read. [GitLab pipeline evidence](../runtime/README.md#gitlab-pipeline-evidence)
describes how it is collected, its limits and why a part can be incomplete.
No route with GitLab is enabled yet.

This requirement accepts the job `test` in the pipeline that the trigger job
`backend` started:

```json
{
  "kind": "job",
  "name": "test",
  "source": "merge_request_event",
  "through": [{ "job": "backend" }]
}
```

- `source` names what must have started the first pipeline. `projectId`
  names its project, which is the target repository by default. Name the
  fork there if its pipelines count. The owner of the fork controls its
  variables, its runners and the path of its CI file, so this evidence is
  only as trustworthy as that owner. A pipeline that a trigger job started
  is never the first one, so a job in it needs its trigger jobs in `through`.
- `through` lists one or two trigger jobs. Each started pipeline must run in
  the project of the one before unless the step names another `projectId`.
  In a project that the way visited before, beginning with that of the first
  pipeline, it must also run for the same commit as there. Without `through`
  the first pipeline must contain the job itself.
- Every `projectId` must be the target, the source of the merge request or one
  of the `projects` of the collection. No job of a project outside this set was
  read. If a requirement names such a project, the result is
  `incompleteCoverage` when a trigger job leads there, or when the merge
  request lists a first pipeline of it that fits. Without such a first pipeline
  the reasons for a miss below apply.
- `configPath` names the file that defines the first pipeline, `.gitlab-ci.yml`
  by default. A change that touches this file is reported even beside a green
  job, because the job then judges its own definition. A change of the file
  that defines a started pipeline is not reported.

Only the newest pipeline of the judged commit, the project and the source
counts, and in it only the newest attempt of the job. A green pipeline does
not replace a missing job, and an older success does not hide a later
failure. A required job must succeed even if it sets `allow_failure`.

A pipeline for a merged result or a merge train counts only if it ran for the
judged commit itself. It usually runs for another commit. It then neither
satisfies nor blocks the requirement, even if it is newer and failed. If no
first pipeline fits, it can only explain the miss as `wrongRevision`.

A job that does not exist is reported as `missing`, or as `pending` while its
pipeline still runs. Evidence that was not read completely, or whose newest
item is unclear, is reported as `incompleteCoverage`. A record without
`pipelines`, such as one from `inspectChange`, always gives
`incompleteCoverage` for this requirement.

The state of a trigger job counts only if it started no pipeline. It is then
reported as `failed`, `pending` or `notSucceeded`, and as `missing` if it
succeeded. Once a pipeline was started, the required job alone is judged.

If no first pipeline fits, the first of these reasons that applies is reported:

1. `wrongWorkflow`: a pipeline differs only in its source.
2. `wrongProducer`: another project ran a pipeline for the judged commit. Its
   source can differ too.
3. `wrongRevision`: a pipeline differs only in its commit.

Any other pipeline explains nothing, so the result is `missing`. A pipeline
that a trigger job started explains no miss either. None of these results
passes.

Two caveats can accompany a pass:

- `workflowUnverified` accompanies every judged job. A variable, an included
  file or a project setting can change what the job does without a finding.
  So can an older copy of the pipeline file. GitLab runs the file as the
  branch has it, but the changed files are compared with the common ancestor.
  If the branch began before the target changed the file, the older copy runs
  and nothing reports it.
- `testedCommitUnknown` is added when a trigger job led to another project.
  The commit of that project does not show which change was tested.

## Merge decisions

[decideMerge](merge-decision.ts) decides whether a change may be merged as it
is now. It compares the state of the change, the rules of the host, the
reviews, the discussions and the checks with the recorded decision of the
owner. It returns the exact candidate for an approval, or the first reason
against the merge in a fixed order. It reads nothing, and its result permits
nothing without that approval. See
[controlled merges](../orchestration/README.md#controlled-merges) for the
whole operation.

## Benchmarks and paired statistics

Use [benchmark](benchmark.ts) on a single trusted capture. Before collection,
pin the workload manifest (command, tools and settings), dataset and build
by SHA-256. Record hardware, runtime, concurrency, metric, scale and unit.
List the ordered warm-up and measured trials separately, each with a unique
ID and the digest of its exact input. Declare exclusions by ID and reason
up front. Keep every outcome, including failed and excluded trials.

Tools perform the measurements. The harness records actual conditions and
authenticates each run. Store the returned `result.artifact` as compact UTF-8
JSON in schema field order under its owner and SHA-256. A complete capture
can finish a measurement task on its own.

For [statistics](statistics.ts), supply a trusted `StatisticsProfile`, both
stored results and `verified` from fresh authorized reads. Replay checks
owner and content before returning either capture. Missing access or altered
bytes block analysis. Malformed envelopes throw. Valid but incomparable runs
return `inconclusive` with issues and both originals. Each side must match
the frozen plan, including order, exclusions and every input digest. Never
pair just the intersection. Warm-up must succeed and every non-excluded
repetition must supply a finite measurement.

`paired-median` requires at least three eligible pairs on an interval or
ratio scale. Gain is baseline minus candidate when lower is better, reversed
otherwise. The estimate includes the range and median of paired gains.
Omit one pair at a time: if all resulting medians reach the declared minimum
gain the target is `met`; if none do it is `missed`; otherwise it is `unstable`.
These bounds describe sensitivity within the recorded workload. They do
not estimate population coverage or decide whether to adopt a build.

Run the [search example](benchmark-fixture.ts) from the repository root:

```sh
bun -e '
import { pair, queries, searches } from "./evaluation/benchmark-fixture.ts";
import { statistics } from "./evaluation/statistics.ts";

for (const rows of [queries, ["c", "d", "h", "missing"]]) {
  const snapshot = pair(searches(queries, rows));
  console.log(JSON.stringify(statistics(snapshot)));
}'
```

The sorted eight-key dataset gives linear vs binary probe counts of 1 vs 3,
4 vs 1 and 8 vs 4. The absent-key control stays in the captures. The median
gain is 3 probes, with leave-one-out medians from 0.5 to 3.5. Changing only
the candidate's first query from `a` to `c` preserves its probe count but
makes the comparison inconclusive.

## Reproducible evaluation cases

Before collection, pin a [case profile](rubric.ts): version the question and
fixture, rubric and both variants. Each build digest identifies the effective
model, tools, skill contents, instructions and harness settings. Declare
expected selections, distinct trial IDs, mandatory checks, quality anchors,
suggested remedies and at least two independent reviewers up front.

Keep the snapshot private. The harness authenticates producers, check
records and reviewers. Bind each fresh capture to `caseTarget` and its checks
to `checkTarget`. Preserve the actual selection, cost in millionths of a US
dollar, latency in milliseconds, intervention count and operation outcome.
Use distinct capture and observation IDs. A retry is not a new trial.

1. Call [evaluateCases](cases.ts) with fresh authorized `verified` reads.
   Each row links to the original capture and check records by `observation`.
   A wrong selection or supported failed assertion fails the row. Missing
   evidence, a failed operation or a stale capture cannot earn a pass.
2. Only a passing deterministic gate issues [review requests](judgments.ts).
   Deliver each request separately with blinded fixture and answer content
   as data. Keep owner IDs, variants, costs and other votes private. The
   token binds a reply to this capture, check history and reviewer; it grants
   no access. The host enforces isolation and authenticates each identity.
3. Store the complete reply as compact UTF-8 JSON in schema order under
   `judgmentReference`. Replay with one current reply per reviewer. Replace
   incomplete replies in the snapshot and retain history separately.
   A split or missing vote leaves that criterion inconclusive. Unanimous
   failure on any mandatory axis still fails the row.

Two distinct trials failing the same criterion on one side yield a proposal
linked to both trials. The evaluator writes no rules or profile updates.
Malformed data and duplicate trial slots throw before returning a report.

Run the [Effect skill example](case-fixture.ts) from the repository root.
It uses real skill discovery and selection with scripted answers, costs,
artifact reads and reviewer grades:

```sh
bun -e '
import { evaluateCases } from "./evaluation/cases.ts";
import { judge, sample, snapshot } from "./evaluation/case-fixture.ts";

const good = judge(sample());
const split = judge(sample(), ["passed", "failed"]);
const repeated = [sample("defective"), sample("defective", "second")];

for (const runs of [[good], repeated, [sample("insufficient")], [split]]) {
  const { rows, proposals } = evaluateCases(snapshot(...runs));
  const results = rows.filter(row => row.observation).map(row => row.status);
  console.log(JSON.stringify({ results, proposals }));
}'
```

The correct Effect 4 answer passes. Two citations of the legacy skill fail
and suggest one check. A missing check report and a split explanation vote
both yield `inconclusive`; only the latter records disagreement.

## Specification changes

[Propose](changes.ts) a batch against a complete captured specification
tree. Supply one edit per mapped document ID, with `expected` equal to
the SHA-256 of its original UTF-8 bytes and `patch` a decoded RFC 6902
array. Reject duplicate JSON keys at ingress. Use JSON numbers representable
by the runtime. Each intermediate document must exist and fit 4 MiB of
compact JSON. Successful edits format the affected documents with two spaces
and a final newline. Validate the entire resulting graph before review.

The harness owns the plan. Bind the project, immutable code revision and
effective input hash to one link per accepted criterion. Each link identifies
its requirement, decision, expected export, test, exact command, tool and
trials. Include all relevant documentation in the capture. The candidate
hash covers both trees and the plan, so even a formatting change invalidates
earlier evidence. Keep historical records separately.

`propose` returns a detached preview. To publish, the trusted writer supplies
a separate explicit approval for that candidate, a candidate-bound inventory
of observed exports and tests, and current verified evidence. `publish`
recomputes the batch from current sources and returns drift and a trace to
observation IDs. Invalid edits throw before any replacement is returned.
Only a passing batch returns the complete replacement tree. No observed
fact changes the plan or grants approval.

This is a pure publication gate. Hold the workspace writer lock from fresh
capture through atomic installation of the returned tree, or use one
compare-and-swap against the captured base. Never install individual files
from the preview. The caller owns Git I/O and authenticates all approvals,
inventories and reports.
