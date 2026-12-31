import { Effect } from "effect";
import type { PlacedBelow } from "./opencode-placement.ts";
import type { RunningJob, WorkReader } from "./opencode-work.ts";
import { uncertain } from "./operations.ts";
import type { RuntimeFailure } from "./runtime.ts";

/** Bound the passes over the work of one session. */
export const stopPasses = 5;

/** Give OpenCode time to deliver results before the next pass, in milliseconds. */
export const stopPause = 250;

/** Bound all passes together, because a walk through many sessions can take many requests. */
export const stopDeadline = "2 minutes";

/** Read what still runs and ask OpenCode to stop it. Every request needs access. */
export type WorkStopper = Pick<
  WorkReader,
  /** List the running jobs of a session and of all sessions below it. */
  | "jobs"
  /** Read the IDs of all active sessions. */
  | "active"
> & {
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
   * Hold the IDs of all sessions that OpenCode placed below the parent during this call, in the
   * order in which they became known. No other session belongs to the attempt for certain.
   */
  readonly descendants: ReadonlySet<string>;

  /** Tell whether OpenCode accepted some request. */
  readonly accepted: boolean;

  /** Hold the IDs of the jobs whose cancellation lost its answer. */
  readonly lostCancellations: ReadonlySet<string>;

  /** Hold the IDs of the sessions whose interrupt lost its answer. A job can have the same ID. */
  readonly lostInterrupts: ReadonlySet<string>;
};

/** The answer to a request, or the fact that none arrived. */
type Answer<Value> =
  /** OpenCode answered with this value. */
  | Value
  /** The request failed, but it may have had its effect all the same. */
  | "lost";

/** What became of one request to stop something. */
type Reply = Answer<
  /** OpenCode stops the work. */
  | "accepted"
  /** OpenCode found nothing to stop. */
  | "idle"
>;

/** What became of the requests of one pass. */
type Replies = {
  /** Hold the reply to each cancellation by the ID of its job. */
  readonly cancellations: ReadonlyMap<string, Reply>;

  /** Hold the reply to each interrupt by the ID of its session. */
  readonly interrupts: ReadonlyMap<string, Reply>;
};

/** What OpenCode says at the start of a pass, together with the progress so far. */
type Activity = Progress & {
  /** List the running jobs below the parent. */
  readonly jobs: Answer<readonly RunningJob[]>;

  /** Hold the sessions placed below the parent. An answer that leaves some out is still one. */
  readonly below: Answer<PlacedBelow>;

  /** Hold the IDs of all active sessions, also of those that do not belong to the parent. */
  readonly active: Answer<ReadonlySet<string>>;
};

/** Keep a denial as a failure, because it ends the call. Any other failure loses one answer. */
function keepDenial(failure: RuntimeFailure): Effect.Effect<"lost", RuntimeFailure> {
  return failure.reason === "Denied" ? Effect.fail(failure) : Effect.succeed("lost");
}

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

/** Begin without a known descendant and without an accepted or a lost request. */
function firstProgress(parent: string): Progress {
  return {
    parent,
    descendants: new Set(),
    accepted: false,
    lostCancellations: new Set(),
    lostInterrupts: new Set(),
  };
}

/** List the running jobs. A lost answer names none. */
function knownJobs(jobs: Activity["jobs"]): readonly RunningJob[] {
  return jobs === "lost" ? [] : jobs;
}

/** List the sessions below the parent. A lost answer names none. */
function placedSessions(below: Activity["below"]): readonly string[] {
  return below === "lost" ? [] : [...below.sessions.keys()];
}

/** Tell whether every session below the parent has a place. A lost answer does not show it. */
function isFullyPlaced(below: Activity["below"]) {
  return below !== "lost" && below.complete;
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
  // A lost answer can hide work, so it never proves that nothing runs.
  if (readsOf(activity).some(isLost)) {
    return false;
  }

  // An active session without a place looks like one of other work, so nothing else reveals it.
  if (!isFullyPlaced(activity.below)) {
    return false;
  }

  // Every listed job counts, also one that gets no request because its session has no place.
  return knownJobs(activity.jobs).length === 0 && isAtRest(activity);
}

/** Tell whether a job has to be cancelled. A job of an unknown kind may still do something. */
function isCancellable({ kind }: RunningJob) {
  // The cancellation of a child wakes it and its parent again, so a child is interrupted.
  return kind !== "child";
}

/** Tell whether a job belongs to the parent or to a session with a place below it. */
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

/** Name the sessions that this pass interrupts, in their order. */
function sessionsToInterrupt(activity: Activity) {
  // The other requests can wake a parent that was idle, so it comes last, even if it rests.
  return withoutLost([...workingDescendants(activity), activity.parent], activity.lostInterrupts);
}

/** Ask once for the end of everything that runs and keep each reply under the ID of its target. */
const requestStop = Effect.fn(function* (stopper: WorkStopper, activity: Activity) {
  const cancellations = new Map<string, Reply>();

  for (const job of jobsToCancel(activity)) {
    cancellations.set(job, yield* cancelJob(stopper, job));
  }

  const interrupts = new Map<string, Reply>();

  for (const session of sessionsToInterrupt(activity)) {
    interrupts.set(session, yield* interruptSession(stopper, session));
  }

  return {
    cancellations,
    interrupts,
  };
});

/** List the replies to all requests of a pass. */
function repliesOf({ cancellations, interrupts }: Replies): readonly Reply[] {
  return [...cancellations.values(), ...interrupts.values()];
}

/** Tell whether OpenCode answered nothing during a pass, neither a read nor a request. */
function isSilent(activity: Activity, replies: Replies) {
  return [...readsOf(activity), ...repliesOf(replies)].every(isLost);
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

/** Leave the outcome open, because a request sent before the deadline can still take effect. */
function endAtDeadline() {
  return Effect.fail(uncertain);
}

/**
 * Ask OpenCode to stop a session together with all of its background work. A request whose answer
 * was lost is not sent again during this call. An answered one is, if a later read shows the work.
 * Only the session itself and the sessions that OpenCode places below it get requests, also those
 * in another directory. A job of any other session gets none, and it keeps the call from confirming
 * the stop. So does a session below that cannot be placed: it gets no request, while all placed
 * ones still get theirs.
 *
 * All passes share one deadline. Each pass places the sessions before it sends a request, so a
 * deadline that expires during the first walk has sent nothing that stops work.
 * @param stopper Reads what still runs and sends the requests.
 * @param session The session that Tessera prompted.
 * @returns The confirmation that a request was accepted and nothing is active any more. It does
 * not prove the end of a process. Work that goes on after the last pass is an unknown outcome,
 * and so are a pass without any answer and a call over its deadline. A denial ends the call at once
 * and stays as it is.
 */
export function stopWork(
  stopper: WorkStopper,
  session: string,
): Effect.Effect<"requested", RuntimeFailure> {
  return Effect.gen(
    /** Look again after each pass, because a late result can wake a stopped session. */
    function* stopInPasses() {
      let progress = firstProgress(session);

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
      }

      return yield* uncertain;
    },
  ).pipe(
    Effect.timeoutOrElse({
      duration: stopDeadline,
      orElse: endAtDeadline,
    }),
  );
}
