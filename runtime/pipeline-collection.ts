import { isDeepStrictEqual } from "node:util";
import { Clock, Effect, Result } from "effect";
import { ReferenceRejected, type RepositoryChange } from "../core/repository.ts";
import {
  compareLists,
  discarded,
  doubt,
  hasFailed,
  logLimit,
  logStartLimit,
  miscounted,
  namesChange,
  readLists,
  readLog,
  stopAfterRateLimit,
  type Candidate,
  type ChangedFile,
  type ChangeInspection,
  type Excerpt,
  type Pipeline,
  type PipelineJob,
  type PipelineLink,
  type Reading,
  type ReadPage,
  type Section,
  type TriggerJob,
} from "./change-inspection.ts";
import {
  failedExtent,
  isIncomplete,
  joinSections,
  limited,
  recordFailure,
  replaceItems,
  unanswered,
  type Extent,
} from "./coverage.ts";
import {
  readWithLookup,
  RepositoryFailure,
  type ReadRefusal,
  type RepositoryHost,
  type RepositoryLookup,
  type RepositoryReading,
  type RepositoryRefusal,
  type VerifiedRead,
} from "./repository-host.ts";

/** Receive the number of changed files that the host counts on its own. */
export type FileCount =
  /** The host counts this many files. */
  | number
  /** The host keeps only the first files of the change. */
  | "cut"
  /** The host names no count. */
  | null;

/** Receive the present state of a merge request, before its lists are read. */
export type ListedChange = {
  /** Receive the number that the answer names. */
  readonly number: number;

  /** Identify the project that would receive the change. */
  readonly targetRepositoryId: string;

  /** Identify the project of the proposed commits. */
  readonly sourceRepositoryId: string;

  /** Receive the newest commit. */
  readonly head: string;

  /** Name the branch that would receive the change. */
  readonly targetBranch: string;

  /** Receive the common ancestor that the files are compared with, or null before it is known. */
  readonly comparisonBase: Candidate["comparisonBase"];

  /** Receive the number of changed files. */
  readonly changedFiles: FileCount;
};

/** Receive the newest version of a merge request. Every push creates another one. */
export type ChangeVersion = {
  /** Identify the version. */
  readonly id: string;

  /** Receive the newest commit of this version. */
  readonly head: string;

  /** Receive the number of changed files. */
  readonly changedFiles: FileCount;
};

/** Receive one pipeline before its jobs are read. */
export type ListedPipeline = Omit<Pipeline, "jobs" | "triggers">;

/** Receive one job before it is compared with the other attempts of its name. */
export type ListedJob = Omit<PipelineJob, "superseded" | "excerpt">;

/** Receive one trigger job before it is compared with the other attempts of its name. */
export type ListedTrigger = Omit<TriggerJob, "superseded">;

/** Address one job. */
export type JobAddress = {
  /** Identify the project that ran the job. */
  readonly projectId: string;

  /** Identify the job. */
  readonly jobId: string;
};

/**
 * Translate one provider's pipelines into the shared record. Every read sends GET requests only and
 * fails with a typed refusal. The collection decides what the missing evidence means. Identifiers of
 * pipelines and jobs are decimal numbers that rise with every new one.
 */
