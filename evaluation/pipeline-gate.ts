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
import { isComplete } from "../runtime/coverage.ts";
import { compareNewest } from "../runtime/item-order.ts";
import { filesAt, text, workProblem, type Cited } from "./inspection-parts.ts";

/** Name one trigger job on the way from the first pipeline to the required job. */
const RequiredStep = S.Struct({
  /** Supply the exact name of the trigger job. */
  job: text,

  /**
   * Optionally identify the project that must run the started pipeline. Without it this is the
   * project of the pipeline that holds the trigger job. It must be the target, the source of the
   * change or one of the `projects` of the collection. Nothing was read from any other project, so a
   * trigger job that leads there gives `incompleteCoverage`.
   */
  projectId: S.optionalKey(text),
});

/** Require a job of a pipeline by its name and by the pipeline that must hold it. */
export const RequiredJob = S.Struct({
  /** Select a requirement that a job of a pipeline satisfies. */
  kind: S.Literal("job"),

  /** Supply the exact name of the job. */
  name: text,

  /**
   * Name what must have started the first pipeline, in the words of the host. A pipeline that a
   * trigger job started is never the first one, whatever its source is. A job of such a pipeline
   * needs its trigger jobs in `through`.
   */
  source: text,

  /**
   * Optionally identify the project that must have run the first pipeline, such as a fork. Without
   * it this is the repository that would receive the change. It must be the target, the source of
   * the change or one of the `projects` of the collection. No job of any other project was read. If
   * the change lists a first pipeline from there that fits the commit and the source, the result is
   * therefore `incompleteCoverage`. If none fits, the finding explains the miss.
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
  /** The change touches the file that defines the first pipeline. */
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
  /**
   * Included files and project settings can change the job, and nobody read them. A branch that began
   * before the target changed the pipeline file also runs its older copy, and no finding says so.
   */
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

/** Match an identifier that can be compared as a number. */
const wholeNumber = /^\d+$/u;

/** Rank an identifier that is no whole number below every other one. */
const unranked = -1n;

/**
 * Rank an item by its identifier, which the host raises with every new item.
 * @param item Item whose citation carries the identifier.
 * @returns The identifier as a number, or a rank below every other one if it is no whole number.
 */
function rankOf({ citation }: Cited) {
  return wholeNumber.test(citation.id) ? BigInt(citation.id) : unranked;
}

/** Order the newest item first and an item without a rank last. */
function compareRanks(left: Cited, right: Cited) {
  return compareNewest(rankOf(left), rankOf(right));
}

/** Rank every item in the order of the list. */
function ranksOf(items: readonly Cited[]): readonly bigint[] {
  return items.map(rankOf);
}

/** Detect items of which one is certainly the newest. A repeated identifier has no order either. */
function hasClearOrder(items: readonly Cited[]) {
  const ranks = ranksOf(items);

  return !ranks.includes(unranked) && new Set(ranks).size === ranks.length;
}

/** Order the items by their rank, the newest first. */
function newestFirst<T extends Cited>(items: readonly T[]): readonly T[] {
  return items.toSorted(compareRanks);
}

/** Select the newest item. Without an item or a clear order the evidence is incomplete. */
function selectNewest<T extends Cited>(items: readonly T[]): Result.Result<T, JobFinding> {
  if (!hasClearOrder(items)) {
    return Result.fail(incompleteFinding);
  }

  const [newest] = newestFirst(items);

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
 * Detect a pipeline that can be the first one. Only a step of `through` looks at the completeness
 * of the trigger jobs before a started pipeline, so such a pipeline is reached in no other way.
 */
function canBeFirst({ kind }: Pipeline) {
  return kind !== "downstream";
}

/** List the pipelines that can be the first one. */
function listFirstPipelines(pipelines: readonly Pipeline[]): readonly Pipeline[] {
  return pipelines.filter(canBeFirst);
}

/** List the pipelines that explain a miss, the newest first. */
function listExplaining(
  pipelines: readonly Pipeline[],
  { explains }: NearMiss,
): readonly Pipeline[] {
  return pipelines.filter(explains).toSorted(compareRanks);
}

/**
 * Explain why no first pipeline matches, starting with the closest kind. Each kind drops a property
 * from the comparison, and that property must differ, because nothing matched.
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

  for (const miss of misses) {
    const [newest] = listExplaining(pipelines, miss);

    if (newest) {
      return citedFinding(miss.code, newest);
    }
  }

  return {
    code: "missing",
  };
}

/** List the pipelines that match the requirement. */
function listWanted(pipelines: readonly Pipeline[], wanted: WantedPipeline): readonly Pipeline[] {
  /** Compare the commit, the project and the source exactly. */
  function isWanted({ sha, projectId, source }: Pipeline) {
    return sha === wanted.sha && projectId === wanted.projectId && source === wanted.source;
  }

  return pipelines.filter(isWanted);
}

/** Find the newest first pipeline that the requirement accepts. An older one never replaces it. */
function findPipeline(
  pipelines: readonly Pipeline[],
  wanted: WantedPipeline,
): Result.Result<Pipeline, JobFinding> {
  const candidates = listFirstPipelines(pipelines);

  const matching = listWanted(candidates, wanted);

  if (matching.length === 0) {
    return Result.fail(explainMissingPipeline(candidates, wanted));
  }

  return selectNewest(matching);
}

/** List every attempt with the required name. */
function listAttempts<T extends PipelineJob | TriggerJob>(
  jobs: readonly T[],
  required: string,
): readonly T[] {
  /** Compare the name exactly. */
  function hasName({ name }: T) {
    return name === required;
  }

  return jobs.filter(hasName);
}

/**
 * Find the newest attempt of a job in one part of a pipeline. The collection marks a replaced
 * attempt, not the host. The counted attempt is derived from the identifiers here, so a wrong or
 * unknown mark cannot make a job pass.
 */
function findNamed<T extends PipelineJob | TriggerJob>(
  pipeline: Pipeline,
  section: Section<T>,
  required: string,
): Result.Result<T, JobFinding> {
  if (!isComplete(section)) {
    return Result.fail(incompleteFinding);
  }

  const attempts = listAttempts(section.items, required);

  if (attempts.length === 0) {
    // A pipeline that has not completed can still add the job.
    const code = pipeline.status === "completed" ? "missing" : "pending";

    return Result.fail(citedFinding(code, pipeline));
  }

  return selectNewest(attempts);
}

/** Hold the way to the required job as far as it was followed. */
type Way = {
  /** Hold the pipeline that the way has reached. */
  readonly pipeline: Pipeline;

  /** Remember the commit of every visited project by the identifier of the project. */
  readonly commits: ReadonlyMap<string, string>;
};

/** Begin a way at the first pipeline, whose project is the first visited one. */
function beginWay(pipeline: Pipeline): Way {
  return {
    pipeline,
    commits: new Map([[pipeline.projectId, pipeline.sha]]),
  };
}

/** Extend a way by a started pipeline and remember the commit of its project. */
function extendWay({ commits }: Way, pipeline: Pipeline): Way {
  return {
    pipeline,
    commits: new Map([...commits, [pipeline.projectId, pipeline.sha]]),
  };
}

/** Compare a started pipeline with the step that names it, or return nothing for the right one. */
function linkProblem(
  { projectId, sha }: PipelineLink,
  { pipeline, commits }: Way,
  { projectId: named }: RequiredStep,
) {
  const expected = named ?? pipeline.projectId;

  if (projectId !== expected) {
    return "wrongProducer";
  }

  // A project has commits of its own, so only one that was visited before must repeat its commit.
  const visitedCommit = commits.get(projectId) ?? sha;

  return sha === visitedCommit ? undefined : "wrongRevision";
}

/** List the records of a started pipeline. */
function listStarted(pipelines: readonly Pipeline[], link: PipelineLink): readonly Pipeline[] {
  /** Compare the whole address, because a record of another commit describes another pipeline. */
  function isStarted({ citation, projectId, sha }: Pipeline) {
    return citation.id === link.pipelineId && projectId === link.projectId && sha === link.sha;
  }

  return pipelines.filter(isStarted);
}

/**
 * Find a started pipeline among the ones that were read. The address names a single pipeline, so
 * `selectNewest` never chooses between two here. It only turns an unread pipeline and one that was
 * recorded twice into incomplete evidence.
 */
function findStarted(
  pipelines: readonly Pipeline[],
  link: PipelineLink,
): Result.Result<Pipeline, JobFinding> {
  return selectNewest(listStarted(pipelines, link));
}

/** Follow one trigger job to the pipeline that its newest attempt started. */
function followStep(
  pipelines: readonly Pipeline[],
  way: Way,
  step: RequiredStep,
): Result.Result<Pipeline, JobFinding> {
  const found = findNamed(way.pipeline, way.pipeline.triggers, step.job);

  if (Result.isFailure(found)) {
    return Result.fail(found.failure);
  }

  const trigger = found.success;

  const { downstream } = trigger;

  if (!downstream) {
    // Even a successful trigger job proves nothing without the pipeline that it should start.
    return Result.fail(citedFinding(workProblem(trigger) ?? "missing", trigger));
  }

  // From here on the required job alone judges the started pipeline. A trigger job can succeed as
  // soon as the pipeline exists, and it can fail for another job, so its state proves nothing.
  const problem = linkProblem(downstream, way, step);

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
  let way = beginWay(first);

  for (const step of steps) {
    const started = followStep(pipelines, way, step);

    if (Result.isFailure(started)) {
      return Result.fail(started.failure);
    }

    way = extendWay(way, started.success);
  }

  return Result.succeed({
    pipeline: way.pipeline,

    // The first project is always remembered, so a second one means that the way left it.
    leavesProject: way.commits.size > 1,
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

/**
 * Report every change of the file that defines the first pipeline, because its jobs judge
 * themselves. The requirement does not name the file of a started pipeline, so nobody watches it.
 */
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

/** Judge a requirement for which no job counts. */
function judgeUncounted(finding: JobFinding, edits: readonly JobFinding[]): JobJudgement {
  return {
    findings: [finding, ...edits],
    caveats: [],
  };
}

/** Judge the counted job. */
function judgeCounted(counted: CountedJob, edits: readonly JobFinding[]): JobJudgement {
  return {
    findings: [...reportJob(counted), ...edits],
    caveats: listJobCaveats(counted),
  };
}

/**
 * Judge one required job for the commit, without any request of its own. The first pipeline is the
 * newest one of the commit, the project and the source. Only this one counts, and in it only the
 * newest attempt of the job. An older success therefore never hides a later result. A started
 * pipeline is never the first one. Each trigger job on the way must lead to a pipeline that was
 * read, in the declared project. In a project that the way visited before, it must also run for the
 * same commit as there. The state of the pipeline itself proves nothing, because the host can pass
 * it without the job.
 *
 * A change of the file that defines the first pipeline is a finding beside any result of the job. It
 * is seen only against the common ancestor of the change and its target, never against the present
 * target branch. A branch that began before the target changed the file can therefore run an older
 * definition without a finding. The file that defines a started pipeline is not watched.
 */
export function judgeJob(
  inspection: ChangeInspection,
  sha: string,
  required: RequiredJob,
): JobJudgement {
  const edits = reportConfigEdits(inspection, required);

  const pipelines = coveredPipelines(inspection);

  if (!pipelines) {
    return judgeUncounted(incompleteFinding, edits);
  }

  const wanted: WantedPipeline = {
    sha,
    projectId: required.projectId ?? inspection.candidate.targetRepositoryId,
    source: required.source,
  };

  const counted = findJob(pipelines, wanted, required);

  return Result.isFailure(counted)
    ? judgeUncounted(counted.failure, edits)
    : judgeCounted(counted.success, edits);
}
