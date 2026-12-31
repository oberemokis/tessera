import { describe, expect, it } from "@effect/vitest";
import { Result, Schema as S } from "effect";
import {
  ChangeInspection,
  type ChangedFile,
  type Citation,
  type Conclusion,
  type Coverage,
  type Pipeline,
  type PipelineJob,
  type PipelineLink,
  type Progress,
  type Section,
  type TriggerJob,
} from "../runtime/change-inspection.ts";
import {
  changeIdentities,
  commits,
  sourceBranch,
  syntheticCommit,
  targetBranch,
} from "../runtime/change-inspection-fixture.ts";
import {
  GatePolicy,
  judgeChange,
  type GateReason,
  type GateResult,
  type RequiredCheck,
} from "./change-gate.ts";
import type { RequiredJob } from "./pipeline-gate.ts";

/** Describe the progress and the end of a job or a pipeline. */
type State = {
  /** Receive the progress. */
  readonly status: Progress;

  /** Receive the conclusion, or null before the end. */
  readonly conclusion: Conclusion | null;
};

/** Name one trigger job on the way to the required job. */
type Step = NonNullable<RequiredJob["through"]>[number];

/** Describe the parts of a finding that the contract fixes. */
type Finding = {
  /** Receive the category of the finding. */
  readonly code: GateReason["code"];

  /** Receive the required check of the finding. */
  readonly check?: RequiredCheck | undefined;

  /** Receive the source of the finding. */
  readonly citation?: Citation | undefined;
};

const targetId = changeIdentities.repositoryId;

const forkId = changeIdentities.forkId;

/** Identify a project that is neither the target nor the fork. */
const toolingId = "703";

/** Name the pipeline source that the requirement accepts. */
const requestSource = "merge_request_event";

const succeeded: State = {
  status: "completed",
  conclusion: "success",
};

const failed: State = {
  status: "completed",
  conclusion: "failure",
};

const running: State = {
  status: "running",
  conclusion: null,
};

const queued: State = {
  status: "queued",
  conclusion: null,
};

const testJob: RequiredCheck = {
  kind: "job",
  name: "test",
  source: requestSource,
};

/** Require the job "test" behind one or two trigger jobs. */
function throughJob(...through: [Step] | [Step, Step]): RequiredCheck {
  return {
    kind: "job",
    name: "test",
    source: requestSource,
    through,
  };
}

/** Require the given checks of the head. */
function policyOf(first: RequiredCheck, ...rest: RequiredCheck[]): GatePolicy {
  return {
    candidate: {
      kind: "head",
    },
    checks: [first, ...rest],
  };
}

const jobPolicy = policyOf(testJob);

const childStep: Step = {
  job: "child",
};

const grandchildStep: Step = {
  job: "grandchild",
};

const childJob = throughJob(childStep);

const childPolicy = policyOf(childJob);

/** Lead to a child pipeline of the other project. */
const toolingStep: Step = {
  job: "child",
  projectId: toolingId,
};

/** Describe a pipeline of the other project, which has commits of its own. */
const elsewhere = {
  projectId: toolingId,
  sha: syntheticCommit("9a"),
};

/** Lead to the other project and from there back to the target. */
const detourJob = throughJob(toolingStep, {
  job: "grandchild",
  projectId: targetId,
});

/** Point to one item of the sample. */
function citationOf(kind: Citation["kind"], id: string, revision: string): Citation {
  return {
    instance: "host-a",
    repositoryId: targetId,
    kind,
    id,
    revision,
    digest: "0".repeat(64),
  };
}

/** Point to the trigger job of the first pipeline that starts the child. */
const childTrigger = citationOf("triggerJob", "7001", commits.head);

/** Point to the trigger job of the child that starts the grandchild. */
const grandchildTrigger = citationOf("triggerJob", "7002", commits.head);

/** Hold items that were read completely. */
function complete<T>(items: readonly T[]): Section<T> {
  return {
    coverage: "complete",
    items,
  };
}

/** Build a successful job "test" with the given differences. */
function jobOf(id: string, changes: Partial<PipelineJob> = {}): PipelineJob {
  return {
    citation: citationOf("job", id, commits.head),
    name: "test",
    stage: "test",
    ...succeeded,
    allowFailure: false,
    superseded: false,
    ...changes,
  };
}

/** Build a successful trigger job "child" that started the given pipeline. */
function triggerOf(
  id: string,
  downstream: PipelineLink | null,
  changes: Partial<TriggerJob> = {},
): TriggerJob {
  return {
    citation: citationOf("triggerJob", id, commits.head),
    name: "child",
    stage: "test",
    ...succeeded,
    allowFailure: false,
    superseded: false,
    downstream,
    ...changes,
  };
}

/** Build a successful pipeline of the head that holds the job "test". */
function pipelineOf(id: string, changes: Partial<Pipeline> = {}): Pipeline {
  return {
    citation: citationOf("pipeline", id, changes.sha ?? commits.head),
    projectId: targetId,
    sha: commits.head,
    ref: sourceBranch.ref,
    source: requestSource,
    kind: "mergeRequest",
    ...succeeded,
    jobs: complete([jobOf("5001")]),
    triggers: complete([]),
    ...changes,
  };
}

/** Build a successful started pipeline that holds the job "test". */
function downstreamOf(id: string, changes: Partial<Pipeline> = {}): Pipeline {
  return pipelineOf(id, {
    source: "parent_pipeline",
    kind: "downstream",
    jobs: complete([jobOf("5002")]),
    ...changes,
  });
}

/** Build a pipeline of the head that holds trigger jobs and no other job. */
function parentOf(triggers: readonly TriggerJob[], changes: Partial<Pipeline> = {}): Pipeline {
  return pipelineOf("901", {
    jobs: complete([]),
    triggers: complete(triggers),
    ...changes,
  });
}

/** Address one pipeline as a trigger job does. */
function linkTo({ projectId, citation, sha }: Pipeline): PipelineLink {
  return {
    projectId,
    pipelineId: citation.id,
    sha,
  };
}

/** Record one edited file, or one renamed from the previous path. */
function changedFile(path: string, previousPath: string | null = null): ChangedFile {
  return {
    citation: citationOf("file", path, commits.head),
    path,
    previousPath,
    change: previousPath === null ? "modified" : "renamed",
  };
}

/** Build a complete inspection of a change with the given pipelines. */
function inspectionOf(
  pipelines: readonly Pipeline[],
  changes: Partial<ChangeInspection> = {},
): ChangeInspection {
  return {
    version: 1,
    observedAt: 5000,
    candidate: {
      targetRepositoryId: targetId,
      sourceRepositoryId: forkId,
      head: commits.head,
      targetBranch,
      targetTip: commits.targetTip,
      comparisonBase: commits.targetTip,
      mergeSha: commits.merge,
    },
    files: complete([changedFile("src/file-0.ts")]),
    checks: complete([]),
    statuses: complete([]),
    runs: complete([]),
    jobs: complete([]),
    pipelines: complete(pipelines),
    ...changes,
  };
}