export type PipelineReader = {
  /** Name the provider, which must be the one that verified the target. */
  readonly provider: string;

  /**
   * Read the present state of a merge request by its number. The number and both projects come from
   * the answer of the host, so that the collection can compare them.
   */
  readonly change: (
    source: VerifiedRead,
    number: number,
  ) => Effect.Effect<ListedChange, ReadRefusal>;

  /** Read the newest version of a merge request by its number. */
  readonly version: (
    source: VerifiedRead,
    number: number,
  ) => Effect.Effect<ChangeVersion, ReadRefusal>;

  /** Read the newest commit of a branch of the target. */
  readonly branchTip: (source: VerifiedRead, branch: string) => Effect.Effect<string, ReadRefusal>;

  /** Read the changed files of a merge request by its number. */
  readonly files: ReadPage<number, ChangedFile>;

  /** Read the pipelines of a merge request by its number, for any commit. */
  readonly pipelines: ReadPage<number, ListedPipeline>;

  /** Read one started pipeline. An answer about another pipeline or commit is a failure. */
  readonly pipeline: (
    source: VerifiedRead,
    link: PipelineLink,
  ) => Effect.Effect<ListedPipeline, ReadRefusal>;

  /** Read the jobs of one pipeline in every attempt, except for the trigger jobs. */
  readonly jobs: ReadPage<PipelineLink, ListedJob>;

  /** Read the trigger jobs of one pipeline in every attempt. */
  readonly triggers: ReadPage<PipelineLink, ListedTrigger>;

  /** Read the relevant part of a job's log. */
  readonly excerpt: (source: VerifiedRead, job: JobAddress) => Effect.Effect<Excerpt, ReadRefusal>;
};

/** Configure which projects a collection may ask. */
export type PipelineOptions = {
  /**
   * Optionally list the identifiers of further projects whose downstream pipelines may be read. The
   * target and the source of the change are always permitted.
   */
  readonly projects?: readonly string[];
};

/** Limit the pages of each list, so that one change cannot use up the calls of a stage. */
const pageLimits = {
  files: 50,
  pipelines: 3,
  jobs: 5,
  triggers: 2,
};

/** Limit the pipelines of the head whose jobs are read, the newest first. */
const headLimit = 10;

/** Limit the pipelines whose jobs are read, including the downstream ones. */
const pipelineLimit = 20;

/** Follow trigger jobs this many levels below a pipeline of the head. */
const depthLimit = 2;

/** Collect again only until this many milliseconds after the start. */
const repeatLimit = 40_000;

/** Hold what every read of one collection needs. */
type Scope = {
  /** Read from the verified target until a rate limit is known. */
  readonly source: VerifiedRead;

  /** Supply the translation of the provider. */
  readonly reader: PipelineReader;

  /** Receive the verified identity of the change. */
  readonly change: RepositoryChange;

  /** Identify every project that may be asked. */
  readonly projects: ReadonlySet<string>;
};

/** Hold an answer of the host, or the failure that took its place. */
type Answer<A> = Result.Result<A, RepositoryFailure>;

/** Hold everything that fixes the candidate at one time. */
type CandidateState = {
  /** Hold the merge request. */
  readonly change: ListedChange;

  /** Hold its newest version. */
  readonly version: Answer<ChangeVersion>;

  /** Hold the newest commit of the target branch. */
  readonly targetTip: Answer<string>;
};

/** Read the merge request, which must still have the verified identities. */
const readVerifiedChange = Effect.fn(function* ({ source, reader, change }: Scope) {
  const observed = yield* reader.change(source, change.number);

  const isVerified =
    observed.number === change.number &&
    observed.targetRepositoryId === change.targetRepositoryId &&
    observed.sourceRepositoryId === change.sourceRepositoryId;

  if (!isVerified) {
    return yield* Effect.fail(
      new RepositoryFailure({
        instance: source.binding.binding.adapter,
        reason: "Changed",
      }),
    );
  }

  return observed;
});

/** Read the merge request, its newest version and the tip of its target branch. */
const readCandidate = Effect.fn(function* (scope: Scope) {
  const { source, reader } = scope;

  const change = yield* readVerifiedChange(scope);

  const version = yield* recordFailure(reader.version(source, change.number));

  const targetTip = yield* recordFailure(reader.branchTip(source, change.targetBranch));

  const state: CandidateState = {
    change,
    version,
    targetTip,
  };

  return state;
});

/** Detect a version that contradicts the merge request. An unknown one contradicts nothing. */
function hasOwnVersion({ change, version }: CandidateState) {
  return Result.isFailure(version) || version.success.head === change.head;
}

/** Take the count of the merge request, or that of its version if the first one is missing. */
function expectedFiles({ change, version }: CandidateState): FileCount {
  const versionCount = Result.isSuccess(version) ? version.success.changedFiles : null;

  // Either count can reveal that the host keeps only the first files.
  if (versionCount === "cut") {
    return versionCount;
  }

  return change.changedFiles ?? versionCount;
}

