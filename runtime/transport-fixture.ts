import { Schema as S } from "effect";
import type { Options } from "./opencode.ts";

/** Answer one request of the adapter in the way of a test. `send` sends that request on. */
type Interception = (request: Request, send: () => Promise<Response>) => Promise<Response>;

/**
 * Hand each request of the adapter to a handler, whose result is the reply.
 * @param options Adapter options, whose own transport stays behind the handler.
 * @param handle Handler that can send the request on, change its reply or answer by itself.
 * @returns The same options with the intercepting transport.
 */
export function interceptedOptions(options: Options, handle: Interception): Options {
  const send = options.fetch ?? fetch;

  /** Give the handler the request and a way to send it on. */
  async function transport(...args: Parameters<typeof fetch>) {
    const request = new Request(...args);

    /** Send the same request to the service. */
    function sendOn() {
      return send(request);
    }

    return handle(request, sendOn);
  }

  return {
    ...options,
    fetch: transport,
  };
}

/** Grant every action, so that access refuses nothing. */
function allowEverything() {
  return true;
}

/**
 * Describe a service that no test reaches, for a case that only builds an adapter.
 * @param send Transport of the adapter. A test can count its calls to prove that none was made.
 * @returns Options with full access to the workspace `left` and without a restricted route.
 */
export function offlineOptions(send: typeof fetch): Options {
  return {
    baseUrl: "http://127.0.0.1:4096",
    headers: {},
    directory: "/checkout",
    workspace: "left",
    model: {
      id: "fixture",
      providerID: "probe",
    },
    allow: allowEverything,
    fetch: send,
  };
}

/**
 * Build a handler that rewrites the JSON of some replies and leaves every other reply untouched. A
 * rewritten reply loses its status and headers and becomes a plain success, so rewrite only those
 * that succeed.
 * @param matches Accepts a request whose reply is rewritten. It can keep state between requests.
 * @param revive Replaces each value of the reply, like the second argument of `JSON.parse`.
 * @returns A handler for `interceptedOptions`.
 */
export function rewritingReplies(
  matches: (request: Request) => boolean,
  revive: (key: string, value: unknown) => unknown,
): Interception {
  /** Rewrite the reply to an accepted request. */
  async function rewriteReply(request: Request, send: () => Promise<Response>) {
    // A matcher can remember that rewriting has started, so ask it once and before the request.
    const rewrites = matches(request);

    const reply = await send();

    if (!rewrites) {
      return reply;
    }

    return Response.json(JSON.parse(await reply.text(), revive));
  }

  return rewriteReply;
}

/** The request reads a path of this form. */
function readsPath({ method, url }: Request, form: RegExp) {
  return method === "GET" && form.test(new URL(url).pathname);
}

/**
 * Recognize a read of one session.
 * @param request Request of the adapter.
 * @returns True only for the session itself, not for what lies below it.
 */
export function readsSession(request: Request) {
  return readsPath(request, /^\/api\/session\/[^/]+$/u);
}

/**
 * Recognize a read of a list of sessions.
 * @param request Request of the adapter.
 * @returns True for each page, with and without a parent in the query.
 */
export function listsSessions(request: Request) {
  return readsPath(request, /^\/api\/session$/u);
}

/**
 * Recognize a read of the messages of a session.
 * @param request Request of the adapter.
 * @returns True for each page of the list, but not for a single message.
 */
export function listsMessages(request: Request) {
  return readsPath(request, /^\/api\/session\/[^/]+\/message$/u);
}

/**
 * Recognize a read of the service information.
 * @param request Request of the adapter.
 * @returns True with and without credentials.
 */
export function readsServiceInfo(request: Request) {
  return readsPath(request, /^\/api\/info$/u);
}

/** Begin the ID of every session that only a test knows. */
const inventedPrefix = "ses_invented_";

/**
 * Name a session that only a test knows. No other place may write this form.
 * @param index Tells the invented sessions of one test apart.
 * @returns The ID, for which `shownTree` lets a real session answer.
 */
export function inventedSession(index: number) {
  return `${inventedPrefix}${index}`;
}

/** Tell whether the path of a request names a session that only a test knows. */
function addressesInvented({ url }: Request) {
  return new URL(url).pathname.startsWith(`/api/session/${inventedPrefix}`);
}

/** Address the same request to another session. */
function readdressed(request: Request, session: string) {
  const url = new URL(request.url);

  url.pathname = url.pathname.replace(/^\/api\/session\/[^/]+/u, `/api/session/${session}`);

  return new Request(url.href, request);
}

/** Name the session that a request interrupts, or nothing for any other request. */
function interruptTarget({ url }: Request) {
  return new URL(url).pathname.match(/^\/api\/session\/([^/]+)\/interrupt$/u)?.[1];
}

