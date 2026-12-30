import { Effect, Schema as S } from "effect";
import { isDeepStrictEqual } from "node:util";
import { correlation } from "./history.ts";
import type { restrictedStage } from "./opencode-restricted-session.ts";
import type { Admission, assignment, KnownEnd, remote, Work } from "./opencode.ts";
import { isSubmittedTo, otherProcess, uncertain } from "./operations.ts";
import type { RuntimeFailure, Target } from "./runtime.ts";

/** Borrow the two judgements of the stage that a stop needs. Neither sends a request. */
type Stage = Pick<
  ReturnType<typeof restrictedStage>,
  /** Require the approved process and name it. */
  | "admitProcess"
  /** Tell whether the settings are proven. */
  | "mayOpenProject"
>;

/** Borrow what the adapter owns, so that every request keeps its rules and limits. */
type Host = Pick<
  ReturnType<typeof assignment>,
  /** Send requests with the credentials of the adapter. */
  | "client"
  /** Ask which service answers without opening the project. */
  | "checkService"
  /** Check access around each read. */
  | "guard"
  /** Check access after a wait that no read covers. */
  | "confirm"
  /** Reach the saved operation of a target. */
  | "ledger"
> & {
  /** Name the checkout that the session must work in. */
  directory: string;

  /** Bound one request and hide its transport error. */
  remote: typeof remote;

  /** Locate and observe the work. The admission judges the service before the project opens. */
  readEnd: (work: Work, admit: Admission) => Effect.Effect<KnownEnd, RuntimeFailure>;

  /** Let the saved record decide about work that nobody can read. A denial stays a failure. */
  recallEnd: (target: Target, failure: RuntimeFailure) => Effect.Effect<KnownEnd, RuntimeFailure>;
};

/** Describe the fields of a session record that show whose session it is. */
const sessionRecord = S.Struct({
  /** Identify the session. */
  id: S.String,

  /** Identify the native project, which the saved operation is bound to. */
  projectID: S.String,

  /** Describe the place of the session. */
  location: S.Struct({
    /** Give the directory in which the session works. */
    directory: S.String,
  }),

  /** Hold what the creating client attached to the session. */
  metadata: S.Unknown,
});

/** Receive a session record whose fields are checked. */
type SessionRecord = typeof sessionRecord.Type;

/** Tell whether the reply describes a session with everything that shows its owner. */
const isSessionRecord = S.is(sessionRecord);

/**
 * Find out what is known about the end of a restricted stage before it is stopped. A stop needs no
 * proof of the settings, but it must reach only the approved process and the own session.
 * @param stage Judgements of the approved route.
 * @param host Client, access rule, saved operation and reads of the adapter.
 * @returns The way to the known end. It saves no cancellation and sends no stop request. With proven
 * settings the observation saves what it reads.
 */
export function restrictedCancellation(stage: Stage, host: Host) {
  const { client, checkService, guard, confirm, ledger } = host;

  const { directory, remote: bounded, readEnd, recallEnd } = host;

  /** Read the record of the session. The service answers this without opening the project. */
  function readRecord({ target, session }: Work): Effect.Effect<unknown, RuntimeFailure> {
    const whileAllowed = guard(target, "observe");

    /** Send the request under the common deadline. */
    function fetchRecord(signal: AbortSignal) {
      /** Request the session as it is now. */
      function requestRecord() {
        return client.session.get(
          {
            sessionID: session,
          },
          {
            signal,
          },
        );
      }

      return whileAllowed(requestRecord);
    }

    return bounded(fetchRecord);
  }

  /** Read the saved operation. Also its failure is private once access has ended. */
  const readSaved = Effect.fn(function* (target: Target, project: string) {
    const lookup = yield* Effect.exit(ledger(target, project).lookup);

    yield* confirm(target, "observe");

    return yield* lookup;
  });

  /** Require that the service and the saved operation both give this session to the target. */
  const requireOwnSession = Effect.fn(function* (work: Work) {
    const { target, session } = work;

    /** The record names this session, the checkout of the adapter and the whole target. */
    function isOwn({ id, location, metadata }: SessionRecord) {
      return (
        id === session &&
        location.directory === directory &&
        isDeepStrictEqual(metadata, correlation(target))
      );
    }

    const record = yield* readRecord(work);

    if (!isSessionRecord(record)) {
      return yield* uncertain;
    }

    if (!isOwn(record)) {
      return yield* uncertain;
    }

    const saved = yield* readSaved(target, record.projectID);

    if (!isSubmittedTo(saved, session)) {
      return yield* uncertain;
    }
  });

  /**
   * Judge the process and its files again directly before the project opens, because both can
   * change. This neither waits for the service nor discloses anything, so it needs no access check
   * of its own.
   */
  const admitReading = Effect.fn(function* (info: unknown, firstProcess: number) {
    const answering = yield* stage.admitProcess(info);

    // A route without a service names no process, so the first look of this call decides.
    if (answering !== firstProcess) {
      return yield* otherProcess;
    }

    if (!stage.mayOpenProject(info)) {
      return yield* uncertain;
    }
  });

  /** Observe the work on the process of the first look, or let the saved record decide. */
  function observedEnd(work: Work, firstProcess: number) {
    /** Judge the service that answers the second look. */
    function admitSecondLook(info: unknown) {
      return admitReading(info, firstProcess);
    }

    /** Look into the saved record, unless the stop would now reach another process. */
    function recall(failure: RuntimeFailure): Effect.Effect<KnownEnd, RuntimeFailure> {
      return failure === otherProcess ? Effect.fail(failure) : recallEnd(work.target, failure);
    }

    return readEnd(work, admitSecondLook).pipe(Effect.catch(recall));
  }

  /**
   * Tell what is known about the end of the work. A failure means that no stop request may be sent:
   * another process or version answers, the session belongs to other work, access has ended, or the
   * service information, the session record or the saved operation cannot be read.
   */
  const knownEnd = Effect.fn(function* (work: Work) {
    const info = yield* checkService(work.target, "observe");

    const firstProcess = yield* stage.admitProcess(info);

    yield* requireOwnSession(work);

    // Reading the work opens the project, which runs code of unproven settings.
    if (!stage.mayOpenProject(info)) {
      return yield* recallEnd(work.target, uncertain);
    }

    return yield* observedEnd(work, firstProcess);
  });

  return {
    knownEnd,
  };
}
