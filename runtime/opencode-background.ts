import { isShellNotFoundError } from "@opencode/client";
import { Effect, Schema as S } from "effect";
import type { ChildUse } from "./child-limits.ts";
import { identifier } from "./identifier.ts";
import {
  type ChildList,
  type ChildPage,
  type PageCursor,
  walkChildren,
} from "./opencode-children.ts";
import { placeBelow, type UncheckedPage } from "./opencode-placement.ts";
import type { ReadableJobs, WorkStopper } from "./opencode-stop.ts";
import { amount, usageFields } from "./opencode-usage.ts";
import type { CommandReport, ObservedAttempt, RunningJob, WorkReader } from "./opencode-work.ts";
import type { assignment, bindSessionTransport, remote } from "./opencode.ts";
import { uncertain, unknownOperationOutcome } from "./operations.ts";
import type { ObservationResult, RuntimeFailure, Target } from "./runtime.ts";
import type { WorkHistory } from "./work-history.ts";
import { stageObservation } from "./work.ts";

/** Bound the sessions below one session. An attempt has room for far fewer children. */
const descendantLimit = 256;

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

/** Send a request between two checks of the access of one target. */
type WhileAllowed = ReturnType<Transport["guard"]>;

/** Describe a reply about one command. */
const commandReply = S.Struct({
  /** Hold the command itself. */
  data: S.Struct({
    /** Identify the shell. */
    id: identifier,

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
  id: identifier,

  /** Identify the session that started it. */
  sessionID: identifier,

  /** Identify the shell. Only the job of a command has one. */
  shellID: S.optionalKey(identifier),

  /** Identify the child session. Only the job of a child has one. */
  childSessionID: S.optionalKey(identifier),
});

/** Receive a job whose relevant fields are checked. */
type ListedJob = typeof listedJob.Type;

/** Recognize a job whose relevant fields are readable. Other keys may stand beside them. */
const isListedJob = S.is(listedJob);

/** Describe one child session with the fields that tell its place. */
const listedSession = S.Struct({
  /** Identify the session. */
  id: identifier,

  /** Identify the session directly above it. */
  parentID: identifier,

  /** Say where the session works. */
  location: S.Struct({
    /** Name its project directory. */
    directory: S.String,
  }),

  // Only a stage with limits needs the use, so an unreadable one must not fail the walk itself.
  /** Keep its cost unchecked until somebody reads the use. */
  cost: S.optionalKey(S.Unknown),

  /** Keep its tokens unchecked until somebody reads the use. */
  tokens: S.optionalKey(S.Unknown),

  /** Keep its times unchecked until somebody reads the use. */
  time: S.optionalKey(S.Unknown),
});

/** Receive a child session whose relevant fields are checked. */
type ListedSession = typeof listedSession.Type;

/** Describe what one listed session has used by itself, and when. */
const sessionUse = S.Struct({
  /** Hold its cost and its tokens in the form of the usage report. */
  ...usageFields,

  /** Hold its times in milliseconds since the epoch. */
  time: S.Struct({
    /** Say when the session was created. */
    created: amount,

    /** Say when it last began to work. The key is absent if the service names no such time. */
    busy: S.optionalKey(amount),

    /** Say when it last came to rest. The key is absent before the first rest. */
    idle: S.optionalKey(amount),
  }),
});

/** Receive the use of a session whose fields are checked. */
type SessionUse = typeof sessionUse.Type;

/** Describe how a page leads to the other pages of its list. */
const pageCursor = S.Struct({
  /** Name the next page. The last page has no such key or holds null. */
  next: S.optionalKey(S.NullOr(S.String)),
});

/** Describe one page of a list of child sessions. */
const sessionPage = S.Struct({
  /** Hold the sessions of this page. */
  data: S.Array(listedSession),

  /** Lead to the other pages. */
  cursor: pageCursor,
});

/** Describe the same page for a stop, which judges each entry alone. */
const entryPage = S.Struct({
  /** Hold the entries of this page unchecked. */
  data: S.Array(S.Unknown),

  /** Lead to the other pages. */
  cursor: pageCursor,
});

/** Receive a page whose entries are unchecked. */
type EntryPage = typeof entryPage.Type;

/** Describe the reply to an interrupt. */
const interruptReply = S.Struct({
  /** Tell whether the session was working. */
  interrupted: S.Boolean,
});

/** Refuse a reply that is no list. The entries are checked where they are used. */
const decodeList = S.decodeUnknownEffect(S.Array(S.Unknown));

/** Refuse a reply that does not describe a command. */
const decodeCommand = S.decodeUnknownEffect(commandReply);

/**
 * Refuse the whole list if one job is unclear, because leaving it out would hide work. Only the
 * observation reads the list this way. A stop judges each job alone.
 */
const decodeJobs = S.decodeUnknownEffect(S.Array(listedJob));

/** Refuse the whole page if one session is unclear, because leaving it out would hide work. */
const decodeSessions = S.decodeUnknownEffect(sessionPage);

/** Refuse only a page of another shape, because one unclear entry must not hold back a stop. */
const decodeEntries = S.decodeUnknownEffect(entryPage);

/** Refuse a session whose use is unclear, because its limit could not be judged. */
const decodeUse = S.decodeUnknownEffect(sessionUse);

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
  return decodeList(reply).pipe(Effect.mapError(unknownOperationOutcome));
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

/** Tell whether a stop can read an entry of the job list. */
function isReadableJob(entry: unknown): entry is ListedJob {
  return isListedJob(entry);
}

/** List the entries that a stop can read, in their order. */
function keepReadableJobs(entries: readonly unknown[]): readonly ListedJob[] {
  // Each entry is judged alone, so that an unreadable one cannot hide the others.
  return entries.filter(isReadableJob);
}

/** Keep each job that can be read and tell whether that leaves nothing out. */
function readableJobs(entries: readonly unknown[]): ReadableJobs {
  const readable = keepReadableJobs(entries);

  return {
    jobs: runningJobs(readable),
    complete: readable.length === entries.length,
  };
}

/** Read the running jobs for a stop. Only a reply that is no list fails. */
function readStoppableJobs(reply: unknown) {
  return decodeList(reply).pipe(Effect.map(readableJobs), Effect.mapError(unknownOperationOutcome));
}

/** Describe the request for one page. The first page of a list has no cursor. */
function childQuery(list: ChildList, cursor: PageCursor) {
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

/** Name the page after this one. OpenCode names one even after the last session. */
function nextPage({ data, cursor }: EntryPage) {
  return data.length === 0 ? undefined : (cursor.next ?? undefined);
}

/** Translate a page with unchecked entries into the terms of a walk. */
function pageOfEntries(page: EntryPage): UncheckedPage {
  return {
    entries: page.data,
    next: nextPage(page),
  };
}

/** Read one page for a stop and leave the judgement of its entries to the walk. */
function readEntryPage(reply: unknown) {
  return decodeEntries(reply).pipe(
    Effect.map(pageOfEntries),
    Effect.mapError(unknownOperationOutcome),
  );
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

  const checked: ChildPage<ListedSession> = {
    entries: page.data,
    next: nextPage(page),
  };

  return checked;
});

/** One session below the root of a walk. */
type PlacedSession = {
  /** Hold the session as the service lists it. */
  readonly listed: ListedSession;

  /** Count the levels below the root. A direct child has depth 1. */
  readonly depth: number;
};

/** What one walk through the sessions below a session has found so far. */
type Walk = {
  /** Identify the session at which the walk began. */
  readonly root: string;

  /** Hold every session below it by its ID, in the order found. */
  readonly below: Map<string, PlacedSession>;
};

/** Tell whether the walk already knows a session. The root itself must not appear below itself. */
function isKnown({ root, below }: Walk, session: string) {
  return session === root || below.has(session);
}

/** Count the levels between the root and a session. Only the root has no place and thus no level. */
function depthOf({ below }: Walk, session: string) {
  return below.get(session)?.depth ?? 0;
}

/** Add the children of one page. A session with two places or too many sessions end the walk. */
const placeChildren = Effect.fn(function* (
  walk: Walk,
  parent: string,
  children: readonly ListedSession[],
) {
  const depth = depthOf(walk, parent) + 1;

  for (const child of children) {
    if (isKnown(walk, child.id)) {
      return yield* uncertain;
    }

    walk.below.set(child.id, {
      listed: child,
      depth,
    });
  }

  if (walk.below.size > descendantLimit) {
    return yield* uncertain;
  }
});

/** Never end a walk early, because whatever stays unclear already fails it. */
function neverOver() {
  return false;
}

/** Name the session directly above each found session, in the order found. */
function parentsOf(below: Walk["below"]): ReadonlyMap<string, string> {
  const parents = new Map<string, string>();

  for (const [session, { listed }] of below) {
    parents.set(session, listed.parentID);
  }

  return parents;
}

/** Add up the tokens of every kind. */
function countTokens({ input, output, reasoning, cache }: SessionUse["tokens"]) {
  return input + output + reasoning + cache.read + cache.write;
}

/** Return when a session came to rest, or nothing while it works. */
function restedAt({ busy, idle }: SessionUse["time"]) {
  // The service keeps the time of the last rest while the session works again.
  const isWorking = idle === undefined || (busy !== undefined && idle < busy);

  return isWorking ? undefined : idle;
}

/** Read what one session has used by itself. */
const readUse = Effect.fn(function* ({ listed, depth }: PlacedSession) {
  const { cost, tokens, time } = yield* decodeUse(listed).pipe(
    Effect.mapError(unknownOperationOutcome),
  );

  const use: ChildUse = {
    depth,
    startedAt: time.created,
    endedAt: restedAt(time),
    cost,
    tokens: countTokens(tokens),
  };

  return use;
});

/** Read what every found session has used. One unclear use makes the whole answer unusable. */
const readUses = Effect.fn(function* (below: Walk["below"]) {
  const uses: ChildUse[] = [];

  for (const session of below.values()) {
    uses.push(yield* readUse(session));
  }

  return uses;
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

/** Read the background work of a session, and also what its child sessions have used. */
type BackgroundReader = WorkReader & {
  /**
   * Read what every session below a session has used by itself. The answer is uncertain if the use
   * of any of them is unclear.
   */
  readonly childUses: (session: string) => Effect.Effect<readonly ChildUse[], RuntimeFailure>;
};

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

  /** Send one read under the access rule and the common deadline. */
  function sendRead<A>(whileAllowed: WhileAllowed, request: (signal: AbortSignal) => Promise<A>) {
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

  /** Request one page of a list of children. The caller decodes the reply. */
  function requestChildren(whileAllowed: WhileAllowed, list: ChildList, cursor: PageCursor) {
    /** Request the page. */
    function requestPage(signal: AbortSignal) {
      return client.session.list(childQuery(list, cursor), {
        signal,
      });
    }

    return sendRead(whileAllowed, requestPage);
  }

  /** Request the running jobs of a session and below it. The caller decodes the reply. */
  function requestJobs(whileAllowed: WhileAllowed, session: string) {
    /** Request the list. */
    function requestList(signal: AbortSignal) {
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

    return sendRead(whileAllowed, requestList);
  }

  /** Bind every read to the access of one target. */
  function workReader(target: Target): BackgroundReader {
    const whileAllowed = guard(target, "observe");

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

      return sendRead(whileAllowed, requestInbox).pipe(Effect.flatMap(readInbox));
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

      return sendRead(whileAllowed, requestCommand).pipe(Effect.flatMap(readReply));
    }

    /** List the running jobs of a session and of all sessions below it. */
    function jobs(session: string) {
      return requestJobs(whileAllowed, session).pipe(Effect.flatMap(readJobs));
    }

    /** Read one page of a list of children. */
    function childPage(list: ChildList, cursor: PageCursor) {
      /** Check the reply against the parent that this request named. */
      function readReply(reply: unknown) {
        return readChildPage(list.parentID, directory, reply);
      }

      return requestChildren(whileAllowed, list, cursor).pipe(Effect.flatMap(readReply));
    }

    /** Find all sessions below a session. Whatever stays unclear makes the answer uncertain. */
    const walkBelow = Effect.fn(function* (session: string) {
      const walk: Walk = {
        root: session,
        below: new Map(),
      };

      /** Add the children of one page to this walk. */
      function placeEntries(parent: string, children: readonly ListedSession[]) {
        return placeChildren(walk, parent, children);
      }

      yield* walkChildren(session, {
        readPage: childPage,
        placeEntries,
        leavePages: Effect.fail(uncertain),
        isOver: neverOver,
        found: walk.below,
      });

      return walk.below;
    });

    /** Name every session below a session together with the session directly above it. */
    function descendants(session: string) {
      return walkBelow(session).pipe(Effect.map(parentsOf));
    }

    /** Read what every session below a session has used by itself. */
    function childUses(session: string) {
      return walkBelow(session).pipe(Effect.flatMap(readUses));
    }

    return {
      history,
      inbox,
      command,
      jobs,
      descendants,
      childUses,
      active: sessionActivity(whileAllowed).pipe(Effect.map(activeSessions)),
    };
  }

  /** Bind every stop request to the access of one target. The reader names the active sessions. */
  function workStopper(target: Target, { active }: WorkReader): WorkStopper {
    const whileAllowed = guard(target, "observe");

    /**
     * List the running jobs of a session and of all sessions below it. Unlike the reader, it also
     * names the jobs beside an unreadable one.
     */
    function jobs(session: string) {
      return requestJobs(whileAllowed, session).pipe(Effect.flatMap(readStoppableJobs));
    }

    /** Read one page of a list without a check of its entries. */
    function readPage(list: ChildList, cursor: PageCursor) {
      return requestChildren(whileAllowed, list, cursor).pipe(Effect.flatMap(readEntryPage));
    }

    /**
     * Place every session below a session. Unlike the reader, it also reaches a session in another
     * directory, one beside an unclear entry and one beyond the limit of an observation.
     */
    function placed(session: string) {
      return placeBelow(session, readPage);
    }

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
      placed,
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