/** Build an inspection of a parent pipeline and the given one, which its trigger job started. */
function familyOf(child: Pipeline, changes: Partial<TriggerJob> = {}): ChangeInspection {
  return inspectionOf([parentOf([triggerOf("7001", linkTo(child), changes)]), child]);
}

/** Name a finding against the required job "test". */
function onJob(
  code: GateReason["code"],
  citation?: Citation,
  check: RequiredCheck = testJob,
): Finding {
  return {
    code,
    check,
    citation,
  };
}

/** Reduce a reason to all parts of a finding. */
function citedFinding({ code, check, citation }: GateReason): Finding {
  return {
    code,
    check,
    citation,
  };
}

/** Reduce a reason to a finding without its source. */
function uncitedFinding({ code, check }: GateReason): Finding {
  return {
    code,
    check,
  };
}

/** Reduce a reason. Incomplete coverage fixes no citation. */
function findingOf(reason: GateReason): Finding {
  return reason.code === "incompleteCoverage" ? uncitedFinding(reason) : citedFinding(reason);
}

/** Reduce every reason of a judgement in its order. */
function findingsOf(result: GateResult): readonly Finding[] {
  return result.reasons.map(findingOf);
}

/**
 * Require the status and the findings of a judgement in the order of the policy, and its limits if
 * they are given.
 */
function expectJudgement(
  result: GateResult,
  status: GateResult["status"],
  reasons: readonly Finding[],
  caveats?: GateResult["caveats"],
) {
  expect(result.status).toBe(status);

  expect(findingsOf(result)).toEqual(reasons);

  if (caveats) {
    expect(result.caveats).toEqual(caveats);
  }
}

/** Require a pass of the judged commit, by default the head, with the given limits. */
function expectPassed(
  result: GateResult,
  caveats: GateResult["caveats"] = ["workflowUnverified"],
  sha: string = commits.head,
) {
  expect(result).toEqual({
    status: "passed",
    sha,
    reasons: [],
    caveats,
  });
}

/** Require that no commit could be named, so nothing was judged. */
function expectUnresolved(result: GateResult) {
  expect(result).toEqual({
    status: "inconclusive",
    sha: null,
    reasons: [
      {
        code: "candidateUnresolved",
      },
    ],
    caveats: [],
  });
}

/** Require that the decoded record keeps every property of the sample. */
function expectUnchangedSample(decoded: Result.Result<unknown, unknown>, sample: ChangeInspection) {
  expect(Result.getOrThrow(decoded)).toEqual(sample);
}

it(
  "keep every field of a pipeline sample through the inspection schema",
  /** A stripped or refused field would hide the reason of a failing test. */
  function decodeSample() {
    const child = downstreamOf("902", {
      link: "https://gitlab.test/sample/-/pipelines/902",
      jobs: complete([
        jobOf("5002", {
          ...failed,
          superseded: null,
          failureReason: "script_failure",
          excerpt: {
            coverage: "complete",
            text: "Synthetic excerpt",
          },
          link: "https://gitlab.test/sample/-/jobs/5002",
        }),
      ]),
    });

    const triggers = [triggerOf("7001", linkTo(child)), triggerOf("7002", null)];

    const sample = inspectionOf([parentOf(triggers), child]);

    const decoded = S.decodeUnknownResult(ChangeInspection)(sample);

    expectUnchangedSample(decoded, sample);
  },
);

it(
  "pass the job that succeeded in the newest pipeline of the head",
  /**
   * The caveat `workflowUnverified` stays, because included files and project settings can change a
   * job, and nothing compares them.
   */
  function passNewestPipeline() {
    const inspection = inspectionOf([pipelineOf("901")]);

    const result = judgeChange(inspection, jobPolicy);

    expectPassed(result);
  },
);

/** Keep the order in which the items were written. */
function asListed<T>(items: readonly T[]): readonly T[] {
  return items;
}

/** List the items in the opposite order. */
function reversed<T>(items: readonly T[]): readonly T[] {
  return items.toReversed();
}

/** List an older and a newer item of one name in both ways. */
const listOrders = [
  {
    name: "listed oldest first",
    order: asListed,
  },
  {
    name: "listed newest first",
    order: reversed,
  },
];

/** Number an earlier and a later attempt and order the list that holds them. */
const numberings = [
  {
    name: "listed oldest first",
    earlier: "5001",
    later: "5002",
    order: asListed,
  },
  {
    name: "listed newest first",
    earlier: "5001",
    later: "5002",
    order: reversed,
  },
  {
    name: "IDs of different length",
    earlier: "999",
    later: "1000",
    order: asListed,
  },
  {
    name: "different length, newest first",
    earlier: "999",
    later: "1000",
    order: reversed,
  },
];

it.each(numberings)(
  "let no earlier success hide a later failed job: $name",
  /** The reverse order of results passes. */
  function judgeLatestJob({ earlier, later, order }) {
    const failure = jobOf(later, failed);

    const hidden = pipelineOf("901", {
      jobs: complete(order([jobOf(earlier), failure])),
    });

    const recovered = pipelineOf("901", {
      jobs: complete(order([jobOf(earlier, failed), jobOf(later)])),
    });

    const refused = judgeChange(inspectionOf([hidden]), jobPolicy);

    const accepted = judgeChange(inspectionOf([recovered]), jobPolicy);

    expectJudgement(refused, "failed", [onJob("failed", failure.citation)]);

    expectPassed(accepted);
  },
);

it.each(numberings)(
  "let no earlier success hide a later failed pipeline: $name",
  /** The job IDs rise against the pipeline IDs, so only the pipeline ID can decide. */
  function judgeLatestPipeline({ earlier, later, order }) {
    const failure = jobOf("6001", failed);

    const hidden = [
      pipelineOf(earlier, {
        jobs: complete([jobOf("6002")]),
      }),
      pipelineOf(later, {
        ...failed,
        jobs: complete([failure]),
      }),
    ];

    const recovered = [
      pipelineOf(earlier, {
        ...failed,
        jobs: complete([jobOf("6002", failed)]),
      }),
      pipelineOf(later, {
        jobs: complete([jobOf("6001")]),
      }),
    ];

    const refused = judgeChange(inspectionOf(order(hidden)), jobPolicy);

    const accepted = judgeChange(inspectionOf(order(recovered)), jobPolicy);

    expectJudgement(refused, "failed", [onJob("failed", failure.citation)]);

    expectPassed(accepted);
  },
);

it.each<[string, State, GateReason["code"]]>([
  ["succeeded", succeeded, "missing"],
  ["failed", failed, "missing"],
  ["is running", running, "pending"],
  ["is queued", queued, "pending"],
])(
  "take no job from an older pipeline when the newest one %s without it",
  /** The older pipeline alone passes. */
  function requireJobInNewest(_name, state, code) {
    const older = pipelineOf("901");

    const newer = pipelineOf("902", {
      ...state,
      jobs: complete([
        jobOf("5009", {
          name: "lint",
        }),
      ]),
    });

    const alone = judgeChange(inspectionOf([older]), jobPolicy);

    const result = judgeChange(inspectionOf([older, newer]), jobPolicy);

    expectPassed(alone);

    expectJudgement(result, "inconclusive", [onJob(code, newer.citation)], []);
  },
);

