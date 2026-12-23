import { isDeepStrictEqual } from "node:util";
import { Clock, Effect, Result, Schema as S } from "effect";
import { ReferenceRejected, RepositoryBinding } from "../core/repository.ts";
import {
  judgeChange,
  Revision,
  type GatePolicy,
  type GateReason,
  type GateResult,
} from "../evaluation/change-gate.ts";
import {
  ChangeInspection,
  collectEvidence,
  type ChangeReader,
  type Collection,
} from "./change-inspection.ts";
import {
  confirmRepository,
  readWithSaved,
  type RepositoryCaller,
  type RepositoryFailure,
  type RepositoryHost,
  type RepositoryReading,
  type RepositoryRefusal,
  type VerifiedRead,
} from "./repository-host.ts";

/** Supply a whole number that is not negative, such as a count or a time. */
const count = S.Int.check(S.isGreaterThanOrEqualTo(0));

/** Supply text containing at least one character other than whitespace. */
const text = S.String.check(S.isPattern(/\S/u));

/**
 * Keep a bounded wait for one head and its target branch, so that a restarted process can continue
 * it. It holds no requirements, because whoever can write the record could then choose them. For
 * the same reason a step compares its subject with the one that the stage awaits.
 */
export const ChangeObservation = S.Struct({
  /** Select version 1 of this record. */
  version: S.Literal(1),

  /** Record the verified target. Every step verifies it again. */
  saved: RepositoryBinding,

  /** Record the awaited commit. The wait ends when the change moves to another one. */
  head: Revision,

  /**
   * Record the awaited target branch, or null for a revision. The wait ends when the change names
   * another one.
   */
  targetBranch: S.NullOr(text),

  /** Record the end of the wait in milliseconds since the Unix epoch. */
  deadline: count,

  /** Count the finished polls, including those that got no inspection from the host. */
  polls: count,

  /** Record the earliest time of the next poll in milliseconds since the Unix epoch. */
  notBefore: count,

  /**
   * Record the newest inspection for display, or null while no poll got one. No step judges it. A
   * step whose poll gets a passing failure returns the earlier one, although the host confirmed
   * nothing in this step. Show it only after `releaseObservation`.
   */
  last: S.NullOr(ChangeInspection),
});

/** Receive a bounded wait for one head and its target branch. */
export type ChangeObservation = typeof ChangeObservation.Type;

/** Name what a stage waits for. It comes from the plan of the stage, never from the record. */
export type AwaitedSubject = {
  /** Name the configured repository. The directory fixes its installation and identifier. */
  readonly alias: string;

  /** Supply the number of the change, or null for a revision. */
  readonly change:
    /** The stage waits for this change. */
    | number
    /** The stage waits for a revision. */
    | null;

  /** Supply the awaited commit. */
  readonly head: string;

  /** Supply the awaited target branch, or null for a revision. */
  readonly targetBranch:
    /** The change must name this branch. */
    | string
    /** The stage waits for a revision. */
    | null;
};

/** Supply what a step relies on. Every field comes from trusted settings, never from the record. */
export type ObservationRules = {
  /** Supply the translation of the provider that serves the target. */
  readonly reader: ChangeReader;

  /** Supply the requirements that end the wait once they are judged. */
  readonly policy: GatePolicy;

  /** Supply what the stage waits for. A stored wait for anything else is refused. */
  readonly subject: AwaitedSubject;
};

/** Decode a stored wait, returning a schema failure for missing, malformed or extra fields. */
export const decodeChangeObservation = S.decodeUnknownResult(ChangeObservation, {
  onExcessProperty: "error",
});

