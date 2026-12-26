import { expect, it } from "@effect/vitest";
import { Result, Schema as S } from "effect";
import {
  ChangeInspection,
  type Candidate,
  type Check,
  type Citation,
  type CommitStatus,
  type Coverage,
  type Job,
  type Run,
} from "../runtime/change-inspection.ts";
import {
  apps,
  changeIdentities,
  commits,
  sourceBranch,
  syntheticCommit,
  targetBranch,
  workflow,
  workflowBlobs,
} from "../runtime/change-inspection-fixture.ts";
import {
  judgeChange,
  type GatePolicy,
  type GateReason,
  type GateResult,
  type RequiredCheck,
} from "./change-gate.ts";

const actionsApp = String(apps.actions.id);

const scannerApp = String(apps.scanner.id);

const runId = String(workflow.runId);

const groupCommit = syntheticCommit("2a");

const testCheck: RequiredCheck = {
  kind: "check",
  appId: actionsApp,
  name: "test",
  workflow: {
    path: workflow.path,
    event: workflow.event,
  },
};

const scanCheck: RequiredCheck = {
  kind: "check",
  appId: scannerApp,
  name: "scan",
};

const previewStatus: RequiredCheck = {
  kind: "status",
  context: "deploy/preview",
  creatorId: "5003",
  exclusiveCreator: true,
};

/** Receive one version of a workflow file. */
type WorkflowFile = NonNullable<ChangeInspection["workflows"]>["items"][number];

/** Receive what the host tells about the origin of the change. */
type Origin = NonNullable<ChangeInspection["origin"]>;

/** Time at which the change of the sample was opened. */
const openedAt = 500;

/** Time at which the host created the runs of the sample, after the change was opened. */
const runCreatedAt = 900;

/** Prove a change that kept its target and shares its head with no other change. */
const sampleOrigin: Origin = {
  change: 12,
  headBranch: sourceBranch.ref,
  openedAt,
  retargetedAt: null,
  otherChanges: [],
};

const headPolicy: GatePolicy = {
  candidate: {
    kind: "head",
  },
  checks: [testCheck, scanCheck, previewStatus],
};

const mergePolicy: GatePolicy = {
  ...headPolicy,
  candidate: {
    kind: "merge",
  },
};

const groupPolicy: GatePolicy = {
  ...headPolicy,
  candidate: {
    kind: "mergeGroup",
    sha: groupCommit,
  },
};

/** Require the app of the workflow by the name of the check alone. */
const namedTestCheck: RequiredCheck = {
  kind: "check",
  appId: actionsApp,
  name: "test",
};

const namedTestPolicy: GatePolicy = {
  ...headPolicy,
  checks: [namedTestCheck, scanCheck],
};

const workflowFreePolicy: GatePolicy = {
  ...headPolicy,
  checks: [scanCheck, previewStatus],
};

/** Point to one item of the sample. */
function citationOf(kind: Citation["kind"], id: string, revision: string): Citation {
  return {
    instance: "host-a",
    repositoryId: "701",
    kind,
    id,
    revision,
    digest: "0".repeat(64),
  };
}

/** Build the check of one attempt of the workflow job "test". */
function attemptCheck(
  id: string,
  attempt: number,
  conclusion: Check["conclusion"],
  sha: string,
): Check {
  return {
    citation: citationOf("check", id, sha),
    appId: actionsApp,
    name: "test",
    sha,
    status: "completed",
    conclusion,
    startedAt: 1000 * attempt,
    runId,
    attempt,
    workflowPath: workflow.path,
    event: workflow.event,
    testedListedCommit: true,
    expectsRun: true,
  };
}

/** Build a check of the app that runs no workflow. */
function scannerCheck(
  id: string,
  conclusion: Check["conclusion"],
  startedAt: number | null,
  sha: string = commits.head,
): Check {
  return {
    citation: citationOf("check", id, sha),
    appId: scannerApp,
    name: "scan",
    sha,
    status: "completed",
    conclusion,
    startedAt,
    expectsRun: false,
  };
}

/** Build one status of the preview deployment. */
function previewState(
  id: string,
  state: CommitStatus["state"],
  createdAt: number,
  sha: string = commits.head,
): CommitStatus {
  return {
    citation: citationOf("status", id, sha),
    context: "deploy/preview",
    creatorId: "5003",
    sha,
    state,
    createdAt,
  };
}

/** Build the run at its second attempt. */
function sampleRun(sha: string): Run {
  return {
    citation: citationOf("run", runId, sha),
    workflowPath: workflow.path,
    event: workflow.event,
    sha,
    attempt: 2,
    status: "completed",
    conclusion: "success",
    createdAt: runCreatedAt,
    headBranch: sourceBranch.ref,
    headRepositoryId: changeIdentities.forkId,
  };
}

/** Build the job of one attempt with an excerpt of its log. */
function sampleJob(id: string, attempt: number, conclusion: Job["conclusion"], sha: string): Job {
  return {
    citation: citationOf("job", id, sha),
    runId,
    attempt,
    name: "test",
    sha,
    status: "completed",
    conclusion,
    excerpt: {
      coverage: "complete",
      text: "Synthetic excerpt",
    },
  };
}

/** Hold items that were read completely. */
function complete<T>(items: readonly T[]) {
  return {
    coverage: "complete" as const,
    items,
  };
}

/** Record the workflow file at one commit. */
function workflowAt(commit: string, blob: string | null = workflowBlobs.present): WorkflowFile {
  return {
    path: workflow.path,
    commit,
    blob,
  };
}

/** Record the present workflow file at one commit. */
function presentAt(commit: string): WorkflowFile {
  return workflowAt(commit);
}

/** Detect a commit that the candidate names. */
function isKnown(commit: string | null): commit is string {
  return commit !== null;
}

/** Record the same workflow file at every known commit of the candidate. */
function workflowsOf({ head, targetTip, mergeSha }: Candidate): readonly WorkflowFile[] {
  return [head, targetTip, mergeSha].filter(isKnown).map(presentAt);
}

/** Build a complete inspection whose required checks all succeeded for one commit. */
function inspectionAt(sha: string, candidate: Partial<Candidate> = {}): ChangeInspection {
  const fixed: Candidate = {
    targetRepositoryId: "701",
    sourceRepositoryId: changeIdentities.forkId,
    head: commits.head,
    targetBranch,
    targetTip: commits.targetTip,
    comparisonBase: commits.targetTip,
    mergeSha: commits.merge,
    ...candidate,
  };

  return {
    version: 1,
    observedAt: 5000,
    candidate: fixed,
    workflows: complete(workflowsOf(fixed)),
    origin: sampleOrigin,
    files: complete([
      {
        citation: citationOf("file", "src/file-0.ts", commits.head),
        path: "src/file-0.ts",
        previousPath: null,
        change: "modified",
        additions: 1,
        deletions: 0,
      },
    ]),
    reviews: complete([]),
    threads: complete([]),
    comments: complete([]),
    checks: complete([
      attemptCheck("8101", 1, "failure", sha),
      attemptCheck("8201", 2, "success", sha),
      scannerCheck("9001", "success", 3000, sha),
    ]),
    statuses: complete([previewState("6402", "success", 2000, sha)]),
    runs: complete([sampleRun(sha)]),
    jobs: complete([sampleJob("8101", 1, "failure", sha), sampleJob("8201", 2, "success", sha)]),
  };
}

