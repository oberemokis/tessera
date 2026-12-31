import { Result, Schema as S } from "effect";
import type {
  ChangedFile,
  ChangeInspection,
  Citation,
  Pipeline,
  PipelineJob,
  PipelineLink,
  Section,
  TriggerJob,
} from "../runtime/change-inspection.ts";

/** Supply text containing at least one character other than whitespace. */
export const text = S.String.check(S.isPattern(/\S/u));

/** Name one trigger job on the way from the first pipeline to the required job. */
const RequiredStep = S.Struct({
  /** Supply the exact name of the trigger job. */
  job: text,

  /**
   * Optionally identify the project that must run the started pipeline. Without it this is the
   * project of the pipeline that holds the trigger job.
   */
  projectId: S.optionalKey(text),
});

/** Require a job of a pipeline by its name and by the pipeline that must hold it. */
export const RequiredJob = S.Struct({
  /** Select a requirement that a job of a pipeline satisfies. */
  kind: S.Literal("job"),

  /** Supply the exact name of the job. */
  name: text,

  /** Name what must have started the first pipeline, in the words of the host. */
  source: text,

  /**
   * Optionally identify the project that must have run the first pipeline, such as a fork. Without
   * it this is the repository that would receive the change.
   */
  projectId: S.optionalKey(text),

  /**
   * Optionally name the one or two trigger jobs that lead to the pipeline with the job. Without them
   * the first pipeline must hold the job itself.
   */
  through: S.optionalKey(S.NonEmptyArray(RequiredStep).check(S.isMaxLength(2))),

  /**
   * Optionally supply the path of the file that defines the first pipeline. Without it this is
   * `.gitlab-ci.yml`. A change of this file is a finding.
   */
  configPath: S.optionalKey(text),
});

/** Receive a required job. */
export type RequiredJob = typeof RequiredJob.Type;

/** Receive one trigger job on the way to the required job. */
type RequiredStep = typeof RequiredStep.Type;

/** Receive any item that names its source. */
export type Cited = {
  /** Receive the source of the item. */
  readonly citation: Citation;
};

/** Name why a required job does not count as a success. */
type JobProblem =
  /** No pipeline, trigger job or job exists for the requirement. */
  | "missing"
  /** The pipeline ran for another commit. */
  | "wrongRevision"
  /** The pipeline belongs to another project. */
  | "wrongProducer"
  /** The job has not completed, or a pipeline that has not completed still lacks it. */
  | "pending"
  /** The job completed without a success or a failure. */
  | "notSucceeded"
  /** The job failed or used up its time. */
  | "failed"
  /** An unread or unordered item could be the one that counts. */
  | "incompleteCoverage"
  /** Something else than the declared source started the pipeline. */
  | "wrongWorkflow"
  /** The change touches the file that defines the pipeline. */
  | "workflowChanged";

/** Explain one finding against a required job. */
export type JobFinding = {
  /** Receive the category of the finding. */
  readonly code: JobProblem;

  /** Receive the source of the finding. It is absent when nothing was found. */
  readonly citation?: Citation;
};

/** Name a known limit of a judged job. */
type JobCaveat =
  /** A started pipeline ran in another project, whose commit does not show what was tested. */
  | "testedCommitUnknown"
  /** Included files and project settings can change the job, and nobody read them. */
  | "workflowUnverified";

/** Receive what one required job contributes to the result. */
type JobJudgement = {
  /** List the findings against the job. */
  readonly findings: readonly JobFinding[];

  /** List the known limits of the job. They are absent when no job was judged. */
  readonly caveats: readonly JobCaveat[];
};

/** Report evidence that lacks an item or the order of its items. */
const incompleteFinding: JobFinding = {
  code: "incompleteCoverage",
};

/** Report an item that keeps the required job from counting. */
function citedFinding(code: JobProblem, { citation }: Cited): JobFinding {
  return {
    code,
    citation,
  };
}

/** Detect a part whose items were all read. */
export function isComplete({ coverage }: Section<unknown>) {
  return coverage === "complete";
}

/** Detect a file that is now or was before at the path. */
function touchesPath({ path, previousPath }: ChangedFile, required: string) {
  return path === required || previousPath === required;
}