/** Compare the files with the separate count of the host. Without it nothing proves the list. */
function judgeFiles(files: Section<ChangedFile>, expected: FileCount): Section<ChangedFile> {
  if (expected === "cut") {
    return doubt(files, limited);
  }

  if (expected === null) {
    return doubt(files, unanswered);
  }

  return expected === files.items.length ? files : doubt(files, miscounted);
}

/** Read every page of the changed files. */
const readFiles = Effect.fn(function* ({ source, reader, change }: Scope, state: CandidateState) {
  const { section } = yield* readLists(source, {
    read: reader.files,
    pages: pageLimits.files,
    subjects: [change.number],
  });

  return judgeFiles(section, expectedFiles(state));
});

/** Hold one pipeline with the first read of its lists. */
type FollowedPipeline = {
  /** Hold the pipeline itself. */
  readonly pipeline: ListedPipeline;

  /** Hold its jobs. */
  readonly jobs: Reading<ListedJob>;

  /** Hold its trigger jobs. */
  readonly triggers: Reading<ListedTrigger>;
};

/** Address a pipeline by its own fields. */
function addressOf({ citation, projectId, sha }: ListedPipeline): PipelineLink {
  return {
    projectId,
    pipelineId: citation.id,
    sha,
  };
}

/** Describe the list of pipelines, which both looks read alike. */
function pipelineList({ reader, change }: Scope) {
  return {
    read: reader.pipelines,
    pages: pageLimits.pipelines,
    subjects: [change.number],
  };
}

/** Describe the jobs of one pipeline, which both looks read alike. */
function jobList({ reader }: Scope, pipeline: ListedPipeline) {
  return {
    read: reader.jobs,
    pages: pageLimits.jobs,
    subjects: [addressOf(pipeline)],
  };
}

/** Describe the trigger jobs of one pipeline, which both looks read alike. */
function triggerList({ reader }: Scope, pipeline: ListedPipeline) {
  return {
    read: reader.triggers,
    pages: pageLimits.triggers,
    subjects: [addressOf(pipeline)],
  };
}

/** Read the jobs and the trigger jobs of several pipelines one after another. */
const readLevel = Effect.fn(function* (scope: Scope, pipelines: readonly ListedPipeline[]) {
  const level: FollowedPipeline[] = [];

  for (const pipeline of pipelines) {
    const jobs = yield* readLists(scope.source, jobList(scope, pipeline));

    const triggers = yield* readLists(scope.source, triggerList(scope, pipeline));

    level.push({
      pipeline,
      jobs,
      triggers,
    });
  }

  return level;
});

/** Order the highest identifier first. As text, 999 would come before 1001. */
function compareNewest(left: ListedPipeline, right: ListedPipeline) {
  return Number(BigInt(right.citation.id) - BigInt(left.citation.id));
}

/** Select the pipelines of the head in the permitted projects, the newest first. */
function selectHeads({ projects }: Scope, listed: readonly ListedPipeline[], head: string) {
  /** Detect a pipeline whose jobs may be read. */
  function isFollowed({ sha, projectId }: ListedPipeline) {
    return sha === head && projects.has(projectId);
  }

  return listed.filter(isFollowed).toSorted(compareNewest);
}

/** Read the identifier of a pipeline. */
function idOf({ citation }: ListedPipeline) {
  return citation.id;
}

/** List the trigger jobs of a pipeline. */
function triggersOf({ triggers }: FollowedPipeline) {
  return triggers.section.items;
}

/** List each started pipeline once, if its project may be asked and nothing reached it before. */
function linksFrom(
  { projects }: Scope,
  parents: readonly FollowedPipeline[],
  known: ReadonlySet<string>,
): readonly PipelineLink[] {
  const links = new Map<string, PipelineLink>();

  for (const { downstream } of parents.flatMap(triggersOf)) {
    if (!downstream) {
      continue;
    }

    const isNew = projects.has(downstream.projectId) && !known.has(downstream.pipelineId);

    if (isNew) {
      links.set(downstream.pipelineId, downstream);
    }
  }

  return [...links.values()];
}