/** Describe a pipeline that differs from the required one in one property. */
const foreignPipelines: {
  /** Name the difference. */
  readonly name: string;

  /** Supply the differing property. */
  readonly changes: Partial<Pipeline>;

  /** Receive the category of the finding. */
  readonly code: GateReason["code"];
}[] = [
  {
    name: "another commit",
    changes: {
      sha: commits.previousHead,
    },
    code: "wrongRevision",
  },
  {
    name: "another source",
    changes: {
      source: "push",
    },
    code: "wrongWorkflow",
  },
  {
    name: "the fork",
    changes: {
      projectId: forkId,
    },
    code: "wrongProducer",
  },
];

it.each(foreignPipelines)(
  "refuse a green pipeline of $name",
  /** The pipeline of the required commit, project and source passes. */
  function refuseForeignPipeline({ changes, code }) {
    const foreign = pipelineOf("901", changes);

    const control = judgeChange(inspectionOf([pipelineOf("901")]), jobPolicy);

    const result = judgeChange(inspectionOf([foreign]), jobPolicy);

    expectPassed(control);

    expectJudgement(result, "inconclusive", [onJob(code, foreign.citation)]);
  },
);

it.each(foreignPipelines)(
  "keep the green job beside a newer failed pipeline of $name",
  /** A newer failed pipeline of the required kind does replace the green one. */
  function ignoreForeignPipeline({ changes }) {
    const green = pipelineOf("901");

    const failure = jobOf("5009", failed);

    const broken = {
      ...failed,
      jobs: complete([failure]),
    };

    const foreign = pipelineOf("902", {
      ...broken,
      ...changes,
    });

    const own = pipelineOf("902", broken);

    const kept = judgeChange(inspectionOf([green, foreign]), jobPolicy);

    const replaced = judgeChange(inspectionOf([green, own]), jobPolicy);

    expectPassed(kept);

    expectJudgement(replaced, "failed", [onJob("failed", failure.citation)]);
  },
);

it(
  "explain a miss by the source first, then the project, then the commit",
  /** The required pipeline beside all of them passes. */
  function orderNearMisses() {
    const otherCommit = pipelineOf("901", {
      sha: commits.previousHead,
    });

    const otherProject = pipelineOf("902", {
      projectId: forkId,
    });

    const otherSource = pipelineOf("903", {
      source: "push",
    });

    const misses = [otherCommit, otherProject, otherSource];

    const control = judgeChange(inspectionOf([...misses, pipelineOf("900")]), jobPolicy);

    const bySource = judgeChange(inspectionOf(misses), jobPolicy);

    const byProject = judgeChange(inspectionOf([otherCommit, otherProject]), jobPolicy);

    expectPassed(control);

    expectJudgement(bySource, "inconclusive", [onJob("wrongWorkflow", otherSource.citation)]);

    expectJudgement(byProject, "inconclusive", [onJob("wrongProducer", otherProject.citation)]);
  },
);

it(
  "explain a miss with the newest pipeline of its kind in any order of the list",
  /** The host does not promise an order, and the newest run is the one to look at. */
  function citeNewestNearMiss() {
    const push = {
      source: "push",
    };

    const older = pipelineOf("901", push);

    const newer = pipelineOf("902", push);

    const oldestFirst = judgeChange(inspectionOf([older, newer]), jobPolicy);

    const newestFirst = judgeChange(inspectionOf([newer, older]), jobPolicy);

    const expected = [onJob("wrongWorkflow", newer.citation)];

    expectJudgement(oldestFirst, "inconclusive", expected);

    expectJudgement(newestFirst, "inconclusive", expected);
  },
);

it(
  "name no older commit for a miss when its pipelines differ in more than the commit",
  /** Such a pipeline says nothing about an earlier run of the required one. */
  function ignoreUnrelatedCommit() {
    const otherSource = pipelineOf("901", {
      sha: commits.previousHead,
      source: "push",
    });

    const otherProject = pipelineOf("902", {
      sha: commits.previousHead,
      projectId: forkId,
    });

    const misses = [otherSource, otherProject];

    const control = judgeChange(inspectionOf([...misses, pipelineOf("900")]), jobPolicy);

    const result = judgeChange(inspectionOf(misses), jobPolicy);

    expectPassed(control);

    expectJudgement(result, "inconclusive", [onJob("missing")]);
  },
);

it(
  "pass a pipeline of the fork only when the requirement names the fork",
  /** Without the name the target repository is meant. */
  function acceptNamedFork() {
    const forkJob: RequiredCheck = {
      kind: "job",
      name: "test",
      source: requestSource,
      projectId: forkId,
    };

    const pipeline = pipelineOf("901", {
      projectId: forkId,
    });

    const inspection = inspectionOf([pipeline]);

    const named = judgeChange(inspection, policyOf(forkJob));

    const unnamed = judgeChange(inspection, jobPolicy);

    expectPassed(named);

    expectJudgement(unnamed, "inconclusive", [onJob("wrongProducer", pipeline.citation)]);
  },
);

/** Require the job "test" of a pipeline that only another pipeline can start. */
const startedSourceJob: RequiredCheck = {
  kind: "job",
  name: "test",
  source: "parent_pipeline",
};

/** Hold the parent whose trigger job started the green child. */
const startingParent = parentOf([triggerOf("7001", linkTo(downstreamOf("902")))]);

it.each<[string, RequiredCheck, readonly Pipeline[], Finding]>([
  [
    "its source is required beside its parent",
    startedSourceJob,
    [startingParent, downstreamOf("902")],
    onJob("wrongWorkflow", startingParent.citation, startedSourceJob),
  ],
  [
    "its source is required and it is listed alone",
    startedSourceJob,
    [downstreamOf("902")],
    onJob("missing", undefined, startedSourceJob),
  ],
  [
    "the source of the change is required and it is listed alone",
    testJob,
    [downstreamOf("902")],
    onJob("missing"),
  ],
  [
    "it has the required source and is listed alone",
    testJob,
    [
      downstreamOf("902", {
        source: requestSource,
      }),
    ],
    onJob("missing"),
  ],
])(
  "never take a started pipeline as the first one when %s",
  /** The same child passes behind its trigger job. */
  function refuseStartedFirst(_name, required, pipelines, finding) {
    const control = judgeChange(familyOf(downstreamOf("902")), childPolicy);

    const result = judgeChange(inspectionOf(pipelines), policyOf(required));

    expectPassed(control);

    expectJudgement(result, "inconclusive", [finding]);
  },
);

it(
  "compare the names of jobs and trigger jobs exactly",
  /** A newer green item whose name only begins like the required one does not count. */
  function compareWholeNames() {
    const failure = jobOf("5001", failed);

    const pipeline = pipelineOf("901", {
      jobs: complete([
        failure,
        jobOf("5002", {
          name: "test-lint",
        }),
      ]),
    });

    const childFailure = jobOf("5003", failed);

    const red = downstreamOf("903", {
      jobs: complete([childFailure]),
    });

    const green = downstreamOf("902");

    const parent = parentOf([
      triggerOf("7001", linkTo(red)),
      triggerOf("7002", linkTo(green), {
        name: "child-docs",
      }),
    ]);

    const direct = judgeChange(inspectionOf([pipeline]), jobPolicy);

    const followed = judgeChange(inspectionOf([parent, red, green]), childPolicy);

    expectJudgement(direct, "failed", [onJob("failed", failure.citation)]);

    expectJudgement(followed, "failed", [onJob("failed", childFailure.citation, childJob)]);
  },
);

