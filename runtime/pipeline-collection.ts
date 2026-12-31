import { isDeepStrictEqual } from "node:util";
import { Clock, Effect, Result } from "effect";
import { ReferenceRejected, type RepositoryChange } from "../core/repository.ts";
import { namesChange } from "./change-identity.ts";
import type {
  Candidate,
  ChangedFile,
  ChangeInspection,
  Citation,
  Excerpt,
  Page,
  Pipeline,
  PipelineJob,
  PipelineLink,
  ReadPage,
  Section,
  TriggerJob,
} from "./change-inspection.ts";
import {
  discarded,
  doubt,
  failedExtent,
  isComplete,
  joinSections,
  limited,
  miscounted,
  recordFailure,
  replaceItems,
  unanswered,
  whole,
  type Extent,
} from "./coverage.ts";
import { compareLists, readLists, type Reading } from "./host-lists.ts";
import { compareNewest } from "./item-order.ts";
import { attachExcerpts, hasFailed, logLimit, logStartLimit, readExcerpts } from "./job-logs.ts";
import { stopAfterRateLimit } from "./rate-limit.ts";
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

  /**
   * Receive the common ancestor that the files are compared with. It is null until the host has
   * prepared the comparison, and also when the host knows no such commit.
   */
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

  /** Identify the installation that the reader was built for, which must be that of the target. */
  readonly instance: string;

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
   * Optionally list the identifiers of further projects whose pipelines may be read together with
   * their jobs and logs, whether the merge request lists the pipeline or a trigger job started it.
   * The target and the source of the change are always permitted. This is trusted configuration like
   * the host and never comes from a request, because the access of a caller is checked for the
   * target alone.
   *
   * The source is permitted although no configuration names it. The author of the change chooses it,
   * and its pipelines, jobs and log excerpts reach a caller whose access to it nobody checked. No
   * route with GitLab is enabled yet. Whoever enables one must decide about this first.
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

/**
 * Detect a merge request that its newest version does not contradict. An unread version contradicts
 * nothing.
 */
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

/**
 * Name a file within its list by its path and by what happened to it. GitLab lists a file whose type
 * changed, such as a link that became a file, twice under one path and counts both entries.
 */
function nameFile({ path, change }: ChangedFile) {
  return `${change}:${path}`;
}

