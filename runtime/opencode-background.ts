import { isShellNotFoundError } from "@opencode/client";
import { Effect, Schema as S } from "effect";
import type { WorkStopper } from "./opencode-stop.ts";
import type { CommandReport, ObservedAttempt, RunningJob, WorkReader } from "./opencode-work.ts";
import type { assignment, bindSessionTransport, remote } from "./opencode.ts";
import { uncertain, unknownOperationOutcome } from "./operations.ts";
import type { ObservationResult, Target } from "./runtime.ts";
import type { WorkHistory } from "./work-history.ts";
import { stageObservation } from "./work.ts";

/** Bound the sessions below one session. An attempt has room for far fewer children. */
const descendantLimit = 256;

/** Bound the pages of both lists of one session, because a service could always name a next one. */
const childPageLimit = 64;

/** Ask for many children at once, so that nearly every list needs only one page. */
const childPageSize = 100;

/** Borrow what the adapter owns, so that every request keeps its rules and limits. */
type Transport = Pick<
  ReturnType<typeof assignment>,
  /** Send requests with the credentials of the adapter. */
  | "client"
  /** Check access before a read and again after its reply. */
  | "guard"
  /** Check access directly before a request that stops something. */
  | "authorize"
  /** Read every page of the history of one session. */
  | "readHistory"
> & {
  /** Name the project directory in which the commands run. */
  readonly directory: string;

  /** Bound one request and hide its transport error. */
  readonly remote: typeof remote;

  /** Read the activity of every session. */
  readonly sessionActivity: ReturnType<typeof bindSessionTransport>["sessionActivity"];
};

/** Require text with at least one character other than whitespace. */
const text = S.String.check(S.isPattern(/\S/u));

/** Describe a reply about one command. */
const commandReply = S.Struct({
  /** Hold the command itself. */
  data: S.Struct({
    /** Identify the shell. */
    id: text,

    /** Report the state of its process. */
    status: S.Literals([
      /** The process still runs. */
      "running",
      /** The process ended by itself. */
      "exited",
      /** OpenCode ended the process because its time was over. */
      "timeout",
      /** OpenCode ended the process on request. */
      "killed",
    ]),

    /** Receive the exit code. An absent key means that there is none. */
    exit: S.optionalKey(S.Int),
  }),
});

/** Describe one running job with the IDs that tell its kind. */
const listedJob = S.Struct({
  /** Identify the job. */
  id: text,

  /** Identify the session that started it. */
  sessionID: text,

  /** Identify the shell. Only the job of a command has one. */
  shellID: S.optionalKey(text),

  /** Identify the child session. Only the job of a child has one. */
  childSessionID: S.optionalKey(text),
});

/** Receive a job whose relevant fields are checked. */
type ListedJob = typeof listedJob.Type;

/** Describe one child session with the fields that tell its place. */
const listedSession = S.Struct({
  /** Identify the session. */
  id: text,

  /** Identify the session directly above it. */
  parentID: text,

  /** Say where the session works. */
  location: S.Struct({
    /** Name its project directory. */
    directory: S.String,
  }),
});

/** Receive a child session whose relevant fields are checked. */
type ListedSession = typeof listedSession.Type;

/** Describe one page of a list of child sessions. */
const sessionPage = S.Struct({
  /** Hold the sessions of this page. */
  data: S.Array(listedSession),

  /** Lead to the other pages. */
  cursor: S.Struct({
    /** Name the next page. The last page has no such key or holds null. */
    next: S.optionalKey(S.NullOr(S.String)),
  }),
});

/** Describe the reply to an interrupt. */
const interruptReply = S.Struct({
  /** Tell whether the session was working. */
  interrupted: S.Boolean,
});

/** Refuse an inbox that is no list. The entries are checked where they are used. */
const decodeInbox = S.decodeUnknownEffect(S.Array(S.Unknown));

/** Refuse a reply that does not describe a command. */
const decodeCommand = S.decodeUnknownEffect(commandReply);

/** Refuse the whole list if one job is unclear, because leaving it out would hide work. */
const decodeJobs = S.decodeUnknownEffect(S.Array(listedJob));