it.each<[string, State]>([
  ["failed", failed],
  ["is running", running],
])(
  "pass the green job of a pipeline that %s beside a failed job",
  /** The state of the pipeline proves nothing about the required job. */
  function ignorePipelineState(_name, state) {
    const pipeline = pipelineOf("901", {
      ...state,
      jobs: complete([
        jobOf("5001"),
        jobOf("5002", {
          ...failed,
          name: "deploy",
        }),
      ]),
    });

    const result = judgeChange(inspectionOf([pipeline]), jobPolicy);

    expectPassed(result);
  },
);

it(
  "report an empty pipeline list and a failed pipeline differently",
  /** A green pipeline passes the same requirement. */
  function separateEmptyFromFailed() {
    const failure = jobOf("5001", failed);

    const broken = pipelineOf("901", {
      ...failed,
      jobs: complete([failure]),
    });

    const control = judgeChange(inspectionOf([pipelineOf("901")]), jobPolicy);

    const empty = judgeChange(inspectionOf([]), jobPolicy);

    const red = judgeChange(inspectionOf([broken]), jobPolicy);

    expectPassed(control);

    expectJudgement(empty, "inconclusive", [onJob("missing")]);

    expectJudgement(red, "failed", [onJob("failed", failure.citation)], ["workflowUnverified"]);
  },
);

/** List the states of a part that was not read completely. */
const incompleteCoverages: Coverage[] = ["forbidden", "unavailable", "truncated"];

/** Lower the coverage of the list of pipelines around a green job. */
function withPipelines(coverage: Coverage): ChangeInspection {
  return inspectionOf([], {
    pipelines: {
      coverage,
      items: [pipelineOf("901")],
    },
  });
}

/** Lower the coverage of the jobs around a green job. */
function withJobs(coverage: Coverage): ChangeInspection {
  return inspectionOf([
    pipelineOf("901", {
      jobs: {
        coverage,
        items: [jobOf("5001")],
      },
    }),
  ]);
}

/** Lower the coverage of the trigger jobs on the way to a green job. */
function withTriggers(coverage: Coverage): ChangeInspection {
  const child = downstreamOf("902");

  const parent = parentOf([], {
    triggers: {
      coverage,
      items: [triggerOf("7001", linkTo(child))],
    },
  });

  return inspectionOf([parent, child]);
}

/** Lower the coverage of the changed files beside a green job. */
function withFiles(coverage: Coverage): ChangeInspection {
  return inspectionOf([pipelineOf("901")], {
    files: {
      coverage,
      items: [changedFile("src/file-0.ts")],
    },
  });
}

/** Name each part that the gate needs, with a requirement that reads it. */
const neededParts = [
  {
    part: "pipelines",
    build: withPipelines,
    required: testJob,
  },
  {
    part: "jobs",
    build: withJobs,
    required: testJob,
  },
  {
    part: "triggers",
    build: withTriggers,
    required: childJob,
  },
  {
    part: "files",
    build: withFiles,
    required: testJob,
  },
];

/** Mark the parts that a collection from GitLab does not read as unavailable. */
function asFromGitLab(inspection: ChangeInspection): ChangeInspection {
  const unread: Section<never> = {
    coverage: "unavailable",
    items: [],
  };

  return {
    ...inspection,
    checks: unread,
    statuses: unread,
    runs: unread,
    jobs: unread,
  };
}

/** Require a pass of the first inspection and incomplete coverage of the second one. */
function expectIncompleteAfter(control: GateResult, result: GateResult, required: RequiredCheck) {
  expectPassed(control);

  const incomplete = onJob("incompleteCoverage", undefined, required);

  expectJudgement(result, "inconclusive", [incomplete], []);
}

describe.each(incompleteCoverages)(
  "with %s evidence",
  /** Each part is lowered on its own. */
  function judgeLowered(coverage) {
    it.each(neededParts)(
      "report incomplete coverage of $part although a green job is listed",
      /** The same evidence passes when the part is complete. */
      function requireCompletePart({ build, required }) {
        const policy = policyOf(required);

        const control = judgeChange(build("complete"), policy);

        const result = judgeChange(build(coverage), policy);

        expectIncompleteAfter(control, result, required);
      },
    );

    it.each(neededParts)(
      "report incomplete coverage of $part in a collection from GitLab",
      /** The unavailable parts of GitHub alone leave the green job passing. */
      function requirePartFromGitLab({ build, required }) {
        const whole = asFromGitLab(build("complete"));

        const lowered = asFromGitLab(build(coverage));

        const policy = policyOf(required);

        const control = judgeChange(whole, policy);

        const result = judgeChange(lowered, policy);

        expectIncompleteAfter(control, result, required);
      },
    );
  },
);

it(
  "report incomplete coverage for an inspection without pipelines",
  /** The same inspection with its pipelines passes. */
  function requirePipelines() {
    const read = inspectionOf([pipelineOf("901")]);

    const { pipelines: _pipelines, ...unread } = read;

    const control = judgeChange(read, jobPolicy);

    const result = judgeChange(unread, jobPolicy);

    expectPassed(control);

    expectJudgement(result, "inconclusive", [onJob("incompleteCoverage")]);
  },
);

it(
  "pass a green job of an inspection without a list of files",
  /** A revision without a change has no list of files, so none can be missing. */
  function acceptRevision() {
    const { files: _files, ...revision } = inspectionOf([pipelineOf("901")]);

    const result = judgeChange(revision, jobPolicy);

    expectPassed(result);
  },
);

it(
  "need the triggers of followed pipelines and the jobs of the last one only",
  /** A part that no step reads can be incomplete. */
  function ignoreUnreadParts() {
    const unread: Section<never> = {
      coverage: "forbidden",
      items: [],
    };

    const direct = pipelineOf("901", {
      triggers: unread,
    });

    const child = downstreamOf("902", {
      triggers: unread,
    });

    const parent = parentOf([triggerOf("7001", linkTo(child))], {
      jobs: unread,
    });

    const unfollowed = judgeChange(inspectionOf([direct]), jobPolicy);

    const followed = judgeChange(inspectionOf([parent, child]), childPolicy);

    expectPassed(unfollowed);

    expectPassed(followed);
  },
);

/** Describe one state of the counted job and the single finding that follows. */
type JobState = {
  /** Name the state. */
  readonly name: string;

  /** Supply the fields of the job. */
  readonly changes: Partial<PipelineJob>;

  /** Receive the status of the judgement. */
  readonly status: GateResult["status"];

  /** Receive the category of the finding. */
  readonly code: GateReason["code"];
};