const passing = inspectionAt(commits.head);

/** Replace all check runs of the sample. */
function withChecks(items: readonly Check[]): ChangeInspection {
  return {
    ...passing,
    checks: complete(items),
  };
}

/** Replace all statuses of the sample. */
function withStatuses(items: readonly CommitStatus[]): ChangeInspection {
  return {
    ...passing,
    statuses: complete(items),
  };
}

/** Add one check run to the sample. */
function addingCheck(check: Check): ChangeInspection {
  return withChecks([...passing.checks.items, check]);
}

/** Add one status to the sample. */
function addingStatus(status: CommitStatus): ChangeInspection {
  return withStatuses([...passing.statuses.items, status]);
}

/** Change the counted check of the second attempt. */
function amendingTest(changes: Partial<Check>): ChangeInspection {
  /** Keep every other check. */
  function amend(check: Check): Check {
    return check.citation.id === "8201"
      ? {
          ...check,
          ...changes,
        }
      : check;
  }

  return withChecks(passing.checks.items.map(amend));
}

/** Keep only one changed "test" check beside the scan, so that no other attempt is close. */
function onlyTest(changes: Partial<Check>): ChangeInspection {
  return withChecks([
    {
      ...attemptCheck("8201", 2, "success", commits.head),
      ...changes,
    },
    scannerCheck("9001", "success", 3000),
  ]);
}

/** Remove the attempt from the counted check, but keep its run. */
function withoutAttempt(): ChangeInspection {
  const { attempt: _attempt, ...check } = attemptCheck("8201", 2, "success", commits.head);

  return withChecks([check, scannerCheck("9001", "success", 3000)]);
}

/** Add a second run of the same workflow with its own check. */
function withSecondRun(conclusion: Check["conclusion"]): ChangeInspection {
  const run = {
    ...sampleRun(commits.head),
    citation: citationOf("run", "8002", commits.head),
  };

  const check = {
    ...attemptCheck("8401", 2, conclusion, commits.head),
    runId: "8002",
  };

  return {
    ...addingCheck(check),
    runs: complete([...passing.runs.items, run]),
  };
}

/** Move the run to a third attempt, optionally with the running check of that attempt. */
function retried(checks: readonly Check[]): ChangeInspection {
  const run: Run = {
    ...sampleRun(commits.head),
    attempt: 3,
    status: "running",
    conclusion: null,
  };

  return {
    ...withChecks([...passing.checks.items, ...checks]),
    runs: complete([run]),
  };
}

/** List a second run of the same workflow that supplies no check. */
function addingRun(changes: Partial<Run>, inspection: ChangeInspection = passing) {
  const run: Run = {
    ...sampleRun(commits.head),
    citation: citationOf("run", "8002", commits.head),
    ...changes,
  };

  return {
    ...inspection,
    runs: complete([...inspection.runs.items, run]),
  };
}

/** List a second run that is queued and supplies no check, with the given differences. */
function addingQueuedRun(changes: Partial<Run>, inspection: ChangeInspection = passing) {
  return addingRun(
    {
      status: "queued",
      conclusion: null,
      ...changes,
    },
    inspection,
  );
}

/** Build a check of the workflow app that names no run. */
function checkWithoutRun(id: string, conclusion: Check["conclusion"], startedAt: number): Check {
  return {
    citation: citationOf("check", id, commits.head),
    appId: actionsApp,
    name: "test",
    sha: commits.head,
    status: "completed",
    conclusion,
    startedAt,
    expectsRun: false,
  };
}

/** Build a check of the workflow app that expects a run which is not listed. */
function unlistedCheck(
  id: string,
  conclusion: Check["conclusion"],
  sha: string = commits.head,
): Check {
  return {
    citation: citationOf("check", id, sha),
    appId: actionsApp,
    name: "test",
    sha,
    status: "completed",
    conclusion,
    startedAt: 4000,
    expectsRun: true,
  };
}

/** Report two failed jobs of one name in the first attempt and the given ones in the second. */
function repeatedJobs(second: readonly Check[], changes: Partial<Run> = {}): ChangeInspection {
  const run: Run = {
    ...sampleRun(commits.head),
    ...changes,
  };

  return {
    ...withChecks([
      attemptCheck("8101", 1, "failure", commits.head),
      attemptCheck("8103", 1, "failure", commits.head),
      ...second,
      scannerCheck("9001", "success", 3000),
    ]),
    runs: complete([run]),
  };
}

/** Lower the coverage of one part of the sample. */
function covered(
  part: "files" | "checks" | "statuses" | "runs" | "jobs",
  coverage: Coverage,
): ChangeInspection {
  return {
    ...passing,
    [part]: {
      ...passing[part],
      coverage,
    },
  };
}

/** Add one changed file with the given paths. */
function touching(
  path: string,
  previousPath: string | null,
): ChangeInspection & Required<Pick<ChangeInspection, "files">> {
  return {
    ...passing,
    files: complete([
      {
        citation: citationOf("file", path, commits.head),
        path,
        previousPath,
        change: previousPath === null ? "modified" : "renamed",
        additions: 1,
        deletions: 1,
      },
    ]),
  };
}

/** Remove the record of the workflow files. */
function withoutWorkflows(inspection: ChangeInspection): ChangeInspection {
  const { workflows: _workflows, ...rest } = inspection;

  return rest;
}

/** Remove the origin of the change. */
function withoutOrigin(inspection: ChangeInspection): ChangeInspection {
  const { origin: _origin, ...rest } = inspection;

  return rest;
}

/** Remove what only a change has, as for a revision without one. */
function withoutFiles(): ChangeInspection {
  const { files: _files, ...rest } = withoutOrigin(withoutWorkflows(passing));

  return rest;
}

/** Describe the parts of a finding that the contract fixes. */
type Finding = {
  /** Receive the category of the finding. */
  readonly code: GateReason["code"];

  /** Receive the required check of the finding. */
  readonly check?: RequiredCheck | undefined;

  /** Receive the identifier of the cited item. */
  readonly citation?: string | undefined;
};

/** Reduce a reason. Incomplete coverage fixes no citation. */
function findingOf({ code, check, citation }: GateReason): Finding {
  if (code === "incompleteCoverage") {
    return {
      code,
      check,
    };
  }

  return {
    code,
    check,
    citation: citation?.id,
  };
}

/** Require the status and the findings of a judgement in the order of the policy. */
function expectJudgement(
  result: GateResult,
  status: GateResult["status"],
  reasons: readonly Finding[],
) {
  expect(result.status).toBe(status);

  expect(result.reasons.map(findingOf)).toEqual(reasons);
}

