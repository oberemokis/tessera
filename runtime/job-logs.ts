import { Clock, Effect, Result } from "effect";
import type { Citation, Excerpt, Job, Section } from "./change-inspection.ts";
import { failedExtent, recordFailure, replaceItems, unanswered, type Extent } from "./coverage.ts";
import type { ReadRefusal } from "./repository-host.ts";

/** Limit the logs of one inspection, so that many failed jobs cannot hold it open. */
export const logLimit = 5;

/**
 * Start no log later than this many milliseconds after the start of the collection. A log takes two
 * requests at GitHub and one at GitLab, each of at most 30 seconds. The last one therefore ends
 * before the deadline of the whole work, which would discard the lists that are already read.
 */
export const logStartLimit = 50_000;

/**
 * Detect work whose conclusion proves a problem. Every other conclusion only fails to prove a
 * success. It judges the conclusion alone. The selection of the logs and the gate both use it, so a
 * wider selection of logs needs a condition of its own.
 * @param work Check, or job of a workflow run or of a pipeline.
 * @returns Whether the work failed or used up its time.
 */
export function hasFailed({ conclusion }: Pick<Job, "conclusion">) {
  return conclusion === "failure" || conclusion === "timedOut";
}

/** Describe a log that could not be read, without any text. */
function unreadExcerpt(extent: Extent): Excerpt {
  return {
    ...extent,
    text: "",
  };
}

/**
 * Read one log if enough time is left. A failure of the host becomes an empty excerpt.
 * @param read Read of the log, which sends nothing before it runs.
 * @param latestStart Latest start of a log in milliseconds since the Unix epoch.
 * @returns The excerpt, whose coverage states why its text is empty or cut.
 */
const readLog = Effect.fn(function* (
  read: Effect.Effect<Excerpt, ReadRefusal>,
  latestStart: number,
) {
  const now = yield* Clock.currentTimeMillis;

  if (now > latestStart) {
    return unreadExcerpt(unanswered);
  }

  const answer = yield* recordFailure(read);

  return Result.isSuccess(answer) ? answer.success : unreadExcerpt(failedExtent(answer.failure));
});

/** Receive a job of a workflow run or of a pipeline, as far as its log concerns it. */
type LoggedJob = Pick<
  Job,
  /** Receive the source of the job, which identifies its log. */
  | "citation"
  /** Receive the quoted part of its log. It is absent for a job whose log was not selected. */
  | "excerpt"
>;

/**
 * Read the logs of selected jobs one after another.
 * @param jobs Selected jobs in the order of the reads.
 * @param read Read of one log by the citation of its job. It sends nothing before it runs.
 * @param latestStart Latest start of a log in milliseconds since the Unix epoch.
 * @returns One excerpt for every selected job by the identifier of the job. The coverage of an
 * excerpt states why its text is empty or cut.
 */
export const readExcerpts = Effect.fn(function* (
  jobs: readonly LoggedJob[],
  read: (citation: Citation) => Effect.Effect<Excerpt, ReadRefusal>,
  latestStart: number,
) {
  const excerpts = new Map<string, Excerpt>();

  for (const { citation } of jobs) {
    const excerpt = yield* readLog(read(citation), latestStart);

    excerpts.set(citation.id, excerpt);
  }

  return excerpts;
});

/** Add the excerpts to a list of jobs. */
function withExcerpts<T extends LoggedJob>(
  jobs: readonly T[],
  excerpts: ReadonlyMap<string, Excerpt>,
): readonly T[] {
  /** Add the excerpt of one job, if its log was selected. */
  function attach(job: T): T {
    const excerpt = excerpts.get(job.citation.id);

    if (!excerpt) {
      return job;
    }

    return {
      ...job,
      excerpt,
    };
  }

  return jobs.map(attach);
}

/**
 * Add the excerpts to their jobs.
 * @param jobs Part with the jobs, whose coverage stays.
 * @param excerpts Excerpts by the identifier of the job.
 * @returns The same part, in which every job without an excerpt stays as it is.
 */
export function attachExcerpts<T extends LoggedJob>(
  jobs: Section<T>,
  excerpts: ReadonlyMap<string, Excerpt>,
): Section<T> {
  return replaceItems(jobs, withExcerpts(jobs.items, excerpts));
}