/** List the states of a job that has not ended, was skipped or cancelled, or waits for a person. */
const laterStates: readonly JobState[] = [
  {
    name: "skipped",
    changes: {
      conclusion: "skipped",
    },
    status: "inconclusive",
    code: "notSucceeded",
  },
  {
    name: "cancelled",
    changes: {
      conclusion: "cancelled",
    },
    status: "inconclusive",
    code: "notSucceeded",
  },
  {
    name: "waiting for a person",
    changes: {
      conclusion: "actionRequired",
    },
    status: "inconclusive",
    code: "notSucceeded",
  },
  {
    name: "queued",
    changes: queued,
    status: "inconclusive",
    code: "pending",
  },
  {
    name: "running",
    changes: running,
    status: "inconclusive",
    code: "pending",
  },
];

/** List every state of the counted job that does not pass. */
const jobStates: readonly JobState[] = [
  {
    name: "failed",
    changes: failed,
    status: "failed",
    code: "failed",
  },
  {
    name: "failed although it may fail",
    changes: {
      ...failed,
      allowFailure: true,
    },
    status: "failed",
    code: "failed",
  },
  {
    name: "timed out",
    changes: {
      conclusion: "timedOut",
    },
    status: "failed",
    code: "failed",
  },
  {
    name: "neutral",
    changes: {
      conclusion: "neutral",
    },
    status: "inconclusive",
    code: "notSucceeded",
  },
  {
    name: "ended in another way",
    changes: {
      conclusion: "other",
    },
    status: "inconclusive",
    code: "notSucceeded",
  },
  {
    name: "completed without a conclusion",
    changes: {
      conclusion: null,
    },
    status: "inconclusive",
    code: "notSucceeded",
  },
  ...laterStates,
];

it.each(jobStates)(
  "do not pass a job: $name",
  /** A successful job passes, also one that may fail. */
  function judgeJobState({ changes, status, code }) {
    const job = jobOf("5001", changes);

    const success = jobOf("5001", {
      allowFailure: true,
    });

    const judged = pipelineOf("901", {
      jobs: complete([job]),
    });

    const passing = pipelineOf("901", {
      jobs: complete([success]),
    });

    const control = judgeChange(inspectionOf([passing]), jobPolicy);

    const result = judgeChange(inspectionOf([judged]), jobPolicy);

    expectPassed(control);

    expectJudgement(result, status, [onJob(code, job.citation)], ["workflowUnverified"]);
  },
);

describe.each(listOrders)(
  "with a later job, $name",
  /** The order of the list does not say which job is newer. */
  function judgeJobOrder({ order }) {
    it.each(laterStates)(
      "let no earlier success hide a later job: $name",
      /** The older job alone passes. */
      function judgeLaterJob({ changes, status, code }) {
        const later = jobOf("5002", changes);

        const pipeline = pipelineOf("901", {
          jobs: complete(order([jobOf("5001"), later])),
        });

        const control = judgeChange(inspectionOf([pipelineOf("901")]), jobPolicy);

        const result = judgeChange(inspectionOf([pipeline]), jobPolicy);

        expectPassed(control);

        expectJudgement(result, status, [onJob(code, later.citation)], ["workflowUnverified"]);
      },
    );
  },
);

it(
  "pass the job of a child pipeline of the same commit",
  /**
   * The tested commit is known to be the head. The caveat `workflowUnverified` stays, because
   * included files and project settings can change a job, and nothing compares them.
   */
  function passChildJob() {
    const inspection = familyOf(downstreamOf("902"));

    const result = judgeChange(inspection, childPolicy);

    expectPassed(result);
  },
);

it(
  "pass the job of a child although its trigger job failed",
  /** Once a pipeline started, only its required job counts. */
  function ignoreTriggerState() {
    const inspection = familyOf(downstreamOf("902"), failed);

    const result = judgeChange(inspection, childPolicy);

    expectPassed(result);
  },
);

it.each<[string, State, GateReason["code"]]>([
  ["succeeded", succeeded, "missing"],
  ["is running", running, "pending"],
])(
  "refuse a green trigger job whose child pipeline %s without the job",
  /** A job of the same name in the parent does not count. */
  function requireChildJob(_name, state, code) {
    const child = downstreamOf("902", {
      ...state,
      jobs: complete([]),
    });

    const parent = parentOf([triggerOf("7001", linkTo(child))], {
      jobs: complete([jobOf("5001")]),
    });

    const control = judgeChange(familyOf(downstreamOf("902")), childPolicy);

    const result = judgeChange(inspectionOf([parent, child]), childPolicy);

    expectPassed(control);

    expectJudgement(result, "inconclusive", [onJob(code, child.citation, childJob)]);
  },
);

it.each<[string, State, GateReason["code"]]>([
  ["succeeded", succeeded, "missing"],
  ["is running", running, "pending"],
])(
  "refuse a pipeline that %s without the trigger job",
  /** A green job of the same name in this pipeline does not replace the child. */
  function requireTrigger(_name, state, code) {
    const parent = pipelineOf("901", state);

    const control = judgeChange(familyOf(downstreamOf("902")), childPolicy);

    const result = judgeChange(inspectionOf([parent]), childPolicy);

    expectPassed(control);

    expectJudgement(result, "inconclusive", [onJob(code, parent.citation, childJob)]);
  },
);

/** Describe one state of a trigger job that started no pipeline. */
const unstartedTriggers: {
  /** Name the state. */
  readonly name: string;

  /** Supply the fields of the trigger job. */
  readonly changes: Partial<TriggerJob>;

  /** Receive the status of the judgement. */
  readonly status: GateResult["status"];

  /** Receive the category of the finding. */
  readonly code: GateReason["code"];
}[] = [
  {
    name: "succeeded",
    changes: succeeded,
    status: "inconclusive",
    code: "missing",
  },
  {
    name: "failed",
    changes: failed,
    status: "failed",
    code: "failed",
  },
  {
    name: "was skipped",
    changes: {
      conclusion: "skipped",
    },
    status: "inconclusive",
    code: "notSucceeded",
  },
  {
    name: "is running",
    changes: running,
    status: "inconclusive",
    code: "pending",
  },
];

it.each(unstartedTriggers)(
  "judge a trigger job that $name and started no pipeline",
  /** With a child pipeline the job of the child passes. */
  function judgeUnstartedTrigger({ changes, status, code }) {
    const trigger = triggerOf("7001", null, changes);

    const control = judgeChange(familyOf(downstreamOf("902")), childPolicy);

    const result = judgeChange(inspectionOf([parentOf([trigger])]), childPolicy);

    expectPassed(control);

    expectJudgement(result, status, [onJob(code, trigger.citation, childJob)]);
  },
);

describe.each(listOrders)(
  "with a later trigger job, $name",
  /** The order of the list does not say which trigger job is newer. */
  function judgeTriggerOrder({ order }) {
    it.each(unstartedTriggers)(
      "let no earlier child hide a later trigger job that $name and started no pipeline",
      /** The child of the older trigger job alone passes. */
      function judgeLaterTrigger({ changes, status, code }) {
        const green = downstreamOf("902");

        const later = triggerOf("7002", null, changes);

        const parent = parentOf(order([triggerOf("7001", linkTo(green)), later]));

        const control = judgeChange(familyOf(green), childPolicy);

        const result = judgeChange(inspectionOf([parent, green]), childPolicy);

        expectPassed(control);

        expectJudgement(result, status, [onJob(code, later.citation, childJob)]);
      },
    );
  },
);