/** List the changed files that are now or were before at the path. A revision has none. */
export function filesAt({ files }: ChangeInspection, required: string): readonly ChangedFile[] {
  if (!files) {
    return [];
  }

  /** Compare one file with the path. */
  function isAtPath(file: ChangedFile) {
    return touchesPath(file, required);
  }

  return files.items.filter(isAtPath);
}

/** Receive the progress and the end of a check or a job. */
type Work = Pick<
  PipelineJob,
  /** Receive the progress. */
  | "status"
  /** Receive the conclusion, or null before the end. */
  | "conclusion"
>;

/** Detect a conclusion that proves a problem. The others only fail to prove a success. */
function provesProblem(conclusion: Work["conclusion"]) {
  return conclusion === "failure" || conclusion === "timedOut";
}

/** Classify a counted check or job, or return nothing for a success. */
export function workProblem({ status, conclusion }: Work) {
  if (status !== "completed") {
    return "pending";
  }

  if (conclusion === "success") {
    return undefined;
  }

  return provesProblem(conclusion) ? "failed" : "notSucceeded";
}

/** Match an identifier that can be compared as a number. */
const wholeNumber = /^\d+$/u;

/** Rank an identifier that is no whole number below every other one. */
const unranked = -1n;

/** Rank an item by its identifier, which the host raises with every new item. */
function rankOf({ citation }: Cited) {
  return wholeNumber.test(citation.id) ? BigInt(citation.id) : unranked;
}

/** Order the highest identifier first. An order as text would put 999 before 1000. */
function compareRanks(left: Cited, right: Cited) {
  return Number(rankOf(right) - rankOf(left));
}

/** Detect items of which one is certainly the newest. A repeated identifier has no order either. */
function hasClearOrder(items: readonly Cited[]) {
  const ranks = items.map(rankOf);

  return !ranks.includes(unranked) && new Set(ranks).size === ranks.length;
}

/** Select the newest item. Without an item or a clear order the evidence is incomplete. */
function selectNewest<T extends Cited>(items: readonly T[]): Result.Result<T, JobFinding> {
  if (!hasClearOrder(items)) {
    return Result.fail(incompleteFinding);
  }

  const [newest] = items.toSorted(compareRanks);

  return newest ? Result.succeed(newest) : Result.fail(incompleteFinding);
}

/** Describe the only first pipeline that a requirement accepts. */
type WantedPipeline = Pick<
  Pipeline,
  /** Supply the judged commit. */
  | "sha"
  /** Identify the project that must have run the pipeline. */
  | "projectId"
  /** Name what must have started the pipeline. */
  | "source"
>;

/** Pair the category of a miss with the pipelines that explain it. */
type NearMiss = {
  /** Receive the category to report if such a pipeline exists. */
  readonly code: JobProblem;

  /** Detect such a pipeline. */
  readonly explains: (pipeline: Pipeline) => boolean;
};

/**
 * Explain why no pipeline matches, starting with the closest kind. Each kind drops a property from
 * the comparison, and that property must differ, because nothing matched.
 */
function explainMissingPipeline(
  pipelines: readonly Pipeline[],
  wanted: WantedPipeline,
): JobFinding {
  /** Detect a pipeline that differs only in what started it. */
  function hasOtherSource({ sha, projectId }: Pipeline) {
    return sha === wanted.sha && projectId === wanted.projectId;
  }

  /** Detect a pipeline that another project ran for the commit. */
  function hasOtherProject({ sha }: Pipeline) {
    return sha === wanted.sha;
  }

  /** Detect a pipeline that differs only in its commit. */
  function hasOtherCommit({ projectId, source }: Pipeline) {
    return projectId === wanted.projectId && source === wanted.source;
  }

  const misses: readonly NearMiss[] = [
    {
      code: "wrongWorkflow",
      explains: hasOtherSource,
    },
    {
      code: "wrongProducer",
      explains: hasOtherProject,
    },
    {
      code: "wrongRevision",
      explains: hasOtherCommit,
    },
  ];

  for (const { code, explains } of misses) {
    const [newest] = pipelines.filter(explains).toSorted(compareRanks);

    if (newest) {
      return citedFinding(code, newest);
    }
  }

  return {
    code: "missing",
  };
}