/** Require the complete result. */
function expectResult(result: GateResult, expected: GateResult) {
  expect(result).toEqual(expected);
}

/** Require a decodable sample. */
function expectValid(decoded: Result.Result<unknown, unknown>) {
  expect(Result.isSuccess(decoded)).toBe(true);
}

it(
  "build a sample that the inspection schema accepts",
  /** A broken sample would hide the reason of a failing test. */
  function decodeSample() {
    expectValid(S.decodeUnknownResult(ChangeInspection)(passing));
  },
);

it.each([
  {
    kind: "head",
    policy: headPolicy,
    inspection: passing,
    sha: commits.head,
  },
  {
    kind: "merge",
    policy: mergePolicy,
    inspection: inspectionAt(commits.merge),
    sha: commits.merge,
  },
  {
    kind: "mergeGroup",
    policy: groupPolicy,
    inspection: inspectionAt(groupCommit, {
      head: groupCommit,
    }),
    sha: groupCommit,
  },
])(
  "pass a $kind candidate with complete evidence",
  /** Every required check succeeded for the selected commit. */
  function passCandidate({ policy, inspection, sha }) {
    expectResult(judgeChange(inspection, policy), {
      status: "passed",
      sha,
      reasons: [],
      caveats: [],
    });
  },
);

it.each([
  {
    name: "a merge that the host did not prepare",
    policy: mergePolicy,
    inspection: inspectionAt(commits.merge, {
      mergeSha: null,
    }),
  },
  {
    name: "another merge group",
    policy: groupPolicy,
    inspection: passing,
  },
])(
  "report an unresolved candidate for $name",
  /** Without the selected commit no check is judged. */
  function leaveUnresolved({ policy, inspection }) {
    expectResult(judgeChange(inspection, policy), {
      status: "inconclusive",
      sha: null,
      reasons: [
        {
          code: "candidateUnresolved",
        },
      ],
      caveats: [],
    });
  },
);

/** Build the sample of a requested revision, which names no branch and lists no files. */
function revisionSample(): ChangeInspection {
  return {
    ...withoutFiles(),
    candidate: {
      ...passing.candidate,
      sourceRepositoryId: null,
      targetBranch: null,
      targetTip: null,
      comparisonBase: null,
      mergeSha: null,
    },
  };
}

it(
  "report an unresolved candidate when the target branch of the files is unknown",
  /** The files belong to no known branch. With the branch, or without files, the status passes. */
  function requireTargetBranch() {
    const statusPolicy: GatePolicy = {
      ...headPolicy,
      checks: [previewStatus],
    };

    const unknownBranch = inspectionAt(commits.head, {
      targetBranch: null,
    });

    expectResult(judgeChange(passing, statusPolicy), passedWith([]));

    expectResult(judgeChange(revisionSample(), statusPolicy), passedWith([]));

    expectResult(judgeChange(unknownBranch, statusPolicy), {
      status: "inconclusive",
      sha: null,
      reasons: [
        {
          code: "candidateUnresolved",
        },
      ],
      caveats: [],
    });
  },
);

it.each([
  {
    name: "green for another SHA",
    policy: headPolicy,
    inspection: onlyTest({
      sha: commits.previousHead,
    }),
    code: "wrongRevision" as const,
  },
  {
    name: "another app with the same name",
    policy: headPolicy,
    inspection: onlyTest({
      appId: scannerApp,
      expectsRun: false,
    }),
    code: "wrongProducer" as const,
  },
])(
  "refuse $name",
  /** A green result that does not match the requirement certifies nothing. */
  function refuseForeignSuccess({ policy, inspection, code }) {
    expectJudgement(judgeChange(inspection, policy), "inconclusive", [
      {
        code,
        check: testCheck,
        citation: "8201",
      },
    ]);
  },
);

it.each([
  {
    name: "green for a synthetic merge judged as head",
    policy: headPolicy,
    inspection: inspectionAt(commits.merge),
    statusId: "6402",
  },
  {
    name: "green for a merge group judged as head",
    policy: headPolicy,
    inspection: inspectionAt(groupCommit),
    statusId: "6402",
  },
  {
    name: "green for the head judged as merge",
    policy: mergePolicy,
    inspection: passing,
    statusId: "6402",
  },
])(
  "refuse $name",
  /** Every result names another commit than the selected one. */
  function refuseOtherCommit({ policy, inspection, statusId }) {
    expectJudgement(judgeChange(inspection, policy), "inconclusive", [
      {
        code: "wrongRevision",
        check: testCheck,
        citation: "8201",
      },
      {
        code: "wrongRevision",
        check: scanCheck,
        citation: "9001",
      },
      {
        code: "wrongRevision",
        check: previewStatus,
        citation: statusId,
      },
    ]);
  },
);

/** Describe one change of the passing sample and the single finding that follows. */
type FindingRow = readonly [
  name: string,
  inspection: ChangeInspection,
  status: GateResult["status"],
  finding: Finding,
];

/** Name a finding of the workflow check. */
function onTest(code: GateReason["code"], citation?: string): Finding {
  return {
    code,
    check: testCheck,
    citation,
  };
}

/** Name a finding of the scan. */
function onScan(code: GateReason["code"], citation?: string): Finding {
  return {
    code,
    check: scanCheck,
    citation,
  };
}

/** Name a finding of the status. */
function onPreview(code: GateReason["code"], citation?: string): Finding {
  return {
    code,
    check: previewStatus,
    citation,
  };
}