it(
  "refuse a child pipeline of the same project for another commit",
  /** The child of the same commit passes. */
  function refuseChildCommit() {
    const stale = downstreamOf("902", {
      sha: commits.previousHead,
    });

    const control = judgeChange(familyOf(downstreamOf("902")), childPolicy);

    const result = judgeChange(familyOf(stale), childPolicy);

    expectPassed(control);

    expectJudgement(result, "inconclusive", [onJob("wrongRevision", childTrigger, childJob)]);
  },
);

it(
  "report incomplete coverage for a child pipeline that was not read",
  /** The same link with its pipeline in the list passes. */
  function requireReadChild() {
    const child = downstreamOf("902");

    const unread = inspectionOf([parentOf([triggerOf("7001", linkTo(child))])]);

    const control = judgeChange(familyOf(child), childPolicy);

    const result = judgeChange(unread, childPolicy);

    expectPassed(control);

    expectJudgement(result, "inconclusive", [onJob("incompleteCoverage", undefined, childJob)]);
  },
);

it.each<[string, Partial<Pipeline>]>([
  [
    "another commit",
    {
      sha: commits.previousHead,
    },
  ],
  [
    "another project",
    {
      projectId: toolingId,
    },
  ],
])(
  "take no record of %s under the ID of the started pipeline",
  /** The trigger job is right, so only the record of the pipeline differs from its link. */
  function requireWholeAddress(_name, changes) {
    const child = downstreamOf("902");

    const recorded = downstreamOf("902", changes);

    const parent = parentOf([triggerOf("7001", linkTo(child))]);

    const control = judgeChange(familyOf(child), childPolicy);

    const result = judgeChange(inspectionOf([parent, recorded]), childPolicy);

    expectPassed(control);

    expectJudgement(result, "inconclusive", [onJob("incompleteCoverage", undefined, childJob)]);
  },
);

it.each(numberings)(
  "count only the child of the newest trigger job: $name",
  /** The reverse order of the two children passes. */
  function judgeLatestTrigger({ earlier, later, order }) {
    const failure = jobOf("5003", failed);

    const green = downstreamOf("902");

    const red = downstreamOf("903", {
      ...failed,
      jobs: complete([failure]),
    });

    const hidden = parentOf(
      order([triggerOf(earlier, linkTo(green)), triggerOf(later, linkTo(red))]),
    );

    const recovered = parentOf(
      order([triggerOf(earlier, linkTo(red)), triggerOf(later, linkTo(green))]),
    );

    const refused = judgeChange(inspectionOf([hidden, green, red]), childPolicy);

    const accepted = judgeChange(inspectionOf([recovered, green, red]), childPolicy);

    expectJudgement(refused, "failed", [onJob("failed", failure.citation, childJob)]);

    expectPassed(accepted);
  },
);

it.each<[string, Step, string, string, GateResult["caveats"]]>([
  ["no project", childStep, toolingId, targetId, ["workflowUnverified"]],
  [
    "another project",
    toolingStep,
    targetId,
    toolingId,
    ["testedCommitUnknown", "workflowUnverified"],
  ],
])(
  "refuse a child of the wrong project when the step names %s",
  /** The child of the expected project passes the same step. */
  function refuseChildProject(_name, step, wrongId, expectedId, caveats) {
    const expected = downstreamOf("902", {
      projectId: expectedId,
    });

    const wrong = downstreamOf("902", {
      projectId: wrongId,
    });

    const policy = policyOf(throughJob(step));

    const control = judgeChange(familyOf(expected), policy);

    const result = judgeChange(familyOf(wrong), policy);

    expectPassed(control, caveats);

    expectJudgement(result, "inconclusive", [
      onJob("wrongProducer", childTrigger, throughJob(step)),
    ]);
  },
);

it(
  "pass a child of a named other project with both limits of its evidence",
  /** The commit of another project differs from the head and does not show what was tested. */
  function passNamedProject() {
    const child = downstreamOf("902", elsewhere);

    const result = judgeChange(familyOf(child), policyOf(throughJob(toolingStep)));

    expectPassed(result, ["testedCommitUnknown", "workflowUnverified"]);
  },
);

/**
 * Build an inspection of a pipeline, its child and its grandchild, which holds the given jobs.
 * `childChanges` applies to the child and, without `grandchildChanges`, also to the grandchild.
 */
function threeLevels(
  jobs: readonly PipelineJob[],
  childChanges: Partial<Pipeline> = {},
  grandchildChanges: Partial<Pipeline> = childChanges,
): ChangeInspection {
  const grandchild = downstreamOf("903", {
    ...grandchildChanges,
    jobs: complete(jobs),
  });

  const trigger = triggerOf("7002", linkTo(grandchild), {
    name: "grandchild",
  });

  const child = downstreamOf("902", {
    ...childChanges,
    jobs: complete([]),
    triggers: complete([trigger]),
  });

  const parent = parentOf([triggerOf("7001", linkTo(child))]);

  return inspectionOf([parent, child, grandchild]);
}

it(
  "pass a job behind two trigger jobs and refuse it when the last pipeline lacks it",
  /** Both steps stay in the project of the change. */
  function followTwoSteps() {
    const policy = policyOf(throughJob(childStep, grandchildStep));

    const green = judgeChange(threeLevels([jobOf("5002")]), policy);

    const lacking = judgeChange(threeLevels([]), policy);

    expectPassed(green);

    const grandchildCitation = citationOf("pipeline", "903", commits.head);

    expectJudgement(lacking, "inconclusive", [
      onJob("missing", grandchildCitation, throughJob(childStep, grandchildStep)),
    ]);
  },
);

it(
  "keep the project of the step before for a second step that names none",
  /** The grandchild of the other project stays there, so it passes. */
  function inheritStepProject() {
    const inspection = threeLevels([jobOf("5002")], elsewhere);

    const result = judgeChange(inspection, policyOf(throughJob(toolingStep, grandchildStep)));

    expectPassed(result, ["testedCommitUnknown", "workflowUnverified"]);
  },
);

it(
  "refuse another commit in a later pipeline of the other project",
  /** Within one project a started pipeline must repeat the commit of the one before. */
  function refuseLaterCommit() {
    const required = throughJob(toolingStep, grandchildStep);

    const inspection = threeLevels([jobOf("5002")], elsewhere, {
      projectId: toolingId,
      sha: commits.previousHead,
    });

    const result = judgeChange(inspection, policyOf(required));

    expectJudgement(result, "inconclusive", [onJob("wrongRevision", grandchildTrigger, required)]);
  },
);

it(
  "keep both limits for a way that leaves the project and returns to it",
  /** The job is green in the target, but another project started the pipeline that holds it. */
  function rememberDetour() {
    const inspection = threeLevels([jobOf("5002")], elsewhere, {});

    const result = judgeChange(inspection, policyOf(detourJob));

    expectPassed(result, ["testedCommitUnknown", "workflowUnverified"]);
  },
);

