import { Clock, Effect } from "effect";
import type { PlacedBelow } from "./opencode-placement.ts";
import type { RunningJob, WorkReader } from "./opencode-work.ts";
import { type Answer, keepDenial, uncertain } from "./operations.ts";
import type { RuntimeFailure } from "./runtime.ts";

/** Bound the passes over the work of one session. */
export const stopPasses = 5;

/** Give OpenCode time to deliver results before the next pass, in milliseconds. */
export const stopPause = 250;

/** Bound the requests of one phase that are under way at once. */
export const stopConcurrency = 16;

/** Begin no further request of a phase after this time, in milliseconds. */
export const stopRequestTime = 15_000;

/**
 * Begin no further pass after this time, in milliseconds. A begun pass runs to its end, which takes
 * at most two and a half minutes: 15 seconds for the jobs, 45 for the search, 15 for the activity,
 * 30 for each of the first two phases and 15 for the prompted session.
 */
export const stopDeadline = 120_000;

/** The running jobs that a stop can read. */
export type ReadableJobs = {
  /** Hold each readable job, in the order of the list. */
  readonly jobs: readonly RunningJob[];

  /** Tell whether every entry of the list was readable. Otherwise work can hide. */
  readonly complete: boolean;
};

/** Read what still runs and ask OpenCode to stop it. Every request needs access. */
export type WorkStopper = Pick<
  WorkReader,
  /** Read the IDs of all active sessions. */
  "active"
> & {
  /** List the readable jobs of a session and of all sessions below it, and tell of any other. */
  readonly jobs: (session: string) => Effect.Effect<ReadableJobs, RuntimeFailure>;

  /** Place every session below a session that can be placed, and tell whether some cannot. */
  readonly placed: (session: string) => Effect.Effect<PlacedBelow, RuntimeFailure>;

  /** Ask OpenCode to cancel a job. An accepted request does not prove the end of its process. */
  readonly cancelJob: (job: string) => Effect.Effect<void, RuntimeFailure>;

  /** Interrupt a session and tell whether it was working. */
  readonly interrupt: (session: string) => Effect.Effect<boolean, RuntimeFailure>;
};

/** What the passes so far have learned. */
type Progress = {
  /** Identify the session that Tessera prompted. */
  readonly parent: string;

  /**
   * Hold the IDs of the recorded children of the attempt and of all sessions that OpenCode placed
   * below the parent during this call, in the order in which they became known. No other session
   * belongs to the attempt for certain.
   */
  readonly descendants: ReadonlySet<string>;

  /** Tell whether OpenCode accepted some request. */
  readonly accepted: boolean;

  /** Hold the IDs of the jobs whose cancellation lost its answer. */
  readonly lostCancellations: ReadonlySet<string>;

  /** Hold the IDs of the sessions whose interrupt lost its answer. A job can have the same ID. */
  readonly lostInterrupts: ReadonlySet<string>;
};

/** What became of one target of a pass. A lost request may still have stopped it. */
type Reply = Answer<
  /** OpenCode stops the work. */
  | "accepted"
  /** OpenCode found nothing to stop. */
  | "idle"
  /** The time of the phase had passed, so no request was sent. A later pass may send it. */
  | "not asked"
>;

/** What became of the targets of one pass. */
type Replies = {
  /** Hold the reply for each job by its ID. */
  readonly cancellations: ReadonlyMap<string, Reply>;

  /** Hold the reply for each session by its ID. */
  readonly interrupts: ReadonlyMap<string, Reply>;
};

/** What OpenCode says at the start of a pass, together with the progress so far. */
type Activity = Progress & {
  /** Hold the running jobs of the parent and of all sessions below it. Some can be left out. */
  readonly jobs: Answer<ReadableJobs>;

  /** Hold the sessions placed below the parent. An answer that leaves some out is still one. */
  readonly below: Answer<PlacedBelow>;

  /** Hold the IDs of all active sessions, also of those that do not belong to the parent. */
  readonly active: Answer<ReadonlySet<string>>;
};

/** Send one request and go on without its answer if that is lost. Every request goes this way. */
function ask<Value>(
  request: Effect.Effect<Value, RuntimeFailure>,
): Effect.Effect<Answer<Value>, RuntimeFailure> {
  return request.pipe(Effect.catch(keepDenial));
}