/** Read every page of the changed files. */
const readFiles = Effect.fn(function* ({ source, reader, change }: Scope, state: CandidateState) {
  const { section } = yield* readLists(source, {
    read: reader.files,
    pages: pageLimits.files,
    subjects: [change.number],
    nameOf: nameFile,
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

/** Order two pipelines, the newest first. */
function comparePipelines(left: ListedPipeline, right: ListedPipeline) {
  return compareNewest(BigInt(left.citation.id), BigInt(right.citation.id));
}

/** Detect a project that this collection may ask. */
function mayAsk({ projects }: Scope, projectId: string) {
  return projects.has(projectId);
}

/** Select the pipelines of the head in the permitted projects, the newest first. */
function selectHeads(scope: Scope, listed: readonly ListedPipeline[], head: string) {
  /** Detect a pipeline whose jobs may be read. */
  function isFollowed({ sha, projectId }: ListedPipeline) {
    return sha === head && mayAsk(scope, projectId);
  }

  return listed.filter(isFollowed).toSorted(comparePipelines);
}

/** Read the identifier of a pipeline. */
function idOf({ citation }: ListedPipeline) {
  return citation.id;
}

/** Collect the identifiers of several pipelines. */
function idsOf(pipelines: readonly ListedPipeline[]) {
  const ids = new Set<string>();

  for (const pipeline of pipelines) {
    ids.add(idOf(pipeline));
  }

  return ids;
}

/** List the trigger jobs of a pipeline. */
function triggersOf({ triggers }: FollowedPipeline) {
  return triggers.section.items;
}

/** List the trigger jobs of several pipelines in the order of the reads. */
function listTriggers(pipelines: readonly FollowedPipeline[]): readonly ListedTrigger[] {
  return pipelines.flatMap(triggersOf);
}

/** List each started pipeline once, if its project may be asked and nothing reached it before. */
function linksFrom(
  scope: Scope,
  parents: readonly FollowedPipeline[],
  known: ReadonlySet<string>,
): readonly PipelineLink[] {
  const links = new Map<string, PipelineLink>();

  for (const { downstream } of listTriggers(parents)) {
    if (!downstream) {
      continue;
    }

    const isNew = mayAsk(scope, downstream.projectId) && !known.has(downstream.pipelineId);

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
 * pipeline that is left out adds a gap, also one below the last level. An incomplete list of
 * trigger jobs adds none. It says so itself in `triggers`, and the gate looks at it for each step.
 */
const followPipelines = Effect.fn(function* (scope: Scope, heads: readonly ListedPipeline[]) {
  const opened = heads.slice(0, headLimit);

  const gaps: Extent[] = heads.length > headLimit ? [limited] : [];

  const known = idsOf(opened);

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
  /**
   * Compare the head, the version, the comparison base and the file count. Any difference ends the
   * look.
   */
  readonly change: Look;

  /** Compare the target branch and its tip. */
  readonly target: Look;

  /** State whether the change names another target branch, even one with the same tip. */
  readonly hasOtherBranch: boolean;

  /** Compare the list of pipelines. */
  readonly list: Look;

  /** Compare the jobs and the trigger jobs of each followed pipeline by its identifier. */
  readonly jobs: ReadonlyMap<string, Look>;

  /** Compare each started pipeline that the list of pipelines lacks. */
  readonly started: readonly Look[];
};

/** Describe a look that found nothing. */
const unmoved: SecondLook = {
  change: confirmed,
  target: confirmed,
  hasOtherBranch: false,
  list: confirmed,
  jobs: new Map(),
  started: [],
};

/** Describe a part that a failure left unconfirmed. */
function unconfirmed(failure: RepositoryFailure): Look {
  return {
    moved: false,
    failure,
  };
}

/** Compare two received values. */
function compareValues<A>(first: A, second: A): Look {
  return {
    moved: !isDeepStrictEqual(first, second),
    failure: null,
  };
}

/** Compare two answers. A missing one confirms nothing. */
function compareAnswers<A>(first: Answer<A>, second: Answer<A>): Look {
  if (Result.isFailure(first)) {
    return unconfirmed(first.failure);
  }

  if (Result.isFailure(second)) {
    return unconfirmed(second.failure);
  }

  return compareValues(first.success, second.success);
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
    change: unconfirmed(failure),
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

/** Take a followed pipeline without its lists. */
function pipelineIn({ pipeline }: FollowedPipeline) {
  return pipeline;
}

/** Take several followed pipelines without their lists. */
function pipelinesIn(followed: readonly FollowedPipeline[]): readonly ListedPipeline[] {
  return followed.map(pipelineIn);
}

/** Select the followed pipelines that only a trigger job names. The list confirms the others. */
function selectStarted({ list, followed }: PipelineReadings): readonly ListedPipeline[] {
  const listedIds = idsOf(list.section.items);

  /** Detect a pipeline that the list lacks. */
  function isUnlisted(pipeline: ListedPipeline) {
    return !listedIds.has(idOf(pipeline));
  }

  return pipelinesIn(followed).filter(isUnlisted);
}

/** Build the only page of a list that consists of one pipeline. */
function toOnlyPage(pipeline: ListedPipeline): Page<ListedPipeline> {
  return {
    items: [pipeline],
    more: false,
    total: null,
  };
}

/** Describe a started pipeline as a list of one, so that it is compared like a listed one. */
function startedList({ reader }: Scope, pipeline: ListedPipeline) {
  /** Read the pipeline as the only page. */
  function readPage(source: VerifiedRead, link: PipelineLink) {
    return reader.pipeline(source, link).pipe(Effect.map(toOnlyPage));
  }

  return {
    read: readPage,
    pages: 1,
    subjects: [addressOf(pipeline)],
  };
}

/** Take the first read of a started pipeline as a complete list of one. */
function startedReading(pipeline: ListedPipeline): Reading<ListedPipeline> {
  return {
    section: replaceItems(whole, [pipeline]),
    failure: null,
  };
}

/** Read every started pipeline again that the list of pipelines does not confirm. */
const compareStarted = Effect.fn(function* (scope: Scope, readings: PipelineReadings) {
  const looks: Look[] = [];

  for (const pipeline of selectStarted(readings)) {
    const list = startedList(scope, pipeline);

    looks.push(yield* compareLists(scope.source, list, startedReading(pipeline)));
  }

  return looks;
});

/**
 * Look once more at everything except the files. Another head, version, comparison base or file
 * count ends the look, because it spoils all parts.
 */
const lookAgain = Effect.fn(function* (
  scope: Scope,
  first: CandidateState,
  readings: PipelineReadings,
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

  const list = yield* compareLists(scope.source, pipelineList(scope), readings.list);

  const jobs = yield* compareJobs(scope, readings.followed);

  const started = yield* compareStarted(scope, readings);

  const look: SecondLook = {
    ...candidateLook,
    list,
    jobs,
    started,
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

/** Detect that at least one of several parts moved. */
function anyMoved(looks: readonly Look[]) {
  return looks.some(isMoved);
}

/** Detect a look in which any part moved. */
function hasMoved({ change, target, list, jobs, started }: SecondLook) {
  return anyMoved([change, target, list, ...jobs.values(), ...started]);
}

/** Empty a part that moved. Keep the items of an unconfirmed one, but do not call it complete. */
function settle<T>(section: Section<T>, looks: readonly Look[]): Section<T> {
  if (anyMoved(looks)) {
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

    const isNewer = known === undefined || compareNewest(BigInt(citation.id), BigInt(known)) < 0;

    if (isNewer) {
      newest.set(name, citation.id);
    }
  }

  return newest;
}

/** Mark the attempts of a list, or leave every mark open if the list can lack a later attempt. */
function markAttempts<T extends JobAttempt>(attempts: readonly T[], isCompleteList: boolean) {
  const newest = newestAttempts(attempts);

  /** Compare one attempt with the newest one of its name. */
  function mark(attempt: T) {
    const hasLaterAttempt = newest.get(attempt.name) !== attempt.citation.id;

    return {
      ...attempt,
      superseded: isCompleteList ? hasLaterAttempt : null,
    };
  }

  return attempts.map(mark);
}

/** Mark every attempt that a later one replaced. An incomplete list can lack the later one. */
function markSuperseded<T extends JobAttempt>(section: Section<T>) {
  const isCompleteList = isComplete(section);

  return replaceItems(section, markAttempts(section.items, isCompleteList));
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
  // This default is safe, because `look.change` covers a pipeline that the look did not reach.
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

/** Describe every pipeline that was left out as a part of its own. */
function emptyParts(gaps: readonly Extent[]): readonly Section<Pipeline>[] {
  return gaps.map(emptyPart);
}

/** Record every followed pipeline in the order of the reads. */
function recordFollowed(
  followed: readonly FollowedPipeline[],
  look: SecondLook,
): readonly Pipeline[] {
  /** Record one pipeline with its jobs. */
  function recordOne(entry: FollowedPipeline) {
    return withJobs(entry, look);
  }

  return followed.map(recordOne);
}

/** Record the pipelines of the list that were not followed. */
function recordOthers({ list, followed }: PipelineReadings): readonly Pipeline[] {
  const followedIds = idsOf(pipelinesIn(followed));

  /** Detect a pipeline that is only listed. */
  function isOnlyListed(pipeline: ListedPipeline) {
    return !followedIds.has(idOf(pipeline));
  }

  return list.section.items.filter(isOnlyListed).map(withoutJobs);
}

/**
 * Join the followed pipelines with the others of the list. Each pipeline appears once. A started
 * one that moved or was not confirmed spoils the part like a listed one.
 */
function settlePipelines(readings: PipelineReadings, look: SecondLook): Section<Pipeline> {
  const { list, followed, gaps } = readings;

  const items = [...recordFollowed(followed, look), ...recordOthers(readings)];

  const joined = joinSections([replaceItems(list.section, items), ...emptyParts(gaps)]);

  return settle(joined, [look.change, look.list, ...look.started]);
}

/** List the jobs of a pipeline. */
function jobsOf({ jobs }: Pipeline) {
  return jobs.items;
}

/** Receive the mark that compares an attempt of a job or a trigger job with the later ones. */
type MarkedAttempt = Pick<PipelineJob, "superseded">;

/** Detect an attempt that a later one replaced. */
function isReplaced({ superseded }: MarkedAttempt) {
  return superseded === true;
}

/** Detect an attempt that counts. An open mark names no later attempt, so it counts too. */
function isCounted(attempt: MarkedAttempt) {
  return !isReplaced(attempt);
}

/** Name the group of a pipeline, in which only the newest one is current. */
function groupOf({ projectId, source }: Pipeline) {
  return JSON.stringify([projectId, source]);
}

/** List the pipelines of the head that no trigger job started, the newest first. */
function listHeadPipelines(pipelines: readonly Pipeline[], head: string): readonly Pipeline[] {
  /** Compare the commit and what started the pipeline. */
  function isOfHead({ sha, kind }: Pipeline) {
    return sha === head && kind !== "downstream";
  }

  return pipelines.filter(isOfHead).toSorted(comparePipelines);
}

/**
 * Select the newest pipeline of the head for each project and source. A pipeline of another commit
 * belongs to no group, so it never displaces one of the head. A started pipeline has none either,
 * because only its trigger job shows whether it is current.
 */
function selectNewestOfHead(pipelines: readonly Pipeline[], head: string): readonly Pipeline[] {
  const newest = new Map<string, Pipeline>();

  for (const pipeline of listHeadPipelines(pipelines, head)) {
    const group = groupOf(pipeline);

    if (!newest.has(group)) {
      newest.set(group, pipeline);
    }
  }

  return [...newest.values()];
}

/** List the trigger jobs of a pipeline that no later attempt replaced. */
function listCountedTriggers({ triggers }: Pipeline): readonly TriggerJob[] {
  return triggers.items.filter(isCounted);
}

/** List the identifiers of the pipelines that the counted trigger jobs of a pipeline started. */
function startedIds(parent: Pipeline): ReadonlySet<string> {
  const ids = new Set<string>();

  for (const { downstream } of listCountedTriggers(parent)) {
    if (downstream) {
      ids.add(downstream.pipelineId);
    }
  }

  return ids;
}

/** List the recorded pipelines that the counted trigger jobs of a pipeline started. */
function startedBy(parent: Pipeline, pipelines: readonly Pipeline[]): readonly Pipeline[] {
  const ids = startedIds(parent);

  /** Detect a pipeline that one of these trigger jobs started. */
  function isStarted(pipeline: Pipeline) {
    return ids.has(idOf(pipeline));
  }

  return pipelines.filter(isStarted);
}

/**
 * Select the current pipelines: the newest one of the head for each project and source, and every
 * one below it that a counted trigger job started. The others keep results that something newer
 * replaced. The current ones stay in the order of the reads.
 */
function selectCurrent(pipelines: readonly Pipeline[], head: string): readonly Pipeline[] {
  const current = new Set(selectNewestOfHead(pipelines, head));

  // A set also visits what is added during the loop, so this reaches every level once.
  for (const parent of current) {
    for (const started of startedBy(parent, pipelines)) {
      current.add(started);
    }
  }

  /** Detect a pipeline that was reached. */
  function isCurrent(pipeline: Pipeline) {
    return current.has(pipeline);
  }

  return pipelines.filter(isCurrent);
}

/** List the pipelines that are not current, in the order of the reads. */
function listOlder(
  pipelines: readonly Pipeline[],
  current: readonly Pipeline[],
): readonly Pipeline[] {
  /** Detect a pipeline that something newer replaced. */
  function isOlder(pipeline: Pipeline) {
    return !current.includes(pipeline);
  }

  return pipelines.filter(isOlder);
}

/** List the jobs of several pipelines that no later attempt replaced. */
function listCountedJobs(pipelines: readonly Pipeline[]): readonly PipelineJob[] {
  return pipelines.flatMap(jobsOf).filter(isCounted);
}

/** List the jobs of several pipelines that a later attempt replaced. */
function listReplacedJobs(pipelines: readonly Pipeline[]): readonly PipelineJob[] {
  return pipelines.flatMap(jobsOf).filter(isReplaced);
}

/**
 * Select the failed jobs whose logs are read, up to the limit of logs. The attempts that count in a
 * current pipeline come first, then those that count in an older one, and last the replaced ones.
 * Jobs of one rank keep the order of the reads.
 */
function selectFailedJobs(pipelines: readonly Pipeline[], head: string) {
  const current = selectCurrent(pipelines, head);

  const older = listOlder(pipelines, current);

  const ranked = [
    ...listCountedJobs(current),
    ...listCountedJobs(older),
    ...listReplacedJobs(pipelines),
  ];

  return ranked.filter(hasFailed).slice(0, logLimit);
}

/** Add the excerpts to the jobs of every pipeline. */
function withExcerpts(
  pipelines: readonly Pipeline[],
  excerpts: ReadonlyMap<string, Excerpt>,
): readonly Pipeline[] {
  /** Add the excerpts of one pipeline. */
  function attachToPipeline(pipeline: Pipeline): Pipeline {
    return {
      ...pipeline,
      jobs: attachExcerpts(pipeline.jobs, excerpts),
    };
  }

  return pipelines.map(attachToPipeline);
}

/** Quote the logs of the failed jobs one after another. The coverage of the jobs stays. */
const quoteFailures = Effect.fn(function* (
  { source, reader }: Scope,
  pipelines: Section<Pipeline>,
  head: string,
  latestStart: number,
) {
  /** Read the log of one job. */
  function readJobLog({ repositoryId, id }: Citation) {
    // The jobs were asked of the project that ran them, and it keeps their logs too.
    return reader.excerpt(source, {
      projectId: repositoryId,
      jobId: id,
    });
  }

  const failed = selectFailedJobs(pipelines.items, head);

  const excerpts = yield* readExcerpts(failed, readJobLog, latestStart);

  return replaceItems(pipelines, withExcerpts(pipelines.items, excerpts));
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
    first.change.head,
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
 * started pipelines two levels deep. It then looks at everything except the files again, also at
 * the started pipelines. If something moved, it discards the whole attempt and collects once more,
 * provided that at most 40 seconds passed. A part that moves again is `unavailable` with the reason
 * `changed`. Last it quotes the logs of at most five failed or timed out jobs, redacted. Jobs that
 * count in a current pipeline come first, then those of older pipelines, then replaced attempts.
 *
 * Missing evidence is recorded as the coverage of its part. A pipeline of another commit in the
 * list of the merge request stays without its jobs. A started pipeline is read whatever its commit
 * is, and `sha` names that commit. In a project that nobody permitted it stays visible at its trigger
 * job and is not asked for. The record has no reviews, discussions, checks or statuses.
 *
 * The pipelines, jobs and log excerpts of the source project reach the caller too. The author of the
 * merge request chooses that project, and Tessera checks the access of the caller for the target
 * alone. No route with GitLab is enabled yet. Whoever enables one must decide about this first.
 *
 * A rejected request or a refused target fails the whole call. So does a failed first read of the
 * merge request in either attempt, an access that Tessera withdraws, a refusal of GitLab at the
 * second read of the merge request, the end of the time for the work, an unsafe connection, and
 * another project behind the target or the source, with the reason `Changed`. A reader that was built
 * for another installation or provider fails it as `Misconfigured` before the token is read.
 *
 * Any later refusal of GitLab makes only its part incomplete, except in these cases. A failed read of
 * the newest version, at first or in the second look, leaves the files, the pipelines and every list
 * of jobs and trigger jobs unconfirmed. So does a second read of the merge request that fails but
 * does not end the call. A failed read of the target branch, at first or in the second look, leaves
 * the files unconfirmed. If the second look cannot read the jobs or the trigger jobs of a pipeline,
 * both lists stay unconfirmed. An unconfirmed part is never `complete`.
 *
 * It never sends a request that changes something, and nothing after a rate limit. A job that is
 * retried after the second look can still be missing, so ask again before a merge.
 * @param host Trusted configuration of the lookup.
 * @param reader Translation of the provider, built for the installation of the target.
 * @param request Caller and reference, which must name a merge request.
 * @param options Further projects whose pipelines may be read together with their jobs and logs,
 * whether the merge request lists the pipeline or a trigger job started it. They are trusted
 * configuration like the host and never come from a request, because the access of the caller is
 * checked for the target alone.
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
        instance: reader.instance,

        // GitLab sends its logs itself, so no other host may receive a request.
        downloadHosts: [],
        read,
      });
    },
  );
}