/** Refuse the whole page if one session is unclear, because leaving it out would hide work. */
const decodeSessions = S.decodeUnknownEffect(sessionPage);

/** Refuse a reply that does not say whether the session was working. */
const decodeInterrupt = S.decodeUnknownEffect(interruptReply);

/** The report about a command that the service does not know. */
const missingCommand: CommandReport = {
  status: "missing",
};

/** Translate the error about an unknown shell into a report. Any other error stays one. */
function reportMissing(error: unknown) {
  if (isShellNotFoundError(error)) {
    return missingCommand;
  }

  throw error;
}

/** Read the entries of an inbox. */
function readInbox(reply: unknown) {
  return decodeInbox(reply).pipe(Effect.mapError(unknownOperationOutcome));
}

/** Read the report about the requested command. A reply about another one proves nothing. */
const readCommand = Effect.fn(function* (shell: string, reply: unknown) {
  // The service cannot send this very object, so none of its replies passes for it.
  if (reply === missingCommand) {
    return missingCommand;
  }

  const { data } = yield* decodeCommand(reply).pipe(Effect.mapError(unknownOperationOutcome));

  const { id, ...report } = data;

  if (id !== shell) {
    return yield* uncertain;
  }

  return report;
});

/** The native work behind a job. */
type NativeWork = Pick<
  RunningJob,
  /** Tell a command from a child session. */
  | "kind"
  /** Identify the shell or the child session. */
  | "native"
>;

/** Name the shell or the child session of a job. Other kinds of jobs have neither. */
function nativeWork({ shellID, childSessionID }: ListedJob): NativeWork {
  if (shellID !== undefined) {
    return {
      kind: "command",
      native: shellID,
    };
  }

  if (childSessionID !== undefined) {
    return {
      kind: "child",
      native: childSessionID,
    };
  }

  return {};
}

/** Translate one job into the terms of background work. */
function runningJob(job: ListedJob): RunningJob {
  return {
    id: job.id,
    session: job.sessionID,
    ...nativeWork(job),
  };
}

/** Translate all jobs in their order. */
function runningJobs(jobs: readonly ListedJob[]): readonly RunningJob[] {
  return jobs.map(runningJob);
}

/** Read the running jobs of a list. */
function readJobs(reply: unknown) {
  return decodeJobs(reply).pipe(Effect.map(runningJobs), Effect.mapError(unknownOperationOutcome));
}

/** Choose one of the two lists that together hold every child of a session. */
type ChildList = {
  /** Identify the session above the children. */
  readonly parentID: string;

  /** Ask for the archived children. An absent key asks for all others. */
  readonly archived?: true;
};

/** Choose the children that nobody archived. */
function currentChildren(parentID: string): ChildList {
  return {
    parentID,
  };
}

/** Choose the archived children, because an archived session can still work. */
function archivedChildren(parentID: string): ChildList {
  return {
    parentID,
    archived: true,
  };
}

/** One checked page of a list of children. */
type ChildPage = {
  /** Hold the IDs of the children in their order. */
  readonly children: readonly string[];

  /** Name the next page, or nothing at the end of the list. */
  readonly next: string | undefined;
};

/** Describe the request for one page. The first page of a list has no cursor. */
function childQuery(list: ChildList, cursor: ChildPage["next"]) {
  const firstPage = {
    ...list,
    limit: childPageSize,
  };

  return cursor === undefined
    ? firstPage
    : {
        ...firstPage,
        cursor,
      };
}

/** Return the ID of a listed session. */
function sessionId({ id }: ListedSession) {
  return id;
}

/** Name the page after this one. OpenCode names one even after the last session. */
function nextPage({ data, cursor }: typeof sessionPage.Type) {
  return data.length === 0 ? undefined : (cursor.next ?? undefined);
}

