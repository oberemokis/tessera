import { Option, Schema as S } from "effect";

/** Report what the event file of one session says about its end. */
export type Ending =
  /** The session reports a success. No other ending has a reference. */
  | {
      /** Receive the ending of a successful session. */
      readonly state: "completed";

      /** Receive the session and the UUID of its result event, joined by a colon. */
      readonly reference: string;
    }
  /** The session reports no success, or the file cannot prove one. */
  | {
      /** Receive the ending of a refused file or an unsuccessful session. */
      readonly state: "failed";
    }
  /** The session reports that it was interrupted. */
  | {
      /** Receive the ending of an interrupted session. */
      readonly state: "cancelled";
    }
  /** The file holds no result yet. It does not say whether the session still runs. */
  | {
      /** Receive the ending of a file that can still grow. */
      readonly state: "open";
    };

/** Describe the session that the event file has to belong to. */
type ExpectedSession = {
  /** Supply the UUID that the session was started with. */
  readonly session: string;

  /** List every tool that the session may have. It can have fewer. */
  readonly tools: readonly string[];
};

/** Receive the keys that tell the kinds of events apart. Every other key stays unread. */
const ClaudeEvent = S.Struct({
  /** Receive the type, which every event has. */
  type: S.String,

  /** Receive the subtype. Only that of a system event is compared, so any value is accepted. */
  subtype: S.optionalKey(S.Unknown),
});

/** Receive the first event, which shows what the session was really given. */
const FirstEvent = S.Struct({
  /** Only a system event can be the first one. */
  type: S.Literal("system"),

  /** Only this subtype marks the first event. */
  subtype: S.Literal("init"),

  /** Receive the UUID of the session. */
  session_id: S.String,

  /** List the connected MCP servers. Only their number is used. */
  mcp_servers: S.Array(S.Unknown),

  /** List the names of the available tools. */
  tools: S.Array(S.String),
});

/**
 * Receive the result without the answer and without the text of an error. The keys that only a
 * success needs accept any value, because an interrupted session counts whatever they say.
 */
const ResultEvent = S.Struct({
  /** Only this type ends a session. */
  type: S.Literal("result"),

  /** Receive the UUID of the session. */
  session_id: S.String,

  /** Receive why the session ended. */
  terminal_reason: S.String,

  /** Receive the kind of the result. An unknown model also reports `success` here. */
  subtype: S.optionalKey(S.Unknown),

  /** Receive whether the session reports an error. */
  is_error: S.optionalKey(S.Unknown),

  /** Receive the UUID of this event. */
  uuid: S.optionalKey(S.Unknown),
});

/** Read a text as JSON. Any other text gives no value. */
const decodeJson = S.decodeUnknownOption(S.fromJsonString(S.Unknown));

/** Check a parsed line against the keys that every event has. */
const matchesEvent = S.is(ClaudeEvent);

/** Read the first event. One without its lists gives no value. */
const decodeFirst = S.decodeUnknownOption(FirstEvent);

/** Read the result. One without a session or a reason gives no value. */
const decodeResult = S.decodeUnknownOption(ResultEvent);

/** Accept a text that can identify the result event. */
const isIdentifier = S.is(S.NonEmptyString);

/** End an attempt whose file proves no success. It gives no reason, which could quote the file. */
const failed: Ending = {
  state: "failed",
};

/** End an attempt that was interrupted. */
const cancelled: Ending = {
  state: "cancelled",
};

/** Leave an attempt without a result undecided. */
const open: Ending = {
  state: "open",
};

/** End a successful attempt. The reference names the evidence and does not contain it. */
function completed(session: string, uuid: string): Ending {
  return {
    state: "completed",
    reference: `${session}:${uuid}`,
  };
}

/** List the lines that end with a line feed. The rest is still being written. */
function completeLines(text: string) {
  return text.split("\n").slice(0, -1);
}

/** Parse one line. Without JSON it gives `undefined`, which is never an event. */
function parseLine(line: string): unknown {
  return Option.getOrUndefined(decodeJson(line));
}

/** Recognize an object with a text `type`. */
function isEvent(value: unknown): value is typeof ClaudeEvent.Type {
  return matchesEvent(value);
}

/** Read every complete line, or give null if one of them is not an event. */
function readEvents(text: string) {
  const values = completeLines(text).map(parseLine);

  return values.every(isEvent) ? values : null;
}

/** Recognize the event that a session starts with. */
function isFirst({ type, subtype }: typeof ClaudeEvent.Type) {
  return type === "system" && subtype === "init";
}

/** Select the events that decide about the ending. All others stay unread. */
function isDecisive(event: typeof ClaudeEvent.Type) {
  return isFirst(event) || event.type === "result";
}

/** Accept a list that names no tool outside of the expected ones. */
function hasOnlyExpectedTools(listed: readonly string[], expected: readonly string[]) {
  /** Look for one listed tool among the expected ones. */
  function isExpected(tool: string) {
    return expected.includes(tool);
  }

  return listed.every(isExpected);
}

/** Accept a first event of the expected session that has no MCP server and no further tool. */
function isExpectedStart(event: unknown, { session, tools }: ExpectedSession) {
  const first = decodeFirst(event);

  if (Option.isNone(first)) {
    return false;
  }

  const { session_id: startedSession, mcp_servers: servers, tools: listed } = first.value;

  return startedSession === session && servers.length === 0 && hasOnlyExpectedTools(listed, tools);
}

/** Recognize a success. No single key proves one, because an API error keeps the subtype. */
function isSuccess({
  subtype,
  is_error: isError,
  terminal_reason: reason,
}: typeof ResultEvent.Type) {
  return subtype === "success" && isError === false && reason === "completed";
}

/** Judge the event that follows an accepted first one. A second first event fails here as well. */
function judgeResult(event: unknown, session: string): Ending {
  const decoded = decodeResult(event);

  if (Option.isNone(decoded)) {
    return failed;
  }

  const result = decoded.value;

  // The result of another session says nothing about this one, not even that it was interrupted.
  if (result.session_id !== session) {
    return failed;
  }

  // An interrupted session also reports an error, so ask this before the question for a success.
  if (result.terminal_reason.startsWith("aborted")) {
    return cancelled;
  }

  if (!isSuccess(result)) {
    return failed;
  }

  const { uuid } = result;

  // Without its own name the result cannot serve as evidence.
  if (!isIdentifier(uuid)) {
    return failed;
  }

  return completed(session, uuid);
}

/**
 * Read how a session ended from the text of its event file. Only complete lines count, and a file
 * with a defect fails even if it reports a success. The ending contains neither the answer of the
 * model nor the text of an error.
 */
export function readEnding(text: string, expected: ExpectedSession): Ending {
  const events = readEvents(text);

  if (events === null) {
    return failed;
  }

  const [first, result, ...surplus] = events.filter(isDecisive);

  if (first === undefined) {
    return open;
  }

  // A result in the first place is refused here, because nothing shows what its session was given.
  if (!isExpectedStart(first, expected)) {
    return failed;
  }

  if (result === undefined) {
    return open;
  }

  // A second result or first event leaves unclear which one belongs to the attempt.
  if (surplus.length > 0) {
    return failed;
  }

  return judgeResult(result, expected.session);
}