/** Read the started pipelines themselves, up to the free room. */
const openLinks = Effect.fn(function* (
  { source, reader }: Scope,
  links: readonly PipelineLink[],
  room: number,
) {
  const pipelines: ListedPipeline[] = [];

  const gaps: Extent[] = links.length > room ? [limited] : [];

  for (const link of links.slice(0, room)) {
    const answer = yield* recordFailure(reader.pipeline(source, link));

    if (Result.isFailure(answer)) {
      gaps.push(failedExtent(answer.failure));
    } else {
      pipelines.push(answer.success);
    }
  }

  return {
    pipelines,
    gaps,
  };
});

/**
 * Read the jobs of the head pipelines, then follow their trigger jobs breadth first. Every permitted
 * pipeline that is left out adds a gap, also one below the last level.
 */
const followPipelines = Effect.fn(function* (scope: Scope, heads: readonly ListedPipeline[]) {
  const opened = heads.slice(0, headLimit);

  const gaps: Extent[] = heads.length > headLimit ? [limited] : [];

  const known = new Set(opened.map(idOf));

  let parents: readonly FollowedPipeline[] = yield* readLevel(scope, opened);

  const followed = [...parents];

  for (let depth = 1; depth <= depthLimit; depth += 1) {
    const links = linksFrom(scope, parents, known);

    const level = yield* openLinks(scope, links, pipelineLimit - followed.length);

    // A pipeline that could not be read counts as reached too, so it is not asked for again.
    for (const { pipelineId } of links) {
      known.add(pipelineId);
    }

    parents = yield* readLevel(scope, level.pipelines);

    followed.push(...parents);

    gaps.push(...level.gaps);
  }

  const beyond = linksFrom(scope, parents, known);

  if (beyond.length > 0) {
    gaps.push(limited);
  }

  return {
    followed,
    gaps,
  };
});

/** Hold every pipeline of one attempt. */
type PipelineReadings = {
  /** Hold the pipelines that the host lists for the change. */
  readonly list: Reading<ListedPipeline>;

  /** List the pipelines whose jobs were read, in the order of the reads. */
  readonly followed: readonly FollowedPipeline[];

  /** Explain each permitted pipeline that was left out. */
  readonly gaps: readonly Extent[];
};

/** Read the list of pipelines and the jobs of those that belong to the head. */
const readPipelines = Effect.fn(function* (scope: Scope, head: string) {
  const list = yield* readLists(scope.source, pipelineList(scope));

  const heads = selectHeads(scope, list.section.items, head);

  const { followed, gaps } = yield* followPipelines(scope, heads);

  const readings: PipelineReadings = {
    list,
    followed,
    gaps,
  };

  return readings;
});

/** Receive the comparison of one part with its first read. */
type Look = {
  /** State whether the part moved. */
  readonly moved: boolean;

  /** Receive the failure that left the part unconfirmed. */
  readonly failure: Reading<unknown>["failure"];
};

/** Describe a part that did not move. */
const confirmed: Look = {
  moved: false,
  failure: null,
};

/** Receive the result of the second look. */
type SecondLook = {
  /** Compare the head, the version and the count of files. */
  readonly change: Look;

  /** Compare the target branch and its tip. */
  readonly target: Look;

  /** State whether the change names another target branch, even one with the same tip. */
  readonly hasOtherBranch: boolean;

  /** Compare the list of pipelines. */
  readonly list: Look;

  /** Compare the jobs and the trigger jobs of each followed pipeline by its identifier. */
  readonly jobs: ReadonlyMap<string, Look>;
};

/** Describe a look that found nothing. */
const unmoved: SecondLook = {
  change: confirmed,
  target: confirmed,
  hasOtherBranch: false,
  list: confirmed,
  jobs: new Map(),
};

