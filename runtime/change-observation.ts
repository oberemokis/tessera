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
  confirmSavedAccess,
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
 * it. It holds no requirements and no limits, because whoever can write the record could then
 * choose them. For the same reason a step compares its subject with the one that the stage awaits,
 * and limits both of its times.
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

  /**
   * Record the end of the wait in milliseconds since the Unix epoch. Every step brings a time
   * beyond the wait limit of its rules down to that limit.
   */
  deadline: count,

  /** Count the finished polls, including those that got no inspection from the host. */
  polls: count,

  /**
   * Count the requests of all finished polls, including those that got no inspection. A record
   * without this count has sent none.
   */
  calls: S.optionalKey(count),

  /**
   * Record the earliest time of the next poll in milliseconds since the Unix epoch. Every step
   * limits it like the deadline.
   */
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

  /**
   * Limit in milliseconds how far the stored times can lie ahead of a step. It is a whole number,
   * because the record holds whole times.
   */
  readonly waitLimit: number;

  /** Limit the requests of all polls of the wait together, including their verifications. */
  readonly callLimit: number;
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
    /** The deadline, the limit of polls or the limit of requests was reached. */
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
 * List the findings that waiting does not remove. The check has ended, the head itself changes the
 * workflow, or two commits of the candidate contain different versions of it. Only another commit
 * could make the versions equal, and the wait is not for one. A check of another workflow is not
 * listed, because the right run can still start, and neither is an unknown origin of a run, because
 * a later poll can read it.
 */
const lastingFindings = new Set<GateReason["code"]>([
  "notSucceeded",
  "workflowChanged",
  "workflowDiffers",
]);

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

/**
 * Bring both stored times down to the wait limit, counted from now. An altered record could
 * otherwise let a step sleep or keep a wait open for years.
 */
function limitTimes(
  observation: ChangeObservation,
  waitLimit: number,
  now: number,
): ChangeObservation {
  const latest = now + waitLimit;

  return {
    ...observation,
    deadline: Math.min(observation.deadline, latest),
    notBefore: Math.min(observation.notBefore, latest),
  };
}

/** Decode a stored wait, compare its subject and limit its times, all without a request. */
const openObservation = Effect.fn(function* (
  { subject, waitLimit }: ObservationRules,
  stored: unknown,
) {
  const observation = yield* Effect.fromResult(readObservation(stored));

  // Otherwise a rewritten record could pass with the green checks of another candidate.
  if (!hasSubject(observation, subject)) {
    return yield* Effect.fail(
      new ReferenceRejected({
        reason: "Conflict",
      }),
    );
  }

  const now = yield* Clock.currentTimeMillis;

  return limitTimes(observation, waitLimit, now);
});

/** Read how many requests the finished polls sent. A record without a count has sent none. */
function callsOf({ calls }: ChangeObservation) {
  return calls ?? 0;
}

/** Detect a wait whose polls have sent every permitted request. */
function hasSpentCalls(observation: ChangeObservation, callLimit: number) {
  return callsOf(observation) >= callLimit;
}

/** Detect a wait that permits no further poll, however much time is left. */
function hasNoPollLeft(observation: ChangeObservation, callLimit: number) {
  return observation.polls >= pollLimit || hasSpentCalls(observation, callLimit);
}