/** Name each session below the parent once, at its first place. */
function descendantsOf(parent: string, sessions: readonly string[]): ReadonlySet<string> {
  const descendants = new Set(sessions);

  // The parent has to be interrupted last, so it must not appear among the others.
  descendants.delete(parent);

  return descendants;
}

/** Begin with the recorded children and without an accepted or a lost request. */
function firstProgress(parent: string, saved: readonly string[]): Progress {
  return {
    parent,
    descendants: descendantsOf(parent, saved),
    accepted: false,
    lostCancellations: new Set(),
    lostInterrupts: new Set(),
  };
}

/** List the readable jobs. A lost answer names none. */
function knownJobs(jobs: Activity["jobs"]): readonly RunningJob[] {
  return jobs === "lost" ? [] : jobs.jobs;
}

/** List the sessions below the parent. A lost answer names none. */
function placedSessions(below: Activity["below"]): readonly string[] {
  return below === "lost" ? [] : [...below.sessions.keys()];
}

/** Tell whether an answer leaves nothing out. A lost answer does not show it. */
function isComplete(
  answer:
    /** The running jobs. */
    | Activity["jobs"]
    /** The sessions below the parent. */
    | Activity["below"],
) {
  return answer !== "lost" && answer.complete;
}

/** Add the placed sessions of one pass to the known descendants. A lost answer removes none. */
function rememberDescendants({ parent, descendants }: Progress, below: Activity["below"]) {
  return descendantsOf(parent, [...descendants, ...placedSessions(below)]);
}

/** Read what still runs and remember every session that OpenCode places below the parent. */
const readActivity = Effect.fn(function* (stopper: WorkStopper, progress: Progress) {
  const jobs = yield* ask(stopper.jobs(progress.parent));

  const below = yield* ask(stopper.placed(progress.parent));

  // Read last, so that a session that wakes up during the earlier reads cannot look quiet.
  const active = yield* ask(stopper.active);

  return {
    ...progress,
    descendants: rememberDescendants(progress, below),
    jobs,
    below,
    active,
  };
});

/** Tell whether a session may work. Without an answer every session has to count as active. */
function mayWork(active: Activity["active"], session: string) {
  return active === "lost" || active.has(session);
}

/** List the descendants that may work, the last remembered first. */
function workingDescendants({ descendants, active }: Activity) {
  /** Tell whether a descendant may work. */
  function isWorking(session: string) {
    return mayWork(active, session);
  }

  return [...descendants].filter(isWorking).toReversed();
}

/** Tell whether neither the parent nor a descendant works. */
function isAtRest(activity: Activity) {
  const { parent, active } = activity;

  return !mayWork(active, parent) && workingDescendants(activity).length === 0;
}

/** Tell whether no answer to a request arrived. */
function isLost(answer: unknown) {
  return answer === "lost";
}

/** List the answers to the three reads of a pass. */
function readsOf({ jobs, below, active }: Activity): readonly unknown[] {
  return [jobs, below, active];
}

/** Tell whether every read was answered in full and shows neither a job nor a working session. */
function isQuiet(activity: Activity) {
  const { jobs, below } = activity;

  // A lost answer can hide work, so it never proves that nothing runs.
  if (readsOf(activity).some(isLost)) {
    return false;
  }

  // Nothing else reveals an unreadable job. An active session without a place looks like one of
  // other work.
  const isAllKnown = isComplete(jobs) && isComplete(below);

  if (!isAllKnown) {
    return false;
  }

  // Every listed job counts, also one that gets no request because its session has no place.
  return knownJobs(jobs).length === 0 && isAtRest(activity);
}

/** Tell whether a job has to be cancelled. A job of an unknown kind may still do something. */
function isCancellable({ kind }: RunningJob) {
  // The cancellation of a child wakes it and its parent again, so a child is interrupted.
  return kind !== "child";
}

/** Tell whether a job belongs to the parent, to a recorded child or to a session placed below. */
function isPlacedJob({ parent, descendants }: Activity, { session }: RunningJob) {
  return session === parent || descendants.has(session);
}

/** List the running jobs that have to be cancelled. Any other job could belong to other work. */
function cancellableJobs(activity: Activity) {
  /** Tell whether a job is known to belong to the attempt. */
  function isPlaced(job: RunningJob) {
    return isPlacedJob(activity, job);
  }

  return knownJobs(activity.jobs).filter(isCancellable).filter(isPlaced);
}

/** Count every answered cancellation as accepted, because its answer says nothing more. */
function readCancellation(): Reply {
  return "accepted";
}