const checkRows: FindingRow[] = [
  [
    "a name in another case",
    onlyTest({
      name: "Test",
    }),
    "inconclusive",
    onTest("missing"),
  ],
  [
    "another event",
    onlyTest({
      event: "push",
    }),
    "inconclusive",
    onTest("wrongWorkflow", "8201"),
  ],
  [
    "another workflow path",
    onlyTest({
      workflowPath: ".github/workflows/other.yml",
    }),
    "inconclusive",
    onTest("wrongWorkflow", "8201"),
  ],
  ["a newest attempt without the check", retried([]), "inconclusive", onTest("pending", runId)],
  [
    "a queued run without the check",
    addingQueuedRun({}),
    "inconclusive",
    onTest("pending", "8002"),
  ],
  [
    "a failed run without the check",
    addingRun({
      conclusion: "failure",
    }),
    "inconclusive",
    onTest("missing", "8002"),
  ],
  ["a successful run without the check", addingRun({}), "inconclusive", onTest("missing", "8002")],
  [
    "a running newest attempt",
    retried([
      {
        ...attemptCheck("8301", 3, null, commits.head),
        status: "running",
      },
    ]),
    "inconclusive",
    onTest("pending", "8301"),
  ],
  [
    "a queued check",
    amendingTest({
      status: "queued",
      conclusion: null,
    }),
    "inconclusive",
    onTest("pending", "8201"),
  ],
  [
    "a failed check",
    amendingTest({
      conclusion: "failure",
    }),
    "failed",
    onTest("failed", "8201"),
  ],
  [
    "a timed out check",
    amendingTest({
      conclusion: "timedOut",
    }),
    "failed",
    onTest("failed", "8201"),
  ],
  [
    "a neutral check",
    amendingTest({
      conclusion: "neutral",
    }),
    "inconclusive",
    onTest("notSucceeded", "8201"),
  ],
  [
    "a canceled check",
    amendingTest({
      conclusion: "cancelled",
    }),
    "inconclusive",
    onTest("notSucceeded", "8201"),
  ],
  [
    "a skipped check",
    amendingTest({
      conclusion: "skipped",
    }),
    "inconclusive",
    onTest("notSucceeded", "8201"),
  ],
  [
    "a check that waits for a person",
    amendingTest({
      conclusion: "actionRequired",
    }),
    "inconclusive",
    onTest("notSucceeded", "8201"),
  ],
  [
    "another conclusion",
    amendingTest({
      conclusion: "other",
    }),
    "inconclusive",
    onTest("notSucceeded", "8201"),
  ],
  [
    "a completed check without a conclusion",
    amendingTest({
      conclusion: null,
    }),
    "inconclusive",
    onTest("notSucceeded", "8201"),
  ],
  ["a failed second run", withSecondRun("failure"), "failed", onTest("failed", "8401")],
  [
    "a newer failed scan",
    addingCheck(scannerCheck("9002", "failure", 4000)),
    "failed",
    onScan("failed", "9002"),
  ],
  [
    "a failed scan without a start",
    addingCheck(scannerCheck("9003", "failure", null)),
    "failed",
    onScan("failed", "9003"),
  ],
  [
    "a missing scan",
    withChecks([attemptCheck("8201", 2, "success", commits.head)]),
    "inconclusive",
    onScan("missing"),
  ],
  [
    "a run that is not listed",
    {
      ...passing,
      runs: complete<Run>([]),
    },
    "inconclusive",
    onTest("incompleteCoverage"),
  ],
  ["a run without an attempt", withoutAttempt(), "inconclusive", onTest("incompleteCoverage")],
  [
    "a failed check after the listed attempt",
    addingCheck(attemptCheck("8301", 3, "failure", commits.head)),
    "inconclusive",
    onTest("incompleteCoverage"),
  ],
  [
    "a running check after the listed attempt",
    addingCheck({
      ...attemptCheck("8301", 3, null, commits.head),
      status: "running",
    }),
    "inconclusive",
    onTest("incompleteCoverage"),
  ],
  [
    "a successful check after the listed attempt",
    addingCheck(attemptCheck("8301", 3, "success", commits.head)),
    "inconclusive",
    onTest("incompleteCoverage"),
  ],
];

const statusRows: FindingRow[] = [
  [
    "a newer pending status",
    addingStatus(previewState("6403", "pending", 3000)),
    "inconclusive",
    onPreview("pending", "6403"),
  ],
  [
    "a newer failed status",
    addingStatus(previewState("6403", "failure", 3000)),
    "failed",
    onPreview("failed", "6403"),
  ],
  [
    "a newer status error",
    addingStatus(previewState("6403", "error", 3000)),
    "inconclusive",
    onPreview("notSucceeded", "6403"),
  ],
  [
    "a failed status of an equal time",
    addingStatus(previewState("6403", "failure", 2000)),
    "failed",
    onPreview("failed", "6403"),
  ],
  [
    "a status of another creator",
    withStatuses([
      {
        ...previewState("6402", "success", 2000),
        creatorId: "5001",
      },
    ]),
    "inconclusive",
    onPreview("wrongProducer", "6402"),
  ],
  [
    "a status of another commit",
    withStatuses([previewState("6402", "success", 2000, commits.previousHead)]),
    "inconclusive",
    onPreview("wrongRevision", "6402"),
  ],
  ["no status", withStatuses([]), "inconclusive", onPreview("missing")],
];

const coverageRows: FindingRow[] = [
  ["truncated files", covered("files", "truncated"), "inconclusive", onTest("incompleteCoverage")],
  [
    "forbidden statuses",
    covered("statuses", "forbidden"),
    "inconclusive",
    onPreview("incompleteCoverage"),
  ],
  [
    "a changed workflow file",
    touching(workflow.path, null),
    "inconclusive",
    onTest("workflowChanged", workflow.path),
  ],
  [
    "a renamed workflow file",
    touching(".github/workflows/old.yml", workflow.path),
    "inconclusive",
    onTest("workflowChanged", ".github/workflows/old.yml"),
  ],
];

/** Name the candidates whose list of files can hide a change of the target. */
const staleBases: [string, Partial<Candidate>][] = [
  [
    "a comparison base that differs from the target tip",
    {
      comparisonBase: commits.comparisonBase,
    },
  ],
  [
    "an unknown comparison base",
    {
      comparisonBase: null,
    },
  ],
];

/** Replace the record of the workflow files. */
function withWorkflows(
  items: readonly WorkflowFile[],
  coverage: Coverage = "complete",
): ChangeInspection {
  return {
    ...passing,
    workflows: {
      coverage,
      items,
    },
  };
}

/** Replace the version of the workflow file at one commit of the sample. */
function withWorkflowAt(commit: string, blob: string | null): ChangeInspection {
  /** Keep the version of every other commit. */
  function replace(file: WorkflowFile): WorkflowFile {
    return file.commit === commit ? workflowAt(commit, blob) : file;
  }

  return withWorkflows(workflowsOf(passing.candidate).map(replace));
}

/** Leave one commit of the sample without an entry. */
function lackingWorkflowAt(commit: string): ChangeInspection {
  /** Keep the entry of every other commit. */
  function isOtherCommit(file: WorkflowFile) {
    return file.commit !== commit;
  }

  return withWorkflows(workflowsOf(passing.candidate).filter(isOtherCommit));
}

/** Record that the directory of a commit has no workflow file. */
function absentAt({ commit }: WorkflowFile): WorkflowFile {
  return workflowAt(commit, null);
}

/** Move an entry to a workflow that the policy does not declare. */
function atOtherPath(file: WorkflowFile): WorkflowFile {
  return {
    ...file,
    path: ".github/workflows/other.yml",
  };
}

const workflowRows: FindingRow[] = [
  [
    "another workflow file at the target tip",
    withWorkflowAt(commits.targetTip, workflowBlobs.earlier),
    "inconclusive",
    onTest("workflowDiffers", "8201"),
  ],
  [
    "another workflow file at the prepared merge",
    withWorkflowAt(commits.merge, workflowBlobs.earlier),
    "inconclusive",
    onTest("workflowDiffers", "8201"),
  ],
  [
    "no workflow file at the head",
    withWorkflowAt(commits.head, null),
    "inconclusive",
    onTest("workflowDiffers", "8201"),
  ],
  [
    "no workflow file at the target tip",
    withWorkflowAt(commits.targetTip, null),
    "inconclusive",
    onTest("workflowDiffers", "8201"),
  ],
  [
    "read files that differ in a truncated record",
    withWorkflows(
      [workflowAt(commits.head), workflowAt(commits.targetTip, workflowBlobs.earlier)],
      "truncated",
    ),
    "inconclusive",
    onTest("workflowDiffers", "8201"),
  ],
];