/** Detect a wait that permits no further poll at this time. */
function isOver(observation: ChangeObservation, callLimit: number, now: number) {
  return now >= observation.deadline || hasNoPollLeft(observation, callLimit);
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
function sleepUntilDue(observation: ChangeObservation, callLimit: number): Effect.Effect<void> {
  if (hasNoPollLeft(observation, callLimit)) {
    return Effect.void;
  }

  return sleepUntil(Math.min(observation.notBefore, observation.deadline));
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

/** Receive what the host gave to one poll. */
type PollEvidence = {
  /** Receive the inspection, or null when the host gave none. */
  readonly inspection: ChangeObservation["last"];

  /** Receive the wait in seconds that the host asked for, or null when it named none. */
  readonly retryAfterSeconds: Collection["retryAfterSeconds"];
};

/** Receive a finished poll. */
type Poll = PollEvidence & {
  /** Receive the number of requests that the poll sent, including those of its verification. */
  readonly calls: number;
};

/** Take the evidence of a poll without the verified identities. */
function evidenceOf({ value }: RepositoryReading<Collection>): PollEvidence {
  return value;
}

/**
 * Detect a failure that counts as a poll without an inspection. A reached call limit is one only if
 * it is the limit of the rules, which then ends the wait. A smaller budget of the caller fails the
 * step, because the next caller can have a larger one.
 */
function isAcceptable({ reason }: RepositoryFailure, isLimitReached: boolean) {
  const isOwnLimit = reason === "Exhausted" && isLimitReached;

  return isOwnLimit || passingFailures.has(reason);
}

/** Turn an acceptable failure into a poll without an inspection. Any other one stays. */
function acceptFailure(
  failure: RepositoryFailure,
  isLimitReached: boolean,
): Effect.Effect<PollEvidence, RepositoryFailure> {
  if (!isAcceptable(failure, isLimitReached)) {
    return Effect.fail(failure);
  }

  return Effect.succeed({
    inspection: null,
    retryAfterSeconds: failure.retryAfterSeconds ?? null,
  });
}

/**
 * Verify the saved target and inspect it with the requests that the earlier polls left. A target
 * without a change is inspected by the head.
 */
const inspectSaved = Effect.fn(function* (
  host: RepositoryHost,
  { reader, callLimit }: ObservationRules,
  observation: ChangeObservation,
  caller: RepositoryCaller,
) {
  const { saved, head } = observation;

  const revision = saved.object ? undefined : head;

  const callsLeft = callLimit - callsOf(observation);

  let calls = 0;

  /** Count each request as it is sent, because a failure reports no count. */
  function onCall() {
    calls += 1;
  }

  /** Collect the evidence while the credential is available. */
  function read(verified: VerifiedRead) {
    return collectEvidence(verified, reader, revision);
  }

  /** Judge a failure by the requests that were sent before it. */
  function recover(failure: RepositoryFailure) {
    return acceptFailure(failure, calls >= callsLeft);
  }

  const evidence = yield* readWithSaved(host, saved, caller, {
    provider: reader.provider,
    downloadHosts: reader.logHosts,
    callLimit: callsLeft,
    onCall,
    read,
  }).pipe(Effect.map(evidenceOf), Effect.catchTag("RepositoryFailure", recover));

  const poll: Poll = {
    ...evidence,
    calls,
  };

  return poll;
});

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

/** Count a finished poll and its requests. Without an inspection the earlier one stays. */
function recordPoll(observation: ChangeObservation, poll: Poll, now: number): ChangeObservation {
  return {
    ...observation,
    polls: observation.polls + 1,
    calls: callsOf(observation) + poll.calls,
    notBefore: nextPollTime(observation, poll, now),
    last: poll.inspection ?? observation.last,
  };
}

/** Record a finished poll and judge what it got. Only such a live inspection can pass. */
function finishPoll(
  { policy, callLimit }: ObservationRules,
  earlier: ChangeObservation,
  poll: Poll,
  now: number,
): ObservationStep {
  const observation = recordPoll(earlier, poll, now);

  const { result, isFinal } = judgePoll(policy, observation, poll);

  return {
    state: stateOf(isFinal, isOver(observation, callLimit, now)),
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
 * Missing evidence keeps the wait open and never passes. It never judges the stored inspection. Any
 * other refusal fails the call and contains nothing of the stored evidence. It never sends a
 * request that changes something.
 *
 * Before the sleep and without a request it refuses a stored wait for another subject than the
 * awaited one, and a caller who may not read the target now. It checks this access again after the
 * sleep.
 *
 * The rules limit the wait, whatever the record contains. The deadline and the time of the next
 * poll lie at most `waitLimit` after the start of the step, and the returned wait holds these
 * times. All polls together send at most `callLimit` requests. A poll that reaches this limit ends
 * the wait, but a final result still settles it. A step without a request left expires without
 * sending one. A step that starts at the deadline or after 60 polls verifies the target once more
 * and expires without a result. The requests of this verification are not counted. A step that
 * fails returns no record, so its requests are not counted either.
 *
 * A step whose poll gets a rate limit or an outage or reaches the call limit can return the earlier
 * `last`, although the host confirmed nothing in this step. The same holds for a step that expires
 * without a request. A caller shows `last` only after `releaseObservation`.
 * @param host Trusted configuration of the lookup.
 * @param rules Trusted reader, requirements, subject and limits. The record cannot replace them.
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
  const { callLimit } = rules;

  return Effect.gen(
    /** Check the record and the access first, and contact the host only when the step is due. */
    function* takeStep() {
      const observation = yield* openObservation(rules, stored);

      // A caller without access must not hold a step open until the poll is due.
      yield* confirmSavedAccess(host, observation.saved, caller);

      yield* sleepUntilDue(observation, callLimit);

      // The access can end during the sleep, and a step without a request left checks it only here.
      yield* confirmSavedAccess(host, observation.saved, caller);

      if (hasSpentCalls(observation, callLimit)) {
        return expiredStep(observation);
      }

      const due = yield* Clock.currentTimeMillis;

      if (isOver(observation, callLimit, due)) {
        const confirmed = yield* confirmObservation(host, observation, caller);

        return expiredStep(confirmed);
      }

      const poll = yield* inspectSaved(host, rules, observation, caller);

      const now = yield* Clock.currentTimeMillis;

      return finishPoll(rules, observation, poll, now);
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