/** Count an interrupt as accepted only if the session was working. */
function readInterrupt(wasWorking: boolean): Reply {
  return wasWorking ? "accepted" : "idle";
}

/** Cancel one job. */
function cancelJob(stopper: WorkStopper, job: string) {
  return ask(stopper.cancelJob(job).pipe(Effect.map(readCancellation)));
}

/** Interrupt one session. */
function interruptSession(stopper: WorkStopper, session: string) {
  return ask(stopper.interrupt(session).pipe(Effect.map(readInterrupt)));
}

/** Return the ID of a job. */
function jobId({ id }: RunningJob) {
  return id;
}

/** Name each target once, except those whose earlier request lost its answer. */
function withoutLost(targets: readonly string[], lost: ReadonlySet<string>): ReadonlySet<string> {
  const open = new Set(targets);

  // The effect of a lost request is unknown, so only a new call may repeat it.
  // An answered one may go out again, because a late result can wake a session after it.
  for (const target of lost) {
    open.delete(target);
  }

  return open;
}

/** Name the jobs that this pass cancels. */
function jobsToCancel(activity: Activity) {
  return withoutLost(cancellableJobs(activity).map(jobId), activity.lostCancellations);
}

/** Name the descendants that this pass interrupts, in their order. */
function descendantsToInterrupt(activity: Activity) {
  return withoutLost(workingDescendants(activity), activity.lostInterrupts);
}

/**
 * Tell whether a time has passed since a moment.
 * @param since The moment, in milliseconds since the epoch.
 * @param time The time that has to pass, in milliseconds.
 * @returns True from the moment at which exactly this time has passed.
 */
const hasPassed = Effect.fn(function* (since: number, time: number) {
  const now = yield* Clock.currentTimeMillis;

  return now - since >= time;
});

/**
 * Carry out one phase: ask for the end of each target in the given order, a bounded number at once.
 * It ends after every request that it began, and keeps what became of each target under its ID.
 */
const askTargets = Effect.fn(function* (
  targets: ReadonlySet<string>,
  request: (target: string) => Effect.Effect<Reply, RuntimeFailure>,
) {
  const begin = yield* Clock.currentTimeMillis;

  /** Ask for the end of one target, unless the time of the phase has passed. */
  const askInTime = Effect.fn(function* (target: string) {
    // Requests that hang must not keep the phases after this one waiting without a bound.
    const isOver = yield* hasPassed(begin, stopRequestTime);

    const reply: Reply = isOver ? "not asked" : yield* request(target);

    const entry: readonly [string, Reply] = [target, reply];

    return entry;
  });

  const entries = yield* Effect.forEach(targets, askInTime, {
    concurrency: stopConcurrency,
  });

  return new Map(entries);
});

/** Interrupt the prompted session, however long the phases before it took. */
const interruptParent = Effect.fn(function* (
  stopper: WorkStopper,
  { parent, lostInterrupts }: Activity,
) {
  const replies = new Map<string, Reply>();

  if (!lostInterrupts.has(parent)) {
    replies.set(parent, yield* interruptSession(stopper, parent));
  }

  return replies;
});

/** Ask in three phases for the end of everything that runs. Each one waits for the one before. */
const requestStop = Effect.fn(function* (stopper: WorkStopper, activity: Activity) {
  /** Cancel one job through the service of this call. */
  function cancelTarget(job: string) {
    return cancelJob(stopper, job);
  }

  /** Interrupt one descendant through the service of this call. */
  function interruptTarget(session: string) {
    return interruptSession(stopper, session);
  }

  const cancellations = yield* askTargets(jobsToCancel(activity), cancelTarget);

  const descendantReplies = yield* askTargets(descendantsToInterrupt(activity), interruptTarget);

  // The other requests can wake a parent that was idle, so it comes last, even if it rests.
  const parentReplies = yield* interruptParent(stopper, activity);

  return {
    cancellations,
    interrupts: new Map([...descendantReplies, ...parentReplies]),
  };
});

/** List what became of all targets of a pass. */
function repliesOf({ cancellations, interrupts }: Replies): readonly Reply[] {
  return [...cancellations.values(), ...interrupts.values()];
}

/** Tell whether a request was sent for a target. */
function wasAsked(reply: Reply) {
  return reply !== "not asked";
}

/** List what became of the requests that a pass sent. */
function sentReplies(replies: Replies) {
  return repliesOf(replies).filter(wasAsked);
}