/** Receive the wait after one more poll. */
export type ObservationStep = {
  /** Receive whether another poll can still change the result. */
  readonly state:
    /** The checks have not ended, and time is left. Store the observation and poll again. */
    | "waiting"
    /** The checks ended, or the change moved to another head or target branch. */
    | "settled"
    /** The deadline or the limit of polls was reached. */
    | "expired";

  /** Receive the wait to store before the next poll. It replaces the earlier one. */
  readonly observation: ChangeObservation;

  /** Receive the judgement of the inspection of this step. A stored inspection is never judged. */
  readonly result:
    /** The inspection was judged. */
    | GateResult
    /** The host gave this poll no inspection, or no poll was left. */
    | null;
};

/** Wait this many milliseconds after the first poll. Every further poll doubles the wait. */
const firstWait = 15_000;

/** Limit the usual wait between two polls to five minutes. */
const longestWait = 300_000;

/** Limit the polls of one wait. */
const pollLimit = 60;

/** Limit one sleep to a day, because a timer of the runtime cannot hold more than 24 days. */
const longestSleep = 86_400_000;

/** List the failures of a host that can pass on their own. */
const passingFailures = new Set<RepositoryFailure["reason"]>(["RateLimited", "Unavailable"]);

/**
 * List the findings that no later poll can remove, because the check has ended or the head itself
 * changes the workflow. A check of another workflow is not one, because the right run can still
 * start.
 */
const lastingFindings = new Set<GateReason["code"]>(["notSucceeded", "workflowChanged"]);

/** Decode a stored wait, or refuse it without repeating what it contains. */
function readObservation(stored: unknown): Result.Result<ChangeObservation, ReferenceRejected> {
  const observation = decodeChangeObservation(stored);

  if (Result.isFailure(observation)) {
    return Result.fail(
      new ReferenceRejected({
        reason: "Malformed",
      }),
    );
  }

  return Result.succeed(observation.success);
}

/** Name what a stored wait is about. */
function subjectOf({ saved, head, targetBranch }: ChangeObservation): AwaitedSubject {
  return {
    alias: saved.alias,
    change: saved.object?.number ?? null,
    head,
    targetBranch,
  };
}

/** Detect a stored wait for exactly the awaited subject. */
function hasSubject(observation: ChangeObservation, subject: AwaitedSubject) {
  return isDeepStrictEqual(subjectOf(observation), subject);
}

/** Detect a wait that permits no further poll. */
function isOver({ deadline, polls }: ChangeObservation, now: number) {
  return now >= deadline || polls >= pollLimit;
}

/** Sleep until a time. The loop reads the clock again, because a timer can end early. */
const sleepUntil = Effect.fn(function* (time: number) {
  let now = yield* Clock.currentTimeMillis;

  while (now < time) {
    yield* Effect.sleep(Math.min(time - now, longestSleep));

    now = yield* Clock.currentTimeMillis;
  }
});

/** Sleep until the next poll is due, or until the deadline. Without a poll left it returns. */
function sleepUntilDue({ polls, notBefore, deadline }: ChangeObservation): Effect.Effect<void> {
  if (polls >= pollLimit) {
    return Effect.void;
  }

  return sleepUntil(Math.min(notBefore, deadline));
}

/** Receive the judgement of one poll. */
type Judgement = {
  /** Receive the result, or null when nothing was inspected. */
  readonly result: ObservationStep["result"];

  /** State whether no later poll can change the result. */
  readonly isFinal: boolean;
};

/** Leave the wait open, because nothing was inspected. */
const openJudgement: Judgement = {
  result: null,
  isFinal: false,
};

/**
 * End the wait for a head or a target branch that the change no longer has. The new one was not
 * asked for.
 */
const otherCandidateJudgement: Judgement = {
  result: {
    status: "inconclusive",
    sha: null,
    reasons: [
      {
        code: "candidateUnresolved",
      },
    ],
    caveats: [],
  },
  isFinal: true,
};

/** Detect a finding that no later poll can remove. */
function isLasting({ code }: GateReason) {
  return lastingFindings.has(code);
}

/** Detect a result that no later poll can change. */
function isFinalResult({ status, reasons }: GateResult) {
  return status !== "inconclusive" || reasons.every(isLasting);
}