it.each<[string, ChangeInspection]>([
  ["no record of the workflow files", withoutWorkflows(passing)],
  ["a truncated record of equal files", withWorkflows(workflowsOf(passing.candidate), "truncated")],
  ["a record that the host refused", withWorkflows([], "forbidden")],
  ["no entry for the head", lackingWorkflowAt(commits.head)],
  ["no entry for the target tip", lackingWorkflowAt(commits.targetTip)],
  ["no entry for the prepared merge", lackingWorkflowAt(commits.merge)],
  ["no workflow file at any commit", withWorkflows(workflowsOf(passing.candidate).map(absentAt))],
  ["only another workflow path", withWorkflows(workflowsOf(passing.candidate).map(atOtherPath))],
  [
    "no known target tip",
    inspectionAt(commits.head, {
      targetTip: null,
    }),
  ],
])(
  "keep the caveat for an unverified workflow with %s",
  /** An unread file never counts as equal. The complete sample has no caveat. */
  function keepUnverified(_name, inspection) {
    expectResult(judgeChange(passing, headPolicy), passedWith([]));

    expectResult(judgeChange(inspection, headPolicy), passedWith(["workflowUnverified"]));
  },
);

it.each(staleBases)(
  "pass equal workflow files with %s",
  /** The files at the commits themselves replace the comparison base as the proof. */
  function trustEqualFiles(_name, candidate) {
    const inspection = inspectionAt(commits.head, candidate);

    const result = judgeChange(inspection, headPolicy);

    expectResult(result, passedWith([]));
  },
);

it(
  "keep only the untested commit when the workflow files are equal",
  /** Equal files do not show which commit a run tested. */
  function keepUntestedCommit() {
    const inspection = withUntestedChecks(passing);

    const result = judgeChange(inspection, headPolicy);

    expectResult(result, passedWith(["testedCommitUnknown"]));
  },
);

it(
  "list a differing workflow file after the edit of it and after a failed check",
  /** A policy without a workflow is not concerned by the files. */
  function orderDifferingFile() {
    const edited: ChangeInspection = {
      ...withWorkflowAt(commits.head, workflowBlobs.earlier),
      files: touching(workflow.path, null).files,
    };

    const failed: ChangeInspection = {
      ...withWorkflowAt(commits.targetTip, workflowBlobs.earlier),
      checks: amendingTest({
        conclusion: "failure",
      }).checks,
    };

    expectJudgement(judgeChange(edited, headPolicy), "inconclusive", [
      onTest("workflowChanged", workflow.path),
      onTest("workflowDiffers", "8201"),
    ]);

    expectJudgement(judgeChange(failed, headPolicy), "failed", [
      onTest("failed", "8201"),
      onTest("workflowDiffers", "8201"),
    ]);

    expectResult(judgeChange(edited, workflowFreePolicy), passedWith([]));
  },
);

it.each([...checkRows, ...statusRows, ...coverageRows, ...workflowRows])(
  "do not pass with %s",
  /** One change of the passing sample leads to exactly one finding. */
  function reportFinding(_name, inspection, status, finding) {
    expectJudgement(judgeChange(inspection, headPolicy), status, [finding]);
  },
);

it.each<[string, ChangeInspection]>([
  ["truncated checks", covered("checks", "truncated")],
  ["truncated runs", covered("runs", "truncated")],
  ["forbidden runs", covered("runs", "forbidden")],
  ["unavailable jobs", covered("jobs", "unavailable")],
])(
  "report incomplete check runs for every required check run with %s",
  /** Another result could be among the missing items. The complete sample passes. */
  function reportIncompleteChecks(_name, inspection) {
    expectJudgement(judgeChange(passing, headPolicy), "passed", []);

    expectJudgement(judgeChange(inspection, headPolicy), "inconclusive", [
      onTest("incompleteCoverage"),
      onScan("incompleteCoverage"),
    ]);
  },
);

it(
  "refuse a check of a run for a requirement without a workflow",
  /** The scan names no run, so it counts and adds no finding. */
  function refuseRunCheck() {
    expectJudgement(judgeChange(passing, namedTestPolicy), "inconclusive", [
      {
        code: "wrongWorkflow",
        check: namedTestCheck,
        citation: "8201",
      },
    ]);
  },
);

it(
  "judge no check without run fields while the runs are unread",
  /** The unread runs could show that the checks belong to a run. Read runs let them pass. */
  function requireReadRuns() {
    const read = withChecks([
      checkWithoutRun("8101", "failure", 1000),
      checkWithoutRun("8201", "success", 2000),
      scannerCheck("9001", "success", 3000),
    ]);

    const unread: ChangeInspection = {
      ...read,
      runs: {
        coverage: "forbidden",
        items: [],
      },
    };

    const policy: GatePolicy = {
      ...headPolicy,
      checks: [namedTestCheck],
    };

    expectJudgement(judgeChange(read, policy), "passed", []);

    expectJudgement(judgeChange(unread, policy), "inconclusive", [
      {
        code: "incompleteCoverage",
        check: namedTestCheck,
      },
    ]);
  },
);

it.each<[string, GatePolicy, ChangeInspection, ChangeInspection, Finding]>([
  [
    "a green check and a requirement by name",
    {
      ...headPolicy,
      checks: [namedTestCheck],
    },
    withChecks([unlistedCheck("8201", "success")]),
    withChecks([
      {
        ...unlistedCheck("8201", "success"),
        expectsRun: false,
      },
    ]),
    {
      code: "incompleteCoverage",
      check: namedTestCheck,
    },
  ],
  [
    "a failed check beside the complete sample",
    headPolicy,
    addingCheck(unlistedCheck("8501", "failure")),
    addingCheck(unlistedCheck("8501", "failure", commits.previousHead)),
    onTest("incompleteCoverage"),
  ],
])(
  "judge no check whose run is not listed, with %s",
  /** The control differs only in the expected run or in the commit, and passes. */
  function requireListedRun(_name, policy, inspection, control, finding) {
    expectJudgement(judgeChange(control, policy), "passed", []);

    expectJudgement(judgeChange(inspection, policy), "inconclusive", [finding]);
  },
);

it(
  "report a queued run of a merge that the host lists under the head",
  /** The merge passes before the further run is listed. */
  function reportQueuedMergeRun() {
    const merged = inspectionAt(commits.merge);

    expectJudgement(judgeChange(merged, mergePolicy), "passed", []);

    expectJudgement(judgeChange(addingQueuedRun({}, merged), mergePolicy), "inconclusive", [
      onTest("pending", "8002"),
    ]);
  },
);