/** Compare two answers. A missing one confirms nothing. */
function compareAnswers<A>(first: Answer<A>, second: Answer<A>): Look {
  if (Result.isFailure(first)) {
    return {
      moved: false,
      failure: first.failure,
    };
  }

  if (Result.isFailure(second)) {
    return {
      moved: false,
      failure: second.failure,
    };
  }

  return {
    moved: !isDeepStrictEqual(first.success, second.success),
    failure: null,
  };
}

/** Select the fields of a merge request that move with its commits. */
function commitsOf({ head, comparisonBase, changedFiles }: ListedChange) {
  return [head, comparisonBase, changedFiles];
}

/** Compare the commits of both states. A second version of another head is a move too. */
function compareChanges(first: CandidateState, second: CandidateState): Look {
  const { moved, failure } = compareAnswers(first.version, second.version);

  const hasSameCommits = isDeepStrictEqual(commitsOf(first.change), commitsOf(second.change));

  return {
    moved: moved || !hasSameCommits || !hasOwnVersion(second),
    failure,
  };
}

/** Detect another target branch. */
function namesOtherBranch(first: CandidateState, second: CandidateState) {
  return first.change.targetBranch !== second.change.targetBranch;
}

/** Compare the target branches and their tips. */
function compareTargets(first: CandidateState, second: CandidateState): Look {
  const { moved, failure } = compareAnswers(first.targetTip, second.targetTip);

  return {
    moved: moved || namesOtherBranch(first, second),
    failure,
  };
}

/**
 * Settle a look that could not read the merge request. A refusal means that the account lost its
 * access, so nothing may be reported. Any other failure leaves every part unconfirmed.
 */
function lookWithoutChange(
  failure: RepositoryFailure,
): Effect.Effect<SecondLook, RepositoryFailure> {
  if (failure.reason === "Refused") {
    return Effect.fail(failure);
  }

  return Effect.succeed({
    ...unmoved,
    change: {
      moved: false,
      failure,
    },
  });
}

/** Read the jobs and the trigger jobs of every followed pipeline again. */
const compareJobs = Effect.fn(function* (scope: Scope, followed: readonly FollowedPipeline[]) {
  const looks = new Map<string, Look>();

  for (const { pipeline, jobs, triggers } of followed) {
    const jobLook = yield* compareLists(scope.source, jobList(scope, pipeline), jobs);

    const triggerLook = yield* compareLists(scope.source, triggerList(scope, pipeline), triggers);

    looks.set(idOf(pipeline), {
      moved: jobLook.moved || triggerLook.moved,
      failure: jobLook.failure ?? triggerLook.failure,
    });
  }

  return looks;
});

/** Look once more at everything that can move. Another head ends the look, as it spoils all parts. */
const lookAgain = Effect.fn(function* (
  scope: Scope,
  first: CandidateState,
  { list, followed }: PipelineReadings,
) {
  const answer = yield* recordFailure(readCandidate(scope));

  if (Result.isFailure(answer)) {
    return yield* lookWithoutChange(answer.failure);
  }

  const candidateLook: SecondLook = {
    ...unmoved,
    change: compareChanges(first, answer.success),
    target: compareTargets(first, answer.success),
    hasOtherBranch: namesOtherBranch(first, answer.success),
  };

  if (candidateLook.change.moved) {
    return candidateLook;
  }

  const look: SecondLook = {
    ...candidateLook,
    list: yield* compareLists(scope.source, pipelineList(scope), list),
    jobs: yield* compareJobs(scope, followed),
  };

  return look;
});

/** Hold everything that one attempt read. Items of two attempts are never joined. */
type Attempt = {
  /** Hold the candidate before its lists were read. */
  readonly first: CandidateState;

  /** Hold the changed files. */
  readonly files: Section<ChangedFile>;

  /** Hold the pipelines. */
  readonly pipelines: PipelineReadings;

  /** Receive the time directly before the second look. */
  readonly comparedAt: number;

  /** Hold the result of the second look. */
  readonly look: SecondLook;
};