it(
  "refuse another commit of the target behind a way through another project",
  /** The way returns to the project of the change, so its pipeline must run for the head. */
  function refuseStaleReturn() {
    const inspection = threeLevels([jobOf("5002")], elsewhere, {
      sha: commits.previousHead,
    });

    const result = judgeChange(inspection, policyOf(detourJob));

    expectJudgement(result, "inconclusive", [onJob("wrongRevision", grandchildTrigger, detourJob)]);
  },
);

/** Build a green pipeline beside one changed file. */
function greenBeside(file: ChangedFile): ChangeInspection {
  return inspectionOf([pipelineOf("901")], {
    files: complete([file]),
  });
}

it.each<[string, ChangedFile]>([
  ["is edited", changedFile(".gitlab-ci.yml")],
  ["is renamed away", changedFile("ci/old.yml", ".gitlab-ci.yml")],
  ["is the new name of a file", changedFile(".gitlab-ci.yml", "ci/old.yml")],
])(
  "report a changed workflow for a green job when the CI file %s",
  /** Another edited file leaves the green job alone. */
  function reportChangedConfig(_name, file) {
    const control = judgeChange(greenBeside(changedFile("src/file-1.ts")), jobPolicy);

    const result = judgeChange(greenBeside(file), jobPolicy);

    expectPassed(control);

    const changed = onJob("workflowChanged", file.citation);

    expectJudgement(result, "inconclusive", [changed], ["workflowUnverified"]);
  },
);

it(
  "report the edit of the CI file beside a required job that is missing",
  /** The completed pipeline can no longer add the job, and the edit can explain why. */
  function reportEditBesideMiss() {
    const file = changedFile(".gitlab-ci.yml");

    const pipeline = pipelineOf("901", {
      jobs: complete([]),
    });

    const inspection = inspectionOf([pipeline], {
      files: complete([file]),
    });

    const result = judgeChange(inspection, jobPolicy);

    expectJudgement(result, "inconclusive", [
      onJob("missing", pipeline.citation),
      onJob("workflowChanged", file.citation),
    ]);
  },
);

it(
  "report the edit of the CI file beside a required job that failed",
  /** The edit can explain the failure, so both reach the reader. */
  function reportEditBesideFailure() {
    const file = changedFile(".gitlab-ci.yml");

    const failure = jobOf("5001", failed);

    const pipeline = pipelineOf("901", {
      jobs: complete([failure]),
    });

    const inspection = inspectionOf([pipeline], {
      files: complete([file]),
    });

    const result = judgeChange(inspection, jobPolicy);

    expectJudgement(result, "failed", [
      onJob("failed", failure.citation),
      onJob("workflowChanged", file.citation),
    ]);
  },
);

it(
  "report the edit of the CI file beside incomplete coverage of the pipelines",
  /** The list of files shows the edit, whatever is missing from the pipelines. */
  function reportEditBesideGap() {
    const file = changedFile(".gitlab-ci.yml");

    const inspection: ChangeInspection = {
      ...withPipelines("truncated"),
      files: complete([file]),
    };

    const result = judgeChange(inspection, jobPolicy);

    expectJudgement(
      result,
      "inconclusive",
      [onJob("incompleteCoverage"), onJob("workflowChanged", file.citation)],
      [],
    );
  },
);

it(
  "report the edit of the CI file that stands in an incomplete list of files",
  /** A file that was read shows the edit, although other files can be missing. */
  function reportEditInPartialList() {
    const file = changedFile(".gitlab-ci.yml");

    const inspection = inspectionOf([pipelineOf("901")], {
      files: {
        coverage: "truncated",
        items: [file],
      },
    });

    const result = judgeChange(inspection, jobPolicy);

    expectJudgement(
      result,
      "inconclusive",
      [onJob("incompleteCoverage"), onJob("workflowChanged", file.citation)],
      [],
    );
  },
);

it(
  "watch the CI file that the requirement names instead of the default one",
  /** An edit of the default file does not concern this requirement. */
  function watchNamedConfig() {
    const namedJob: RequiredCheck = {
      kind: "job",
      name: "test",
      source: requestSource,
      configPath: "ci/main.yml",
    };

    const file = changedFile("ci/main.yml");

    const other = greenBeside(changedFile(".gitlab-ci.yml"));

    const control = judgeChange(other, policyOf(namedJob));

    const result = judgeChange(greenBeside(file), policyOf(namedJob));

    expectPassed(control);

    expectJudgement(result, "inconclusive", [onJob("workflowChanged", file.citation, namedJob)]);
  },
);

it.each<[string, PipelineJob["superseded"], PipelineJob["superseded"]]>([
  ["swapped", false, true],
  ["unknown", null, null],
  ["set on both", true, true],
  ["set on neither", false, false],
])(
  "judge jobs by their IDs when the superseded flags are %s",
  /** The newest job decides in both directions, whatever the flags say. */
  function ignoreSupersededFlag(_name, olderFlag, newerFlag) {
    const failure = jobOf("5002", {
      ...failed,
      superseded: newerFlag,
    });

    const hidden = pipelineOf("901", {
      jobs: complete([
        jobOf("5001", {
          superseded: olderFlag,
        }),
        failure,
      ]),
    });

    const recovered = pipelineOf("901", {
      jobs: complete([
        jobOf("5001", {
          ...failed,
          superseded: olderFlag,
        }),
        jobOf("5002", {
          superseded: newerFlag,
        }),
      ]),
    });

    const refused = judgeChange(inspectionOf([hidden]), jobPolicy);

    const accepted = judgeChange(inspectionOf([recovered]), jobPolicy);

    expectJudgement(refused, "failed", [onJob("failed", failure.citation)]);

    expectPassed(accepted);
  },
);

it(
  "follow the newest trigger job although it is flagged as superseded",
  /** The older trigger job, which is not flagged, started a failed child. */
  function ignoreSupersededTrigger() {
    const green = downstreamOf("902");

    const red = downstreamOf("903", {
      ...failed,
      jobs: complete([jobOf("5003", failed)]),
    });

    const parent = parentOf([
      triggerOf("7001", linkTo(red)),
      triggerOf("7002", linkTo(green), {
        superseded: true,
      }),
    ]);

    const result = judgeChange(inspectionOf([parent, green, red]), childPolicy);

    expectPassed(result);
  },
);

/** Name an ID that cannot be ordered against another one. */
const unorderedId = "9f";

it.each<[string, readonly Pipeline[], RequiredCheck]>([
  ["pipeline", [pipelineOf("901"), pipelineOf(unorderedId)], testJob],
  [
    "job",
    [
      pipelineOf("901", {
        jobs: complete([jobOf("5001"), jobOf(unorderedId)]),
      }),
    ],
    testJob,
  ],
  [
    "trigger job",
    [
      parentOf([
        triggerOf("7001", linkTo(downstreamOf("902"))),
        triggerOf(unorderedId, linkTo(downstreamOf("902"))),
      ]),
      downstreamOf("902"),
    ],
    childJob,
  ],
])(
  "report incomplete coverage for a matching %s whose ID is no whole number",
  /** Nobody can tell whether such an item is the newest one, although every item is green. */
  function refuseUnorderedId(_name, pipelines, required) {
    const result = judgeChange(inspectionOf(pipelines), policyOf(required));

    expectJudgement(result, "inconclusive", [onJob("incompleteCoverage", undefined, required)]);
  },
);