/**
 * Detect the awaited head with the awaited target branch. An inspection during which the branch
 * moved names none, so it never matches an awaited branch.
 */
function isAwaited({ head, targetBranch }: ChangeObservation, { candidate }: ChangeInspection) {
  return candidate.head === head && candidate.targetBranch === targetBranch;
}

/** Judge the inspection of a poll. It compares the candidate first, even for a green one. */
function judgePoll(
  policy: GatePolicy,
  observation: ChangeObservation,
  { inspection }: Poll,
): Judgement {
  if (!inspection) {
    return openJudgement;
  }

  if (!isAwaited(observation, inspection)) {
    return otherCandidateJudgement;
  }

  const result = judgeChange(inspection, policy);

  return {
    result,
    isFinal: isFinalResult(result),
  };
}

/** Name the state after a poll. A final result settles the wait even after the deadline. */
function stateOf(isFinal: boolean, hasEnded: boolean): ObservationStep["state"] {
  if (isFinal) {
    return "settled";
  }

  return hasEnded ? "expired" : "waiting";
}

/** End a wait that has no poll left. Nothing was inspected, so there is no result. */
function expiredStep(observation: ChangeObservation): ObservationStep {
  return {
    state: "expired",
    observation,
    result: null,
  };
}

/** Receive what one poll got from the host. */
type Poll = {
  /** Receive the inspection, or null when the host gave none. */
  readonly inspection: ChangeObservation["last"];

  /** Receive the wait in seconds that the host asked for, or null when it named none. */
  readonly retryAfterSeconds: Collection["retryAfterSeconds"];
};

/** Take the evidence of a poll without the verified identities. */
function pollOf({ value }: RepositoryReading<Collection>): Poll {
  return value;
}

/** Turn a failure that can pass into a poll without an inspection. Any other one stays. */
function acceptPassingFailure(failure: RepositoryFailure): Effect.Effect<Poll, RepositoryFailure> {
  if (!passingFailures.has(failure.reason)) {
    return Effect.fail(failure);
  }

  return Effect.succeed({
    inspection: null,
    retryAfterSeconds: failure.retryAfterSeconds ?? null,
  });
}

/** Verify the saved target and inspect it. A target without a change is inspected by the head. */
function inspectSaved(
  host: RepositoryHost,
  reader: ChangeReader,
  { saved, head }: ChangeObservation,
  caller: RepositoryCaller,
): Effect.Effect<Poll, RepositoryRefusal> {
  const revision = saved.object ? undefined : head;

  /** Collect the evidence while the credential is available. */
  function read(verified: VerifiedRead) {
    return collectEvidence(verified, reader, revision);
  }

  return readWithSaved(host, saved, caller, {
    provider: reader.provider,
    downloadHosts: reader.logHosts,
    read,
  }).pipe(Effect.map(pollOf), Effect.catchTag("RepositoryFailure", acceptPassingFailure));
}

/** Choose the time of the next poll. The host can delay it, but never beyond the deadline. */
function nextPollTime(
  { deadline, polls }: ChangeObservation,
  { retryAfterSeconds }: Poll,
  now: number,
) {
  const usualWait = Math.min(firstWait * 2 ** polls, longestWait);

  const requestedWait = (retryAfterSeconds ?? 0) * 1000;

  return Math.min(now + Math.max(usualWait, requestedWait), deadline);
}

/** Count a finished poll. Without an inspection the earlier one stays. */
function recordPoll(observation: ChangeObservation, poll: Poll, now: number): ChangeObservation {
  return {
    ...observation,
    polls: observation.polls + 1,
    notBefore: nextPollTime(observation, poll, now),
    last: poll.inspection ?? observation.last,
  };
}