/** End an attempt whose first reads already belong to two heads. No list could be attributed. */
const endTornAttempt = Effect.fn(function* (first: CandidateState) {
  const attempt: Attempt = {
    first,
    files: discarded,
    pipelines: {
      list: {
        section: discarded,
        failure: null,
      },
      followed: [],
      gaps: [],
    },
    comparedAt: yield* Clock.currentTimeMillis,
    look: {
      ...unmoved,
      change: {
        moved: true,
        failure: null,
      },
    },
  };

  return attempt;
});

/** Read the candidate, the files and the pipelines once, then look at the moving parts again. */
const collectOnce = Effect.fn(function* (scope: Scope) {
  const first = yield* readCandidate(scope);

  if (!hasOwnVersion(first)) {
    return yield* endTornAttempt(first);
  }

  const files = yield* readFiles(scope, first);

  const pipelines = yield* readPipelines(scope, first.change.head);

  // Nothing after this time is known to be compared, so it is taken before the look and not after.
  const comparedAt = yield* Clock.currentTimeMillis;

  const look = yield* lookAgain(scope, first, pipelines);

  const attempt: Attempt = {
    first,
    files,
    pipelines,
    comparedAt,
    look,
  };

  return attempt;
});

/** Detect a part that moved. */
function isMoved({ moved }: Look) {
  return moved;
}

/** Detect a look in which any part moved. */
function hasMoved({ change, target, list, jobs }: SecondLook) {
  return [change, target, list, ...jobs.values()].some(isMoved);
}

/** Empty a part that moved. Keep the items of an unconfirmed one, but do not call it complete. */
function settle<T>(section: Section<T>, looks: readonly Look[]): Section<T> {
  if (looks.some(isMoved)) {
    return discarded;
  }

  let settled = section;

  for (const { failure } of looks) {
    if (failure) {
      settled = doubt(settled, failedExtent(failure));
    }
  }

  return settled;
}

/** Drop the commits that no longer belong together. A pipeline proves no merge, so none is named. */
function settleCandidate({ change, targetTip }: CandidateState, look: SecondLook): Candidate {
  const hasOtherBase = look.change.moved || look.target.moved;

  return {
    targetRepositoryId: change.targetRepositoryId,
    sourceRepositoryId: change.sourceRepositoryId,
    head: change.head,
    targetBranch: look.hasOtherBranch ? null : change.targetBranch,
    targetTip: hasOtherBase ? null : Result.getOrNull(targetTip),
    comparisonBase: hasOtherBase ? null : change.comparisonBase,
    mergeSha: null,
  };
}

/** Receive the fields that tie the attempts of one job together. */
type JobAttempt = Pick<ListedJob, "citation" | "name">;

/** Find the highest identifier of each name. Neither the order nor the text of the list decides. */
function newestAttempts(attempts: readonly JobAttempt[]) {
  const newest = new Map<string, string>();

  for (const { citation, name } of attempts) {
    const known = newest.get(name);

    const isNewer = known === undefined || BigInt(citation.id) > BigInt(known);

    if (isNewer) {
      newest.set(name, citation.id);
    }
  }

  return newest;
}

/** Mark every attempt that a later one replaced. An incomplete list can lack the later one. */
function markSuperseded<T extends JobAttempt>(section: Section<T>) {
  const newest = newestAttempts(section.items);

  const isOrdered = !isIncomplete(section);

  /** Compare one attempt with the newest one of its name. */
  function mark(attempt: T) {
    const isReplaced = newest.get(attempt.name) !== attempt.citation.id;

    return {
      ...attempt,
      superseded: isOrdered ? isReplaced : null,
    };
  }

  return replaceItems(section, section.items.map(mark));
}

/** Describe a part that was never asked for. */
const unread: Section<never> = replaceItems(unanswered, []);

/** Record a pipeline whose jobs were not asked for. */
function withoutJobs(pipeline: ListedPipeline): Pipeline {
  return {
    ...pipeline,
    jobs: unread,
    triggers: unread,
  };
}