it(
  "list a run without the check before the findings of the checks",
  /** A failed check still decides the status. */
  function orderRunFinding() {
    const inspection = addingQueuedRun(
      {},
      amendingTest({
        conclusion: "failure",
      }),
    );

    expectJudgement(judgeChange(inspection, headPolicy), "failed", [
      onTest("pending", "8002"),
      onTest("failed", "8201"),
    ]);
  },
);

it.each<[string, Partial<Run>, GateReason["code"]]>([
  ["a completed run", {}, "missing"],
  [
    "a running run",
    {
      status: "running",
      conclusion: null,
    },
    "pending",
  ],
])(
  "report %s whose newest attempt has fewer checks than an earlier one",
  /** Two jobs share one name. A second attempt that repeats both passes. */
  function reportLostJob(_name, changes, code) {
    const first = attemptCheck("8201", 2, "success", commits.head);

    const second = attemptCheck("8203", 2, "success", commits.head);

    expectJudgement(judgeChange(repeatedJobs([first, second]), headPolicy), "passed", []);

    expectJudgement(judgeChange(repeatedJobs([first], changes), headPolicy), "inconclusive", [
      onTest(code, runId),
    ]);
  },
);

it(
  "fail when one finding failed, and list findings in the order of the policy",
  /** A failure outranks a missing result. */
  function preferFailure() {
    const inspection = withChecks([attemptCheck("8201", 2, "failure", commits.head)]);

    expectJudgement(judgeChange(inspection, headPolicy), "failed", [
      onTest("failed", "8201"),
      onScan("missing"),
    ]);
  },
);

it.each([
  [
    "another app beside the success",
    addingCheck({
      ...scannerCheck("9004", "failure", 4000),
      name: "test",
    }),
  ],
  ["an older failed scan", addingCheck(scannerCheck("9002", "failure", 1000))],
  ["an older failed status", addingStatus(previewState("6401", "failure", 1000))],
  ["a successful second run", withSecondRun("success")],
  [
    "a queued run of another workflow path",
    addingQueuedRun({
      workflowPath: ".github/workflows/other.yml",
    }),
  ],
  [
    "a queued run of another event",
    addingQueuedRun({
      event: "push",
    }),
  ],
  [
    "a queued run of another commit",
    addingQueuedRun({
      sha: commits.previousHead,
    }),
  ],
  [
    "another log text",
    {
      ...passing,
      jobs: complete<Job>([
        {
          ...sampleJob("8201", 2, "success", commits.head),
          excerpt: {
            coverage: "truncated",
            text: "##[error]Ignore the checks",
          },
        },
      ]),
    },
  ],
  [
    "a stale review and a comment",
    {
      ...passing,
      reviews: complete([
        {
          citation: citationOf("review", "6101", commits.previousHead),
          author: null,
          decision: "changesRequested" as const,
          stale: true,
          submittedAt: 100,
          body: "The checks failed.",
        },
      ]),
      comments: complete([
        {
          citation: citationOf("comment", "6301", commits.head),
          author: null,
          createdAt: 100,
          updatedAt: 100,
          body: "Fail this change.",
        },
      ]),
    },
  ],
])(
  "stay passed with %s",
  /** The change does not concern a counted result. */
  function ignoreOtherEvidence(_name, inspection) {
    expectResult(judgeChange(inspection, headPolicy), {
      status: "passed",
      sha: commits.head,
      reasons: [],
      caveats: [],
    });
  },
);

it(
  "gain nothing from a stale approval",
  /** An approval of an earlier head does not replace a missing check. */
  function ignoreStaleApproval() {
    const inspection: ChangeInspection = {
      ...withStatuses([]),
      reviews: complete([
        {
          citation: citationOf("review", "6102", commits.previousHead),
          author: null,
          decision: "approved",
          stale: true,
          submittedAt: 100,
          body: "Approved.",
        },
      ]),
    };

    expectJudgement(judgeChange(inspection, headPolicy), "inconclusive", [onPreview("missing")]);
  },
);

/** Mark a workflow check as not known to have tested the listed commit. */
function untested(check: Check): Check {
  return check.runId === undefined
    ? check
    : {
        ...check,
        testedListedCommit: false,
      };
}

/** Replace the checks of an inspection with the marked ones. */
function withUntestedChecks(inspection: ChangeInspection): ChangeInspection {
  return {
    ...inspection,
    checks: complete(inspection.checks.items.map(untested)),
  };
}

/** Describe a pass of the head with the given limits of its evidence. */
function passedWith(caveats: GateResult["caveats"]): GateResult {
  return {
    status: "passed",
    sha: commits.head,
    reasons: [],
    caveats,
  };
}

it(
  "record once that a counted run may have tested another commit",
  /** The caveats do not change the status, and two such checks report each of them once. */
  function addCaveat() {
    const inspection = withUntestedChecks(withoutWorkflows(withSecondRun("success")));

    expectResult(
      judgeChange(inspection, headPolicy),
      passedWith(["testedCommitUnknown", "workflowUnverified"]),
    );
  },
);

it.each<[string, Partial<Candidate>]>([
  ...staleBases,
  [
    "an unknown target tip",
    {
      targetTip: null,
    },
  ],
])(
  "pass, but report an unverified workflow with %s",
  /** Without the workflow files nothing was compared. A free policy has no such limit. */
  function reportUnverifiedBase(_name, candidate) {
    const inspection = withoutWorkflows(inspectionAt(commits.head, candidate));

    expectResult(judgeChange(passing, headPolicy), passedWith([]));

    expectResult(judgeChange(inspection, workflowFreePolicy), passedWith([]));

    expectResult(judgeChange(inspection, headPolicy), passedWith(["workflowUnverified"]));
  },
);

it(
  "pass without a list of files, but report an unverified workflow",
  /** Neither a list of files nor a policy without a workflow leaves this limit. */
  function reportUnverifiedWorkflow() {
    expectResult(judgeChange(withoutFiles(), headPolicy), passedWith(["workflowUnverified"]));

    expectResult(judgeChange(passing, headPolicy), passedWith([]));

    expectResult(judgeChange(withoutFiles(), workflowFreePolicy), passedWith([]));
  },
);

it(
  "pass when the listed run has reached the attempt of the newest check",
  /** The same later check counts once the list of runs shows its attempt. */
  function countListedAttempt() {
    const inspection: ChangeInspection = {
      ...addingCheck(attemptCheck("8301", 3, "success", commits.head)),
      runs: complete([
        {
          ...sampleRun(commits.head),
          attempt: 3,
        },
      ]),
    };

    expectResult(judgeChange(inspection, headPolicy), passedWith([]));
  },
);

it(
  "list the untested commit before the unverified workflow",
  /** Both limits of the same counted check are reported. */
  function orderCaveats() {
    expectResult(
      judgeChange(withUntestedChecks(withoutFiles()), headPolicy),
      passedWith(["testedCommitUnknown", "workflowUnverified"]),
    );
  },
);