/** Find the newest pipeline that the requirement accepts. An older one never replaces it. */
function findPipeline(
  pipelines: readonly Pipeline[],
  wanted: WantedPipeline,
): Result.Result<Pipeline, JobFinding> {
  /** Compare the commit, the project and the source exactly. */
  function isWanted({ sha, projectId, source }: Pipeline) {
    return sha === wanted.sha && projectId === wanted.projectId && source === wanted.source;
  }

  const matching = pipelines.filter(isWanted);

  if (matching.length === 0) {
    return Result.fail(explainMissingPipeline(pipelines, wanted));
  }

  return selectNewest(matching);
}

/**
 * Find the newest attempt of a job in one part of a pipeline. The host marks a superseded attempt,
 * but only the identifiers decide, because the mark can be unknown.
 */
function findNamed<T extends PipelineJob | TriggerJob>(
  pipeline: Pipeline,
  section: Section<T>,
  required: string,
): Result.Result<T, JobFinding> {
  if (!isComplete(section)) {
    return Result.fail(incompleteFinding);
  }

  /** Compare the name exactly. */
  function hasName({ name }: T) {
    return name === required;
  }

  const attempts = section.items.filter(hasName);

  if (attempts.length === 0) {
    // A pipeline that has not completed can still add the job.
    const code = pipeline.status === "completed" ? "missing" : "pending";

    return Result.fail(citedFinding(code, pipeline));
  }

  return selectNewest(attempts);
}

/** Compare a started pipeline with the step that names it, or return nothing for the right one. */
function linkProblem(
  { projectId, sha }: PipelineLink,
  parent: Pipeline,
  { projectId: named }: RequiredStep,
) {
  const expected = named ?? parent.projectId;

  if (projectId !== expected) {
    return "wrongProducer";
  }

  // Another project has commits of its own, so only the same project must repeat the commit.
  const hasOtherCommit = projectId === parent.projectId && sha !== parent.sha;

  return hasOtherCommit ? "wrongRevision" : undefined;
}

/** Find a started pipeline among the ones that were read. An unread one leaves a gap. */
function findStarted(
  pipelines: readonly Pipeline[],
  link: PipelineLink,
): Result.Result<Pipeline, JobFinding> {
  /** Compare the whole address, because a record of another commit describes another pipeline. */
  function isStarted({ citation, projectId, sha }: Pipeline) {
    return citation.id === link.pipelineId && projectId === link.projectId && sha === link.sha;
  }

  return selectNewest(pipelines.filter(isStarted));
}

/** Follow one trigger job to the pipeline that its newest attempt started. */
function followStep(
  pipelines: readonly Pipeline[],
  parent: Pipeline,
  step: RequiredStep,
): Result.Result<Pipeline, JobFinding> {
  const found = findNamed(parent, parent.triggers, step.job);

  if (Result.isFailure(found)) {
    return Result.fail(found.failure);
  }

  const trigger = found.success;

  const { downstream } = trigger;

  if (!downstream) {
    // Even a successful trigger job proves nothing without the pipeline that it should start.
    return Result.fail(citedFinding(workProblem(trigger) ?? "missing", trigger));
  }

  const problem = linkProblem(downstream, parent, step);

  if (problem) {
    return Result.fail(citedFinding(problem, trigger));
  }

  return findStarted(pipelines, downstream);
}

/** Say whether the way to a job left the project of its first pipeline. */
type Crossing = {
  /** State whether any started pipeline belongs to another project than the first one. */
  readonly leavesProject: boolean;
};

/** Hold the end of the way to the required job. */
type Destination = Crossing & {
  /** Hold the pipeline that must contain the job. */
  readonly pipeline: Pipeline;
};