/** Read one page of children. A session of another parent or project makes the page unusable. */
const readChildPage = Effect.fn(function* (parent: string, directory: string, reply: unknown) {
  const page = yield* decodeSessions(reply).pipe(Effect.mapError(unknownOperationOutcome));

  /** Tell whether a session belongs directly below the parent and into the project. */
  function isExpected({ parentID, location }: ListedSession) {
    return parentID === parent && location.directory === directory;
  }

  if (!page.data.every(isExpected)) {
    return yield* uncertain;
  }

  return {
    children: page.data.map(sessionId),
    next: nextPage(page),
  };
});

/** What one walk through the sessions below a session has found so far. */
type Walk = {
  /** Identify the session at which the walk began. */
  readonly root: string;

  /** Hold every session below it with the session directly above, in the order found. */
  readonly below: Map<string, string>;
};

/** Tell whether the walk already knows a session. The root itself must not appear below itself. */
function isKnown({ root, below }: Walk, session: string) {
  return session === root || below.has(session);
}

/** Add the children of one page. A session with two places or too many sessions end the walk. */
const placeChildren = Effect.fn(function* (
  walk: Walk,
  parent: string,
  children: readonly string[],
) {
  for (const child of children) {
    if (isKnown(walk, child)) {
      return yield* uncertain;
    }

    walk.below.set(child, parent);
  }

  if (walk.below.size > descendantLimit) {
    return yield* uncertain;
  }
});

/** Return the answer to an interrupt. */
function wasInterrupted({ interrupted }: typeof interruptReply.Type) {
  return interrupted;
}

/** Read whether an interrupted session was working. */
function readInterrupt(reply: unknown) {
  return decodeInterrupt(reply).pipe(
    Effect.map(wasInterrupted),
    Effect.mapError(unknownOperationOutcome),
  );
}

/** Collect the IDs of all listed sessions. Even an unreadable entry does not prove a rest. */
function activeSessions(activity: object): ReadonlySet<string> {
  return new Set(Object.keys(activity));
}

/** The decision on an attempt together with what names its completion. */
type ReportedAttempt = Pick<
  ObservedAttempt,
  /** Say what the attempt may do next. */
  "decision"
> & {
  /** Describe the saved session. */
  readonly saved: {
    /** Identify the session. */
    readonly session: string;
  };

  /** Hold what the messages of the session prove. */
  readonly history: Pick<
    WorkHistory,
    /** Hold the IDs of the messages in their order. */
    "ids"
  >;
};

/** Translate the decision on an attempt into its state. */
export function attemptState({ decision, saved, history }: ReportedAttempt): ObservationResult {
  return stageObservation(decision, `${saved.session}:${history.ids.at(-1)}`);
}

/**
 * Read and stop the background work of OpenCode sessions.
 * @param transport Client, access rules and reads of the adapter.
 * @returns The reader and the stopper for one target.
 */