/** Record a followed pipeline. Its jobs and its trigger jobs are confirmed or dropped together. */
function withJobs({ pipeline, jobs, triggers }: FollowedPipeline, look: SecondLook): Pipeline {
  const looks = [look.change, look.jobs.get(idOf(pipeline)) ?? confirmed];

  return {
    ...pipeline,
    jobs: markSuperseded(settle(jobs.section, looks)),
    triggers: markSuperseded(settle(triggers.section, looks)),
  };
}

/** Describe a pipeline that was left out as a part without items. */
function emptyPart(extent: Extent): Section<Pipeline> {
  return replaceItems(extent, []);
}

/** Join the followed pipelines with the others of the list. Each pipeline appears once. */
function settlePipelines(
  { list, followed, gaps }: PipelineReadings,
  look: SecondLook,
): Section<Pipeline> {
  const followedIds = new Set<string>();

  const items: Pipeline[] = [];

  for (const entry of followed) {
    followedIds.add(idOf(entry.pipeline));

    items.push(withJobs(entry, look));
  }

  /** Detect a pipeline that is only listed. */
  function isOnlyListed(pipeline: ListedPipeline) {
    return !followedIds.has(idOf(pipeline));
  }

  items.push(...list.section.items.filter(isOnlyListed).map(withoutJobs));

  const joined = joinSections([replaceItems(list.section, items), ...gaps.map(emptyPart)]);

  return settle(joined, [look.change, look.list]);
}

/** List the jobs of a pipeline. */
function jobsOf({ jobs }: Pipeline) {
  return jobs.items;
}

/** Rank a job that counts before an attempt that a later one replaced. */
function rankOf({ superseded }: PipelineJob) {
  return superseded === true ? 1 : 0;
}

/** Order the jobs that count first. Jobs of the same rank keep the order of the reads. */
function compareRanks(left: PipelineJob, right: PipelineJob) {
  return rankOf(left) - rankOf(right);
}

/** Select the failed jobs whose logs are read, up to the limit of logs. */
function selectFailedJobs(pipelines: readonly Pipeline[]) {
  return pipelines.flatMap(jobsOf).filter(hasFailed).toSorted(compareRanks).slice(0, logLimit);
}

/** Add the excerpts to their jobs. Every other job stays without one. */
function attachExcerpts(
  pipelines: Section<Pipeline>,
  excerpts: ReadonlyMap<string, Excerpt>,
): Section<Pipeline> {
  /** Add the excerpt of one job, if its log was selected. */
  function attachToJob(job: PipelineJob): PipelineJob {
    const excerpt = excerpts.get(job.citation.id);

    if (!excerpt) {
      return job;
    }

    return {
      ...job,
      excerpt,
    };
  }

  /** Add the excerpts of one pipeline. */
  function attachToPipeline(pipeline: Pipeline): Pipeline {
    return {
      ...pipeline,
      jobs: replaceItems(pipeline.jobs, pipeline.jobs.items.map(attachToJob)),
    };
  }

  return replaceItems(pipelines, pipelines.items.map(attachToPipeline));
}

/** Quote the logs of the failed jobs one after another. The coverage of the jobs stays. */
const quoteFailures = Effect.fn(function* (
  { source, reader }: Scope,
  pipelines: Section<Pipeline>,
  latestStart: number,
) {
  const excerpts = new Map<string, Excerpt>();

  for (const { citation } of selectFailedJobs(pipelines.items)) {
    // The jobs were asked of the project that ran them, and it keeps their logs too.
    const address: JobAddress = {
      projectId: citation.repositoryId,
      jobId: citation.id,
    };

    const excerpt = yield* readLog(reader.excerpt(source, address), latestStart);

    excerpts.set(citation.id, excerpt);
  }

  return attachExcerpts(pipelines, excerpts);
});