/** Follow every step in its order. Without a step the first pipeline is the last one too. */
function followSteps(
  pipelines: readonly Pipeline[],
  first: Pipeline,
  steps: readonly RequiredStep[],
): Result.Result<Destination, JobFinding> {
  let pipeline = first;

  let leavesProject = false;

  for (const step of steps) {
    const started = followStep(pipelines, pipeline, step);

    if (Result.isFailure(started)) {
      return Result.fail(started.failure);
    }

    pipeline = started.success;

    leavesProject ||= pipeline.projectId !== first.projectId;
  }

  return Result.succeed({
    pipeline,
    leavesProject,
  });
}

/** Hold the attempt of the required job that counts. */
type CountedJob = Crossing & {
  /** Hold the job. */
  readonly job: PipelineJob;
};

/** Find the counted job from the first pipeline on, or the first finding on the way to it. */
function findJob(
  pipelines: readonly Pipeline[],
  wanted: WantedPipeline,
  { name, through }: RequiredJob,
): Result.Result<CountedJob, JobFinding> {
  const first = findPipeline(pipelines, wanted);

  if (Result.isFailure(first)) {
    return Result.fail(first.failure);
  }

  const destination = followSteps(pipelines, first.success, through ?? []);

  if (Result.isFailure(destination)) {
    return Result.fail(destination.failure);
  }

  const { pipeline, leavesProject } = destination.success;

  const job = findNamed(pipeline, pipeline.jobs, name);

  if (Result.isFailure(job)) {
    return Result.fail(job.failure);
  }

  return Result.succeed({
    job: job.success,
    leavesProject,
  });
}

/** Take the pipelines, or nothing if an unread pipeline or file could change the judgement. */
function coveredPipelines({ pipelines, files }: ChangeInspection) {
  if (!pipelines) {
    return undefined;
  }

  // A revision without a change has no list of files, so none can be missing.
  const hasFiles = files === undefined || isComplete(files);

  const isCovered = hasFiles && isComplete(pipelines);

  return isCovered ? pipelines.items : undefined;
}

/** Name the file that defines a pipeline unless the project sets another one. */
const defaultConfigPath = ".gitlab-ci.yml";

/** Report every change of the file that defines the pipeline, because its jobs judge themselves. */
function reportConfigEdits(
  inspection: ChangeInspection,
  { configPath = defaultConfigPath }: RequiredJob,
): readonly JobFinding[] {
  /** Report one change of the file. */
  function reportEdit(file: ChangedFile) {
    return citedFinding("workflowChanged", file);
  }

  return filesAt(inspection, configPath).map(reportEdit);
}

/** Report the counted job unless it succeeded. That it may fail changes nothing here. */
function reportJob({ job }: CountedJob): readonly JobFinding[] {
  const problem = workProblem(job);

  return problem ? [citedFinding(problem, job)] : [];
}

/** List the known limits of the counted job. */
function listJobCaveats({ leavesProject }: CountedJob): readonly JobCaveat[] {
  return leavesProject ? ["testedCommitUnknown", "workflowUnverified"] : ["workflowUnverified"];
}

/**
 * Judge one required job for the commit, without any request of its own. Only the newest pipeline
 * of the commit, the project and the source counts, and in it only the newest attempt of the job.
 * An older success therefore never hides a later result. Each trigger job on the way must lead to a
 * pipeline that was read, in the declared project and, within one project, for the same commit. The
 * state of the pipeline itself proves nothing, because the host can pass it without the job.
 *
 * A change of the file that defines the pipeline is a finding beside any result of the job.
 */
export function judgeJob(
  inspection: ChangeInspection,
  sha: string,
  required: RequiredJob,
): JobJudgement {
  const pipelines = coveredPipelines(inspection);

  if (!pipelines) {
    return {
      findings: [incompleteFinding],
      caveats: [],
    };
  }

  const wanted: WantedPipeline = {
    sha,
    projectId: required.projectId ?? inspection.candidate.targetRepositoryId,
    source: required.source,
  };

  const counted = findJob(pipelines, wanted, required);

  const edits = reportConfigEdits(inspection, required);

  if (Result.isFailure(counted)) {
    return {
      findings: [counted.failure, ...edits],
      caveats: [],
    };
  }

  return {
    findings: [...reportJob(counted.success), ...edits],
    caveats: listJobCaveats(counted.success),
  };
}