export function bindBackgroundWork(transport: Transport) {
  const {
    client,
    directory,
    remote: bounded,
    guard,
    authorize,
    readHistory,
    sessionActivity,
  } = transport;

  /** Bind every read to the access of one target. */
  function workReader(target: Target): WorkReader {
    const whileAllowed = guard(target, "observe");

    /** Send one read under the access rule and the common deadline. */
    function sendRead<A>(request: (signal: AbortSignal) => Promise<A>) {
      /** Check access around the request. */
      function sendGuarded(signal: AbortSignal) {
        /** Send the request once. */
        function sendOnce() {
          return request(signal);
        }

        return whileAllowed(sendOnce);
      }

      return bounded(sendGuarded);
    }

    /** Read all messages of a session in their order. */
    function history(session: string) {
      return readHistory(session, whileAllowed);
    }

    /** Read the entries that wait in the inbox of a session. */
    function inbox(session: string) {
      /** Request the inbox. */
      function requestInbox(signal: AbortSignal) {
        return client.session.inbox.list(
          {
            sessionID: session,
          },
          {
            signal,
          },
        );
      }

      return sendRead(requestInbox).pipe(Effect.flatMap(readInbox));
    }

    /** Read one command by the ID of its shell. */
    function command(shell: string) {
      /** Request the command from the directory in which it runs. */
      function requestCommand(signal: AbortSignal) {
        const reply = client.shell.get(
          {
            id: shell,
            location: {
              directory,
            },
          },
          {
            signal,
          },
        );

        // A missing command is an answer too, so access is checked again before it is used.
        return reply.catch(reportMissing);
      }

      /** Read the reply to this request. */
      function readReply(reply: unknown) {
        return readCommand(shell, reply);
      }

      return sendRead(requestCommand).pipe(Effect.flatMap(readReply));
    }

    /** List the running jobs of a session and of all sessions below it. */
    function jobs(session: string) {
      /** Request the running jobs. */
      function requestJobs(signal: AbortSignal) {
        return client.experimental.job.list(
          {
            sessionID: session,
            status: "running",
            descendants: true,
          },
          {
            signal,
          },
        );
      }

      return sendRead(requestJobs).pipe(Effect.flatMap(readJobs));
    }

    /** Read one page of a list of children. */
    function childPage(list: ChildList, cursor: ChildPage["next"]) {
      /** Request the page. */
      function requestPage(signal: AbortSignal) {
        return client.session.list(childQuery(list, cursor), {
          signal,
        });
      }

      /** Check the reply against the parent that this request named. */
      function readReply(reply: unknown) {
        return readChildPage(list.parentID, directory, reply);
      }

      return sendRead(requestPage).pipe(Effect.flatMap(readReply));
    }

    /** Read all pages of one list and return how many pages its session has left. */
    const readList = Effect.fn(function* (walk: Walk, list: ChildList, pages: number) {
      let cursor: ChildPage["next"];

      for (let left = pages; left > 0; left -= 1) {
        const page: ChildPage = yield* childPage(list, cursor);

        yield* placeChildren(walk, list.parentID, page.children);

        if (page.next === undefined) {
          return left - 1;
        }

        cursor = page.next;
      }

      // A page that nobody read can hold a working session.
      return yield* uncertain;
    });

    /** Find every child of one session. Its two lists share one limit. */
    const findChildren = Effect.fn(function* (walk: Walk, parent: string) {
      const left = yield* readList(walk, currentChildren(parent), childPageLimit);

      yield* readList(walk, archivedChildren(parent), left);
    });

    /** Walk through all sessions below a session and name the session above each of them. */
    const descendants = Effect.fn(function* (session: string) {
      const walk: Walk = {
        root: session,
        below: new Map(),
      };

      yield* findChildren(walk, session);

      // The loop also reaches the sessions that it adds, so it ends below the last level.
      for (const found of walk.below.keys()) {
        yield* findChildren(walk, found);
      }

      return walk.below;
    });

    return {
      history,
      inbox,
      command,
      jobs,
      descendants,
      active: sessionActivity(whileAllowed).pipe(Effect.map(activeSessions)),
    };
  }

  /** Bind every stop request to the access of one target. The reader tells what still runs. */
  function workStopper(target: Target, { jobs, descendants, active }: WorkReader): WorkStopper {
    /** Send one stop request under the common deadline. */
    function sendStop<A>(request: (signal: AbortSignal) => Promise<A>) {
      /** Check access directly before the request, because its effect cannot be undone. */
      function sendAuthorized(signal: AbortSignal) {
        authorize(target, "requestCancellation");

        return request(signal);
      }

      return bounded(sendAuthorized);
    }

    /** Ask OpenCode to cancel a job. */
    function cancelJob(job: string) {
      /** Request the cancellation. */
      function requestCancellation(signal: AbortSignal) {
        return client.experimental.job.cancel(
          {
            id: job,
          },
          {
            signal,
          },
        );
      }

      return sendStop(requestCancellation).pipe(Effect.asVoid);
    }

    /** Interrupt a session and tell whether it was working. */
    function interrupt(session: string) {
      /** Request the interrupt. */
      function requestInterrupt(signal: AbortSignal) {
        return client.session.interrupt(
          {
            sessionID: session,
          },
          {
            signal,
          },
        );
      }

      return sendStop(requestInterrupt).pipe(Effect.flatMap(readInterrupt));
    }

    return {
      jobs,
      descendants,
      active,
      cancelJob,
      interrupt,
    };
  }

  return {
    workReader,
    workStopper,
  };
}