/** Read the change that the lookup verified. */
function verifiedChange({
  binding: { binding, object },
}: VerifiedRead): Effect.Effect<RepositoryChange, RepositoryFailure> {
  // The request names a change here, so a binding without one cannot come from its lookup.
  if (!object) {
    return Effect.fail(
      new RepositoryFailure({
        instance: binding.adapter,
        reason: "InvalidReport",
      }),
    );
  }

  return Effect.succeed(object);
}

/** Collect the evidence about a verified merge request, at most twice, and quote its failures. */
const collectPipelines = Effect.fn(function* (
  verified: VerifiedRead,
  reader: PipelineReader,
  projects: readonly string[],
) {
  const started = yield* Clock.currentTimeMillis;

  const { source, knownLimit } = stopAfterRateLimit(verified);

  const change = yield* verifiedChange(source);

  const scope: Scope = {
    source,
    reader,
    change,
    projects: new Set([change.targetRepositoryId, change.sourceRepositoryId, ...projects]),
  };

  const firstAttempt = yield* collectOnce(scope);

  const elapsed = (yield* Clock.currentTimeMillis) - started;

  const canRepeat = hasMoved(firstAttempt.look) && knownLimit() === null && elapsed <= repeatLimit;

  const { first, files, pipelines, comparedAt, look } = canRepeat
    ? yield* collectOnce(scope)
    : firstAttempt;

  // A discarded part lists no job, so the log of an outdated job is never asked for.
  const quoted = yield* quoteFailures(
    scope,
    settlePipelines(pipelines, look),
    started + logStartLimit,
  );

  const inspection: ChangeInspection = {
    version: 1,
    observedAt: yield* Clock.currentTimeMillis,
    candidate: settleCandidate(first, look),
    files: settle(files, [look.change, look.target]),
    checks: unread,
    statuses: unread,
    runs: unread,
    jobs: unread,
    pipelines: quoted,
    comparedAt,
  };

  return inspection;
});

/**
 * Collect the evidence about the pipelines of one merge request. It reads the merge request with its
 * newest version and the tip of its target branch, the changed files, and the pipelines. For the
 * pipelines of the head it also reads the jobs and trigger jobs of every attempt and follows the
 * started pipelines two levels deep. It then looks at everything except the files again. If
 * something moved, it discards the whole attempt and collects once more, provided that at most 40
 * seconds passed. A part that moves again is `unavailable` with the reason `changed`. Last it quotes
 * the logs of at most five failed or timed out jobs, redacted.
 *
 * Missing evidence is recorded as the coverage of its part. A pipeline of another commit is listed
 * without its jobs. A started pipeline of a project that nobody permitted stays visible at its
 * trigger job and is not asked for. The record has no reviews, discussions, checks or statuses. A
 * rejected request, a refused target, an unreadable merge request, an access that ends or an unsafe
 * connection fails the whole call. So does another project behind the target or the source, with the
 * reason `Changed`. It never sends a request that changes something, and nothing after a rate limit.
 * A job that is retried after the second look can still be missing, so ask again before a merge.
 * @param host Trusted configuration of the lookup.
 * @param reader Translation of the provider that serves the target.
 * @param request Caller and reference, which must name a merge request.
 * @param options Further projects whose downstream pipelines may be read.
 * @returns The verified identities and the evidence about them.
 */
export function inspectPipelines(
  host: RepositoryHost,
  reader: PipelineReader,
  request: RepositoryLookup,
  { projects = [] }: PipelineOptions = {},
): Effect.Effect<RepositoryReading<ChangeInspection>, RepositoryRefusal> {
  /** Collect the evidence while the credential is available. */
  function read(verified: VerifiedRead) {
    return collectPipelines(verified, reader, projects);
  }

  return Effect.gen(
    /** Check the reference first, so that an unusable one reads no secret. */
    function* inspectTarget() {
      if (!namesChange(request.reference)) {
        return yield* Effect.fail(
          new ReferenceRejected({
            reason: "Malformed",
          }),
        );
      }

      return yield* readWithLookup(host, request, {
        provider: reader.provider,

        // GitLab sends its logs itself, so no other host may receive a request.
        downloadHosts: [],
        read,
      });
    },
  );
}