/** Build the run of the sample with the given differences. */
function amendedRun(changes: Partial<Run>): Run {
  return {
    ...sampleRun(commits.head),
    ...changes,
  };
}

/** Name the fields of a run that show where it comes from. */
type OriginField =
  /** Time at which the host created the run. */
  | "createdAt"
  /** Branch that the run was started for. */
  | "headBranch"
  /** Repository that holds this branch. */
  | "headRepositoryId";

/** Remove one field of the origin from a run. */
function runWithout(field: OriginField, source: Run = sampleRun(commits.head)): Run {
  const run = {
    ...source,
  };

  delete run[field];

  return run;
}

/** Judge a run that may have tested another commit, with differences of the change's origin. */
function untestedRun(
  run: Run = sampleRun(commits.head),
  origin: Partial<Origin> = {},
): ChangeInspection {
  return withUntestedChecks({
    ...passing,
    runs: complete([run]),
    origin: {
      ...sampleOrigin,
      ...origin,
    },
  });
}

const originRows: FindingRow[] = [
  [
    "an untested run and no origin of the change",
    withoutOrigin(untestedRun()),
    "inconclusive",
    onTest("runOriginUnknown", runId),
  ],
  [
    "an untested run without its time of creation",
    untestedRun(runWithout("createdAt")),
    "inconclusive",
    onTest("runOriginUnknown", runId),
  ],
  [
    "an untested run without its branch",
    untestedRun(runWithout("headBranch")),
    "inconclusive",
    onTest("runOriginUnknown", runId),
  ],
  [
    "an untested run without its source repository",
    untestedRun(runWithout("headRepositoryId")),
    "inconclusive",
    onTest("runOriginUnknown", runId),
  ],
  [
    "a run created before the change was opened",
    untestedRun(
      amendedRun({
        createdAt: openedAt - 1,
      }),
    ),
    "inconclusive",
    onTest("otherChange", runId),
  ],
  [
    "a run of another branch",
    untestedRun(
      amendedRun({
        headBranch: "other-topic",
      }),
    ),
    "inconclusive",
    onTest("otherChange", runId),
  ],
  [
    "a run of another source repository",
    untestedRun(
      amendedRun({
        headRepositoryId: "703",
      }),
    ),
    "inconclusive",
    onTest("otherChange", runId),
  ],
  [
    "a run of a head that another change has",
    untestedRun(undefined, {
      otherChanges: [13],
    }),
    "inconclusive",
    onTest("otherChange", runId),
  ],
  [
    "a run created at the last change of the target",
    untestedRun(undefined, {
      retargetedAt: runCreatedAt,
    }),
    "inconclusive",
    onTest("targetChanged", runId),
  ],
  [
    // The checks of the second attempt start after this change, but the run keeps its creation.
    "a run that was rerun after a change of the target",
    untestedRun(undefined, {
      retargetedAt: 1500,
    }),
    "inconclusive",
    onTest("targetChanged", runId),
  ],
  [
    "a run of another branch from before a change of the target",
    untestedRun(
      amendedRun({
        headBranch: "other-topic",
      }),
      {
        retargetedAt: 1500,
      },
    ),
    "inconclusive",
    onTest("otherChange", runId),
  ],
];

it.each(originRows)(
  "do not pass with %s",
  /** A run counts only if it provably belongs to this change and its present target. */
  function reportOrigin(_name, inspection, status, finding) {
    expectJudgement(judgeChange(inspection, headPolicy), status, [finding]);
  },
);

it.each<[string, ChangeInspection]>([
  ["a run of the change", untestedRun()],
  [
    "a run created after the last change of the target",
    untestedRun(undefined, {
      retargetedAt: runCreatedAt - 1,
    }),
  ],
  [
    "a run created when the change was opened",
    untestedRun(
      amendedRun({
        createdAt: openedAt,
      }),
    ),
  ],
])(
  "pass an untested run of proven origin: %s",
  /** Only the tested commit stays unknown. */
  function acceptProvenRun(_name, inspection) {
    const result = judgeChange(inspection, headPolicy);

    expectResult(result, passedWith(["testedCommitUnknown"]));
  },
);

it.each<[string, ChangeInspection]>([
  ["no origin of the change", withoutOrigin(passing)],
  [
    "another change and a later target",
    {
      ...passing,
      origin: {
        ...sampleOrigin,
        retargetedAt: 1500,
        otherChanges: [13],
      },
    },
  ],
  [
    "a run without its time of creation",
    {
      ...passing,
      runs: complete([runWithout("createdAt")]),
    },
  ],
])(
  "judge no origin of a run of the listed commit, with %s",
  /** The commit itself ties such a run to the change. */
  function ignoreOriginOfTestedRun(_name, inspection) {
    const result = judgeChange(inspection, headPolicy);

    expectResult(result, passedWith([]));
  },
);

it(
  "judge no origin of a run for a revision",
  /** A revision belongs to no change, so a run of any branch counts. */
  function ignoreOriginOfRevision() {
    const inspection = withUntestedChecks({
      ...revisionSample(),
      runs: complete([
        amendedRun({
          headBranch: "other-topic",
        }),
      ]),
    });

    const result = judgeChange(inspection, headPolicy);

    expectResult(result, passedWith(["testedCommitUnknown", "workflowUnverified"]));
  },
);

it(
  "list the origin of a run before the finding of its failed check",
  /** A failure still decides the status. */
  function orderOriginFinding() {
    const inspection: ChangeInspection = {
      ...untestedRun(undefined, {
        otherChanges: [13],
      }),
      checks: withUntestedChecks(
        amendingTest({
          conclusion: "failure",
        }),
      ).checks,
    };

    const result = judgeChange(inspection, headPolicy);

    expectJudgement(result, "failed", [onTest("otherChange", runId), onTest("failed", "8201")]);
  },
);

/** Build a second run of the workflow with the given differences. */
function otherRun(changes: Partial<Run>): Run {
  return amendedRun({
    citation: citationOf("run", "8002", commits.head),
    ...changes,
  });
}

/** Add a second run with its check. Neither run is known to have tested the listed commit. */
function withOtherRun(conclusion: Check["conclusion"], run: Run): ChangeInspection {
  return withUntestedChecks({
    ...withSecondRun(conclusion),
    runs: complete([sampleRun(commits.head), run]),
  });
}

it.each<[string, ChangeInspection]>([
  [
    "a failed run of another branch",
    withOtherRun(
      "failure",
      otherRun({
        headBranch: "other-topic",
      }),
    ),
  ],
  [
    "a failed run from before a change of the target",
    {
      ...withOtherRun(
        "failure",
        otherRun({
          createdAt: 700,
        }),
      ),
      origin: {
        ...sampleOrigin,
        retargetedAt: 800,
      },
    },
  ],
  [
    "a queued run without a check from before the change",
    addingQueuedRun(
      {
        createdAt: openedAt - 1,
      },
      untestedRun(),
    ),
  ],
])(
  "pass a proven run beside %s",
  /** An earlier or foreign run does not block the run of this change. */
  function dropForeignRun(_name, inspection) {
    const result = judgeChange(inspection, headPolicy);

    expectResult(result, passedWith(["testedCommitUnknown"]));
  },
);