/** Record a finished poll and judge what it got. Only such a live inspection can pass. */
function finishPoll(
  policy: GatePolicy,
  earlier: ChangeObservation,
  poll: Poll,
  now: number,
): ObservationStep {
  const observation = recordPoll(earlier, poll, now);

  const { result, isFinal } = judgePoll(policy, observation, poll);

  return {
    state: stateOf(isFinal, isOver(observation, now)),
    observation,
    result,
  };
}

/** Verify the target of a stored wait and return the wait unchanged. */
const confirmObservation = Effect.fn(function* (
  host: RepositoryHost,
  observation: ChangeObservation,
  caller: RepositoryCaller,
) {
  yield* confirmRepository(host, observation.saved, caller);

  return observation;
});

/**
 * Continue a stored wait by one poll. It sleeps until the poll is due, but never beyond the
 * deadline, and holds no credential meanwhile. Then it verifies the saved target, inspects it and
 * judges the result for the awaited head and target branch. A rate limit or an outage of the host
 * counts as a poll without a result, and the next poll respects the wait that the host asks for.
 * Missing evidence keeps the wait open and never passes. A step that starts at the deadline or
 * after 60 polls only verifies the target and expires without a result. It never judges the stored
 * inspection. Any other refusal fails the call and contains nothing of the stored evidence. It
 * never sends a request that changes something. A stored wait for another subject than the awaited
 * one is refused before the sleep and without a request.
 *
 * A step whose poll gets a rate limit or an outage returns the earlier `last`, although the host
 * confirmed nothing in this step. A caller shows `last` only after `releaseObservation`.
 * @param host Trusted configuration of the lookup.
 * @param rules Trusted reader, requirements and subject. The stored wait cannot replace them.
 * @param stored Untrusted form of a wait. A malformed one is refused before a request.
 * @param caller Identity, project and access of the caller, which are checked again.
 * @returns The state, the result and the wait that the caller stores in place of the earlier one.
 */
export function observeChange(
  host: RepositoryHost,
  rules: ObservationRules,
  stored: unknown,
  caller: RepositoryCaller,
): Effect.Effect<ObservationStep, RepositoryRefusal> {
  const { reader, policy, subject } = rules;

  return Effect.gen(
    /** Decode and compare first, then sleep, and contact the host only when the step is due. */
    function* takeStep() {
      const observation = yield* Effect.fromResult(readObservation(stored));

      // Otherwise a rewritten record could pass with the green checks of another candidate.
      if (!hasSubject(observation, subject)) {
        return yield* Effect.fail(
          new ReferenceRejected({
            reason: "Conflict",
          }),
        );
      }

      yield* sleepUntilDue(observation);

      const due = yield* Clock.currentTimeMillis;

      if (isOver(observation, due)) {
        const confirmed = yield* confirmObservation(host, observation, caller);

        return expiredStep(confirmed);
      }

      const poll = yield* inspectSaved(host, reader, observation, caller);

      const now = yield* Clock.currentTimeMillis;

      return finishPoll(policy, observation, poll, now);
    },
  );
}

/**
 * Return a stored wait only to a caller who may still read its target. It checks the project and
 * the current access, then reads the identities of the target from the host again. It inspects
 * nothing. A withdrawn right or a changed target is refused without any stored evidence. It never
 * sends a request that changes something. It does not compare the subject of the wait, so a caller
 * must not treat a released record as a judgement.
 * @param host Trusted configuration of the lookup.
 * @param stored Untrusted form of a wait. A malformed one is refused before a request.
 * @param caller Identity, project and access of the caller, which are checked again.
 * @returns The stored wait without a change.
 */
export function releaseObservation(
  host: RepositoryHost,
  stored: unknown,
  caller: RepositoryCaller,
): Effect.Effect<ChangeObservation, RepositoryRefusal> {
  return Effect.gen(
    /** Decode the wait before the host is contacted. */
    function* releaseVerified() {
      const observation = yield* Effect.fromResult(readObservation(stored));

      return yield* confirmObservation(host, observation, caller);
    },
  );
}