/** The page of a list of children that one request asks for. */
export type ListQuery = {
  /** Identify the session above the children. */
  readonly parentID: string;

  /** Tell whether the archived children are asked for instead of all others. */
  readonly archived: boolean;

  /** Name the page. The first page of a list has no cursor. */
  readonly cursor: string | undefined;
};

/** Read which page of children a request asks for, or nothing for any other request. */
function listQuery(request: Request): ListQuery | undefined {
  const { searchParams } = new URL(request.url);

  const parentID = listsSessions(request) ? searchParams.get("parentID") : null;

  if (parentID === null) {
    return undefined;
  }

  return {
    parentID,
    archived: searchParams.has("archived"),
    cursor: searchParams.get("cursor") ?? undefined,
  };
}

/**
 * Write the entry of one listed session, which rested at once and used nothing.
 * @param id Identifies the session.
 * @param parentID Identifies the session directly above it.
 * @param directory Names the directory in which the session works.
 * @returns The entry as OpenCode lists it, with every field that the adapter reads.
 */
export function childEntry(id: string, parentID: string, directory: string) {
  return {
    id,
    parentID,
    location: {
      directory,
    },
    cost: 0,
    tokens: {
      input: 0,
      output: 0,
      reasoning: 0,
      cache: {
        read: 0,
        write: 0,
      },
    },
    time: {
      created: 1,
      updated: 1,
      idle: 1,
    },
  };
}

/**
 * Write one page of a list of children.
 * @param data Entries of the page. A test can pass anything else to show an unreadable page.
 * @param next Cursor of the next page. Null ends the list.
 * @returns The body of the reply.
 */
export function childPage(data: unknown, next: unknown = null) {
  return {
    data,
    cursor: {
      next,
    },
  };
}

/** The sessions that a test shows beside those of the service. */
type ShownTree = {
  /** Identify a resting session that exists. It answers whatever is asked of an invented one. */
  readonly standIn: string;

  /** Answer one page of a list of children. Without an answer the request goes to the service. */
  readonly answerList: (query: ListQuery) => Response | undefined;

  /** Name the sessions that work until their interrupt, invented ones and real ones. */
  readonly working: readonly string[];
};

/** Read the activity reply, which names each working session by its ID. */
const activityReply = S.Struct({
  /** Hold the entry of each working session. */
  data: S.Record(S.String, S.Unknown),
});

/** Name one working session as the service lists its activity. */
function runningEntry(session: string): [string, unknown] {
  return [
    session,
    {
      type: "running",
    },
  ];
}

/** Say in the reply to an interrupt that its target was working. */
function reportWorking(name: string, value: unknown) {
  return name === "interrupted" ? true : value;
}

/** Copy the reply to an interrupt as that of a target that was working. */
async function workingReply(reply: Response) {
  return Response.json(JSON.parse(await reply.text(), reportWorking));
}

/**
 * Show a tree of sessions that only the transport of a test knows. Every ID in `working` is active
 * until its interrupt, whatever its parent and whether or not a list names it.
 * @param options Adapter options, whose own transport stays behind the tree.
 * @param tree Answers the lists of children, names the working sessions and the one that stands in.
 * @returns The options that show the tree, and the targets of all interrupts in their order.
 */
export function shownTree(options: Options, { standIn, answerList, working }: ShownTree) {
  const send = options.fetch ?? fetch;

  const interrupted: string[] = [];

  const busy = new Set(working);

  /** Add the sessions that still work to the activity of the real ones. */
  async function addWorking(reply: Response) {
    const { data } = S.decodeUnknownSync(activityReply)(await reply.json());

    return Response.json({
      data: {
        ...data,
        ...Object.fromEntries([...busy].map(runningEntry)),
      },
    });
  }

  /** Record an interrupt and let its target rest from then on. */
  async function hearInterrupt(target: string, reach: () => Promise<Response>) {
    interrupted.push(target);

    const wasWorking = busy.delete(target);

    const reply = await reach();

    // The stand-in rests, so its reply says that nothing was interrupted. The product reads from
    // this reply whether the target was working, so it has to say so for a working one.
    return wasWorking ? workingReply(reply) : reply;
  }

  /** Answer for the shown sessions and send every other request to the service. */
  async function showTree(request: Request, sendOn: () => Promise<Response>) {
    /** Send the request on. The service knows no invented session, so the stand-in answers. */
    function reach() {
      return addressesInvented(request) ? send(readdressed(request, standIn)) : sendOn();
    }

    const query = listQuery(request);

    const page = query ? answerList(query) : undefined;

    if (page) {
      return page;
    }

    const target = interruptTarget(request);

    if (target !== undefined) {
      return hearInterrupt(target, reach);
    }

    const reply = await reach();

    return readsPath(request, /^\/api\/session\/active$/u) ? addWorking(reply) : reply;
  }

  return {
    options: interceptedOptions(options, showTree),
    interrupted,
  };
}