/** Tell whether OpenCode answered nothing during a pass, neither a read nor a sent request. */
function isSilent(activity: Activity, replies: Replies) {
  return [...readsOf(activity), ...sentReplies(replies)].every(isLost);
}

/** Add the targets whose request lost its answer in this pass to those of the earlier passes. */
function rememberLost(known: ReadonlySet<string>, replies: ReadonlyMap<string, Reply>) {
  const lost = new Set(known);

  for (const [target, reply] of replies) {
    if (isLost(reply)) {
      lost.add(target);
    }
  }

  return lost;
}

/** Keep what is known and add which requests of this pass were accepted or lost their answer. */
function nextProgress(
  { parent, descendants, accepted, lostCancellations, lostInterrupts }: Activity,
  replies: Replies,
): Progress {
  return {
    parent,
    descendants,
    accepted: accepted || repliesOf(replies).includes("accepted"),
    lostCancellations: rememberLost(lostCancellations, replies.cancellations),
    lostInterrupts: rememberLost(lostInterrupts, replies.interrupts),
  };
}

/** Report the request only if OpenCode accepted one. Otherwise the work ended by itself. */
function concludeStop({ accepted }: Progress): Effect.Effect<"requested", RuntimeFailure> {
  return accepted ? Effect.succeed("requested") : Effect.fail(uncertain);
}

/**
 * Ask OpenCode to stop a session together with all of its background work. A request whose answer
 * was lost is not sent again during this call. An answered one is, if a later read shows the work.
 * Only the session itself, the recorded children of its attempt and the sessions that OpenCode
 * places below it get requests, also those in another directory. A job of any other session gets
 * none, and no pass that finds one confirms the stop. The same holds for a job that cannot be read
 * and for a session below that is neither placed nor recorded: it gets no request, while all others
 * still get theirs.
 *
 * Each pass sends its requests in three phases: the jobs, the working sessions below, and the
 * session itself. A phase begins after every request of the one before has ended. In each of the
 * first two at most `stopConcurrency` requests are under way at once. After `stopRequestTime` such
 * a phase begins no further request, and a later pass goes on with the rest. The session itself
 * gets its request in every pass, unless an earlier one lost its answer.
 *
 * A begun pass runs to its end, however long it takes. No further pass begins after `stopDeadline`
 * has passed since the begin of the call. Each pass places the sessions before it sends a request,
 * and that walk has a time of its own. A walk that leaves something out keeps its own pass from
 * confirming the stop. A later pass whose walk is complete can still confirm it.
 * @param stopper Reads what still runs and sends the requests.
 * @param session The session that Tessera prompted.
 * @param saved The sessions that the attempt has recorded. They count as placed from the first
 * pass, even if no walk names them. The prompted session may be among them and still comes last.
 * @returns The confirmation that a request was accepted and nothing is active any more. It does
 * not prove the end of a process. The outcome is unknown if OpenCode accepted no request before
 * everything was at rest, if a pass gets no answer at all, if the last pass still does not confirm
 * the stop, or if the time for a further pass is over. A denial ends the call at once, gives up the
 * requests under way and stays as it is.
 */
export function stopWork(
  stopper: WorkStopper,
  session: string,
  saved: readonly string[],
): Effect.Effect<"requested", RuntimeFailure> {
  return Effect.gen(
    /** Look again after each pass, because a late result can wake a stopped session. */
    function* stopInPasses() {
      const begin = yield* Clock.currentTimeMillis;

      let progress = firstProgress(session, saved);

      for (let pass = 1; pass <= stopPasses; pass += 1) {
        const activity: Activity = yield* readActivity(stopper, progress);

        if (isQuiet(activity)) {
          return yield* concludeStop(progress);
        }

        const replies: Replies = yield* requestStop(stopper, activity);

        // A service that answers nothing at all would only hold up the caller.
        if (isSilent(activity, replies)) {
          return yield* uncertain;
        }

        progress = nextProgress(activity, replies);

        // Nobody looks again after the last pass, so a pause would only delay the answer.
        if (pass < stopPasses) {
          yield* Effect.sleep(stopPause);
        }

        // Only the begin of a pass is bounded, so that no pass ends before the prompted session.
        if (yield* hasPassed(begin, stopDeadline)) {
          return yield* uncertain;
        }
      }

      return yield* uncertain;
    },
  );
}