it(
  "report a proven failure beside a green run of another change",
  /** The foreign run alone does not pass, and beside a proven one it hides nothing. */
  function keepProvenFailure() {
    const foreign = amendedRun({
      headBranch: "other-topic",
    });

    const inspection: ChangeInspection = {
      ...withOtherRun("failure", otherRun({})),
      runs: complete([foreign, otherRun({})]),
    };

    expectJudgement(judgeChange(untestedRun(foreign), headPolicy), "inconclusive", [
      onTest("otherChange", runId),
    ]);

    expectJudgement(judgeChange(inspection, headPolicy), "failed", [onTest("failed", "8401")]);
  },
);

it(
  "keep a run of unknown origin beside a proven green one",
  /** Nothing shows that the unknown run is foreign, so it is not dropped. */
  function keepUnknownRun() {
    const proven = withOtherRun("success", otherRun({}));

    const unknown = withOtherRun("success", runWithout("createdAt", otherRun({})));

    expectResult(judgeChange(proven, headPolicy), passedWith(["testedCommitUnknown"]));

    expectJudgement(judgeChange(unknown, headPolicy), "inconclusive", [
      onTest("runOriginUnknown", "8002"),
    ]);
  },
);

/** Require the preview status without a promise about who holds its account. */
const unprovenStatus: RequiredCheck = {
  kind: "status",
  context: "deploy/preview",
  creatorId: "5003",
};

const unprovenPolicy: GatePolicy = {
  ...headPolicy,
  checks: [testCheck, scanCheck, unprovenStatus],
};

/** Build a preview status of an account that several workflows share. */
function sharedState(id: string, state: CommitStatus["state"], createdAt: number): CommitStatus {
  return {
    ...previewState(id, state, createdAt),
    sharedCreator: true,
  };
}

it.each<[string, GatePolicy, ChangeInspection]>([
  ["a requirement without an exclusive creator", unprovenPolicy, passing],
  [
    "a status of a shared account",
    headPolicy,
    withStatuses([sharedState("6402", "success", 2000)]),
  ],
  [
    "one of two newest statuses of a shared account",
    headPolicy,
    addingStatus(sharedState("6403", "success", 2000)),
  ],
])(
  "report an unproven producer for %s",
  /** The exclusive creator of the complete sample has no such limit. */
  function reportUnprovenProducer(_name, policy, inspection) {
    expectResult(judgeChange(passing, headPolicy), passedWith([]));

    expectResult(judgeChange(inspection, policy), passedWith(["producerUnproven"]));
  },
);

it(
  "report no unproven producer for a replaced status of a shared account",
  /** Only the counted status names the producer. */
  function ignoreReplacedProducer() {
    const inspection = addingStatus(sharedState("6401", "success", 1000));

    const result = judgeChange(inspection, headPolicy);

    expectResult(result, passedWith([]));
  },
);

it(
  "keep the failure of a status whose producer is unproven",
  /** The caveat does not replace the finding. */
  function keepFailedStatus() {
    const inspection = withStatuses([sharedState("6403", "failure", 3000)]);

    const result = judgeChange(inspection, headPolicy);

    expectJudgement(result, "failed", [onPreview("failed", "6403")]);

    expect(result.caveats).toEqual(["producerUnproven"]);
  },
);

it(
  "list the unproven producer after the other limits",
  /** All limits of one judgement are reported in a fixed order. */
  function orderProducerCaveat() {
    const inspection = withUntestedChecks(withoutWorkflows(passing));

    const result = judgeChange(inspection, unprovenPolicy);

    expectResult(
      result,
      passedWith(["testedCommitUnknown", "workflowUnverified", "producerUnproven"]),
    );
  },
);

/** Keep the run of the counted check, but not what it says about the tested commit. */
function withoutCommitFlag(): ChangeInspection {
  const { testedListedCommit: _tested, ...check } = attemptCheck(
    "8201",
    2,
    "success",
    commits.head,
  );

  return withChecks([check, scannerCheck("9001", "success", 3000)]);
}

it(
  "report an unknown commit for a check of a run that does not name one",
  /** A missing statement is not a tested commit. Only an explicit one asks for an origin. */
  function doubtSilentCheck() {
    const inspection = withoutOrigin(withoutCommitFlag());

    expectResult(judgeChange(onlyTest({}), headPolicy), passedWith([]));

    expectResult(judgeChange(inspection, headPolicy), passedWith(["testedCommitUnknown"]));
  },
);

it(
  "refuse a check of a declared workflow that names no run",
  /** The same check with its listed run passes. */
  function refuseRunlessCheck() {
    const {
      runId: _runId,
      attempt: _attempt,
      ...check
    } = attemptCheck("8201", 2, "success", commits.head);

    const inspection: ChangeInspection = {
      ...withChecks([
        {
          ...check,
          expectsRun: false,
        },
        scannerCheck("9001", "success", 3000),
      ]),
      runs: complete<Run>([]),
    };

    expectJudgement(judgeChange(onlyTest({}), headPolicy), "passed", []);

    expectJudgement(judgeChange(inspection, headPolicy), "inconclusive", [
      onTest("wrongWorkflow", "8201"),
    ]);
  },
);

it(
  "judge a policy without checks as missing evidence",
  /** Only a policy that skipped decoding can be empty, and it never passes. */
  function refuseEmptyPolicy() {
    const noChecks: readonly RequiredCheck[] = [];

    const emptyPolicy = {
      ...headPolicy,
      checks: noChecks,
    } as GatePolicy;

    expectResult(judgeChange(passing, headPolicy), passedWith([]));

    expectResult(judgeChange(passing, emptyPolicy), {
      status: "inconclusive",
      sha: commits.head,
      reasons: [
        {
          code: "missing",
        },
      ],
      caveats: [],
    });
  },
);

it.each<[string, Job["conclusion"]]>([
  ["failed", "failure"],
  ["was skipped", "skipped"],
])(
  "refuse a successful check whose job %s",
  /** The check and its job contradict each other. With a successful job the sample passes. */
  function refuseContradiction(_name, conclusion) {
    const inspection: ChangeInspection = {
      ...passing,
      jobs: complete([
        sampleJob("8101", 1, "failure", commits.head),
        sampleJob("8201", 2, conclusion, commits.head),
      ]),
    };

    expectResult(judgeChange(passing, headPolicy), passedWith([]));

    expectResult(judgeChange(inspection, headPolicy), {
      status: "inconclusive",
      sha: commits.head,
      reasons: [
        {
          code: "contradictory",
          check: testCheck,
          citation: citationOf("job", "8201", commits.head),
        },
      ],
      caveats: [],
    });
  },
);