/** List two states of one pipeline ID in the given order. */
function listRepeatedPipelines(order: typeof asListed): readonly Pipeline[] {
  return order([
    pipelineOf("901"),
    pipelineOf("901", {
      jobs: complete([jobOf("5001", failed)]),
    }),
  ]);
}

/** List one pipeline with two states of one job ID in the given order. */
function listRepeatedJobs(order: typeof asListed): readonly Pipeline[] {
  return [
    pipelineOf("901", {
      jobs: complete(order([jobOf("5001"), jobOf("5001", failed)])),
    }),
  ];
}

/** List a parent and two states of its started pipeline in the given order. */
function listRepeatedStarts(order: typeof asListed): readonly Pipeline[] {
  return order([
    startingParent,
    downstreamOf("902"),
    downstreamOf("902", {
      jobs: complete([jobOf("5002", failed)]),
    }),
  ]);
}

it.each<[string, typeof listRepeatedPipelines, GatePolicy]>([
  ["pipeline", listRepeatedPipelines, jobPolicy],
  ["job", listRepeatedJobs, jobPolicy],
  ["started pipeline", listRepeatedStarts, childPolicy],
])(
  "report incomplete coverage for two states under the same ID of a %s",
  /** Nobody can tell which of both is the later state, whatever their order in the list. */
  function refuseRepeatedId(_name, listPipelines, policy) {
    const listed = judgeChange(inspectionOf(listPipelines(asListed)), policy);

    const turned = judgeChange(inspectionOf(listPipelines(reversed)), policy);

    const incomplete = onJob("incompleteCoverage", undefined, policy.checks[0]);

    expectJudgement(listed, "inconclusive", [incomplete]);

    expectJudgement(turned, "inconclusive", [incomplete]);
  },
);

it(
  "leave a merge candidate unresolved when the host prepared no merge",
  /** With a prepared merge the job of its pipeline passes. */
  function requirePreparedMerge() {
    const policy: GatePolicy = {
      candidate: {
        kind: "merge",
      },
      checks: [testJob],
    };

    const prepared = inspectionOf([
      pipelineOf("901", {
        sha: commits.merge,
        kind: "mergedResult",
      }),
    ]);

    const unprepared: ChangeInspection = {
      ...prepared,
      candidate: {
        ...prepared.candidate,
        mergeSha: null,
      },
    };

    const control = judgeChange(prepared, policy);

    const result = judgeChange(unprepared, policy);

    expectPassed(control, ["workflowUnverified"], commits.merge);

    expectUnresolved(result);
  },
);

/** Decode a policy that differs from the plain job policy in its requirement alone. */
function decodeRequirement(changes: object) {
  const policy = {
    candidate: {
      kind: "head",
    },
    checks: [
      {
        ...testJob,
        ...changes,
      },
    ],
  };

  return {
    policy,
    decoded: S.decodeUnknownResult(GatePolicy)(policy),
  };
}

/** Require that the changed requirement is refused, while the sound control decodes. */
function expectRefusedRequirement(
  control: ReturnType<typeof decodeRequirement>,
  decoded: ReturnType<typeof decodeRequirement>["decoded"],
) {
  expect(Result.isSuccess(control.decoded)).toBe(true);

  expect(Result.isFailure(decoded)).toBe(true);
}

it.each<[string, object]>([
  [
    "an empty way",
    {
      through: [],
    },
  ],
  [
    "three steps",
    {
      through: [childStep, grandchildStep, childStep],
    },
  ],
  [
    "a step with an empty name",
    {
      through: [
        {
          job: "",
        },
      ],
    },
  ],
  [
    "an empty job name",
    {
      name: "",
    },
  ],
  [
    "an empty path of the CI file",
    {
      configPath: "",
    },
  ],
  [
    "an empty source",
    {
      source: "",
    },
  ],
  [
    "an empty project",
    {
      projectId: "",
    },
  ],
])(
  "refuse a job requirement with %s",
  /** The same requirement with one valid step decodes. */
  function refuseRequirement(_name, changes) {
    const control = decodeRequirement({
      through: [childStep],
    });

    const { decoded } = decodeRequirement(changes);

    expectRefusedRequirement(control, decoded);
  },
);

/** Require that the schema keeps every declared property of the requirement. */
function expectKeptRequirement({ policy, decoded }: ReturnType<typeof decodeRequirement>) {
  expect(Result.getOrThrow(decoded)).toEqual(policy);
}

it.each<[string, Step[]]>([
  ["one step", [childStep]],
  [
    "two steps",
    [
      childStep,
      {
        job: "grandchild",
        projectId: toolingId,
      },
    ],
  ],
])(
  "keep a job requirement with %s through the policy schema",
  /** No declared property is stripped. */
  function acceptRequirement(_name, through) {
    const requirement = decodeRequirement({
      projectId: targetId,
      configPath: "ci/main.yml",
      through,
    });

    expectKeptRequirement(requirement);
  },
);

/** Require the preview status without a promise about who holds its account. */
const previewStatus: RequiredCheck = {
  kind: "status",
  context: "deploy/preview",
  creatorId: "5003",
};

/** Build an inspection with the preview status and a successful pipeline that holds the given job. */
function withPreview(job: PipelineJob): ChangeInspection {
  return inspectionOf(
    [
      pipelineOf("901", {
        jobs: complete([job]),
      }),
    ],
    {
      statuses: complete([
        {
          citation: citationOf("status", "6402", commits.head),
          context: "deploy/preview",
          creatorId: "5003",
          sha: commits.head,
          state: "success",
          createdAt: 2000,
        },
      ]),
    },
  );
}

it(
  "join the judgements of a job and of a commit status",
  /** Findings follow the order of the policy, and limits keep their fixed order. */
  function joinJudgements() {
    const failure = jobOf("5001", failed);

    const policy = policyOf(previewStatus, testJob);

    const green = judgeChange(withPreview(jobOf("5001")), policy);

    const red = judgeChange(withPreview(failure), policy);

    const unreported = judgeChange(inspectionOf([pipelineOf("901")]), policy);

    const pipelineWithFailedJob = pipelineOf("901", {
      jobs: complete([failure]),
    });

    const both = judgeChange(inspectionOf([pipelineWithFailedJob]), policy);

    const unreportedStatus: Finding = {
      code: "missing",
      check: previewStatus,
    };

    expectPassed(green, ["workflowUnverified", "producerUnproven"]);

    expectJudgement(red, "failed", [onJob("failed", failure.citation)]);

    expectJudgement(unreported, "inconclusive", [unreportedStatus]);

    expectJudgement(both, "failed", [unreportedStatus, onJob("failed", failure.citation)]);
  },
);
