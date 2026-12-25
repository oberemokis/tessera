import { isDeepStrictEqual } from "node:util";
import { Effect, Predicate, Schema as S } from "effect";
import { type Field, type Found, type NativeRequest, type Reply, Shown } from "../core/decision.ts";
import type { DecisionAdapter, SentReply } from "./decisions.ts";
import type { assignment, remote } from "./opencode.ts";
import { uncertain } from "./operations.ts";
import type { RuntimeFailure, Target } from "./runtime.ts";

/** Everything that the adapter shares between its operations. */
type Assignment = ReturnType<typeof assignment>;

/** Borrow what the adapter owns, so that every request keeps its rules and limits. */
type Transport = Pick<
  Assignment,
  /** Send requests with the credentials of the adapter. */
  | "client"
  /** Check the version of the service and learn which process answers. */
  | "checkService"
  /** Check access before a request and again after its reply. */
  | "guard"
  /** Find the session of the target and refuse a changed one. */
  | "locate"
  /** Read every page of the history of one session. */
  | "readHistory"
> & {
  /** Bound one request and hide its transport error. */
  readonly remote: typeof remote;
};

/** Receive the session of the target with the service that holds it. */
type Located = NonNullable<Effect.Success<ReturnType<Assignment["locate"]>>>;

/** Name what an access rule is asked about. A host knows both names from the work itself. */
type Action =
  /** Read what waits and what became of it. */
  | "observe"
  /** Let the session go on, which a reply does like a prompt. */
  | "dispatch";

/** Supply what `find` takes: a sent reply, or a request alone. */
type Lookup = Parameters<DecisionAdapter["find"]>[0];

/** Receive the only two decisions about a permission that Tessera sends. */
type PermissionDecision = Extract<
  Reply,
  {
    /** Select the reply to a permission request. */
    readonly kind: "permission";
  }
>["decision"];

/** Require text with at least one character other than whitespace. */
const text = S.String.check(S.isPattern(/\S/u));

/** The IDs that every form and every permission request has. */
const nativeKey = {
  /** Identify the request within its session. */
  id: text,

  /** Identify the session that waits. */
  sessionID: text,
};

/** Describe an offered choice. */
const choiceFields = S.Struct({
  /** Supply the text that a person reads. */
  label: S.String,

  /** Supply the text that the service takes. An absent key means that it takes the label. */
  value: S.optionalKey(S.String),
});

/** Receive an offered choice. */
type Choice = typeof choiceFields.Type;

/** The service takes exactly the text that a person reads. */
function sendsItsLabel({ label, value }: Choice) {
  return value === undefined || value === label;
}

/** Refuse a choice with two texts, because a client sees only one text for each choice. */
const choice = choiceFields.check(S.makeFilter(sendsItsLabel));

/** Describe a field that takes text. Any other type of field has no form in Tessera. */
const choiceField = S.Struct({
  /** Name the field in an answer. */
  key: S.String,

  /** Tell how many texts the field takes. */
  type: S.Literals([
    /** The field takes one text. */
    "string",
    /** The field takes a list of texts. */
    "multiselect",
  ]),

  /** Supply a short heading. */
  title: S.optionalKey(S.String),

  /** Supply the longer text beside the field. */
  description: S.optionalKey(S.String),

  /** List the offered choices. An absent key means that nothing is offered. */
  options: S.optionalKey(S.Array(choice)),

  /** Take a text outside the choices as well. */
  custom: S.optionalKey(S.Boolean),
});

/** Receive a field that takes text. */
type ChoiceField = typeof choiceField.Type;

/** Describe the form of the question tool. Every other form belongs to the host. */
const questionForm = S.Struct({
  /** Name the form and its session. */
  ...nativeKey,

  /** Supply the heading of the whole form. */
  title: S.String,

  /** Say what opened the form. */
  metadata: S.Struct({
    /** Only the question tool uses this kind. */
    kind: S.Literal("question"),
  }),

  /** List what the form asks for. */
  fields: S.Array(choiceField),
});

/** Describe a permission request that one tool call has caused. */
const toolPermission = S.Struct({
  /** Name the request and its session. */
  ...nativeKey,

  /** Name what the tool wants to do. */
  action: S.String,

  /** List what the action touches. */
  resources: S.Array(S.String),

  /** Name the tool call that waits. */
  source: S.Struct({
    /** Only a tool call has an input that a person can judge. */
    type: S.Literal("tool"),

    /** Identify the message that holds the call. */
    messageID: text,

    /** Identify the call within its message. */
    id: text,
  }),
});

/** Describe where a form stands. */
const formState = S.Union([
  /** The form waits for a reply. */
  S.Struct({
    /** Nobody has replied yet. */
    status: S.Literal("pending"),
  }),
  /** The form was answered. */
  S.Struct({
    /** The first answer won. */
    status: S.Literal("answered"),

    /** Hold that answer by the keys of the fields. */
    answer: S.Record(S.String, S.Unknown),
  }),
  /** The form was closed without an answer. */
  S.Struct({
    /** A dismissal and a native cancellation look the same. */
    status: S.Literal("cancelled"),
  }),
]);

/** Describe one form that the service still knows. */
const heldForm = S.Struct({
  /** Name the form and its session. */
  ...nativeKey,

  /** Say where the form stands. */
  state: formState,
});

/** Describe a tool call with the fields that tell its input and its end. */
const toolCall = S.Struct({
  /** Only a tool call has this type. */
  type: S.Literal("tool"),

  /** Identify the call within its message. */
  id: text,

  /** Describe the progress of the call. */
  state: S.Struct({
    /** Name the progress. */
    status: S.String,

    /** Hold the arguments of the call. */
    input: S.optionalKey(S.Unknown),

    /** Say why the call failed. */
    error: S.optionalKey(S.Unknown),
  }),
});

/** Receive a tool call whose relevant fields are checked. */
type ToolCall = typeof toolCall.Type;

/** Describe a reply of the model, which can call tools. */
const modelReply = S.Struct({
  /** Only a reply of the model has this type. */
  type: S.Literal("assistant"),

  /** Identify the message within its session. */
  id: text,

  /** Hold the parts of the reply. */
  content: S.Array(S.Unknown),
});

/** One tool call together with the message that holds it. */
type PlacedCall = {
  /** Identify the message. */
  readonly message: string;

  /** Hold the checked call. */
  readonly call: ToolCall;
};

/** What the service and the history tell about one request. */
type Report =
  /** The service holds the request. A waiting permission counts as a pending form here. */
  | typeof formState.Type
  /** The service does not hold the form. */
  | {
      /** Mark an unknown form. */
      readonly status: "missing";
    }
  /** The permission does not wait any more, and only the history can tell why. */
  | {
      /** Mark the end of a wait. */
      readonly status: "ended";

      /** List every call that has the input of the request. */
      readonly calls: readonly PlacedCall[];
    };

/** One open request in the terms of Tessera. */
type Translated =
  /** Tessera can show the request and answer it. */
  | NativeRequest
  /** Only the host can show the request. */
  | undefined;

/** Recognize a list. Its entries are checked one by one, because a strange one still waits. */
const isList = S.is(S.Array(S.Unknown));

/** Recognize any named request before its ID is compared. */
const hasNativeKey = S.is(S.Struct(nativeKey));

/** Recognize a form of the question tool. */
const isQuestionForm = S.is(questionForm);

/** Recognize a permission request of a tool call. */
const isToolPermission = S.is(toolPermission);

/** Recognize a form with its state. */
const isHeldForm = S.is(heldForm);

/** Recognize a reply of the model. */
const isModelReply = S.is(modelReply);

/** Recognize a tool call. */
const isToolCall = S.is(toolCall);

/** Recognize what a client can see. */
const isShown = S.is(Shown);

/** Recognize the error of a call that somebody refused. */
const isRejection = S.is(
  S.Union([
    /** The refusal carried a message for the model. */
    S.Struct({
      /** The service uses this type only for a refused permission. */
      type: S.Literal("permission.rejected"),
    }),
    /** The refusal carried no message and ended the turn. */
    S.Struct({
      /** An interruption and a shutdown have this type too. */
      type: S.Literal("aborted"),

      /** Only this text of OpenCode 2.5.1 tells a refusal from them. */
      message: S.Literal("The user declined this tool call"),
    }),
  ]),
);

/** The errors that say that the service does not hold a request. */
const missingErrorTags: ReadonlySet<unknown> = new Set([
  "FormNotFoundError",
  "PermissionNotFoundError",
]);

/** The report about a request that the service does not hold. */
const missing: Report = {
  status: "missing",
};

/** The report about a permission that still waits. */
const waiting: Report = {
  status: "pending",
};

/** Translate the error about an unknown request into a report. Any other error stays one. */
function reportMissing(error: unknown) {
  const isMissing = Predicate.hasProperty(error, "_tag") && missingErrorTags.has(error._tag);

  if (isMissing) {
    return missing;
  }

  throw error;
}

/** Name the process that answers. The wait of a request ends with this process. */
function instanceOf({ version, pid }: Located["info"]) {
  return `${version}:${pid}`;
}

/** Name the place of every request that one session holds. */
type Origin = Pick<
  NativeRequest,
  /** Name the tool. */
  | "source"
  /** Identify its process. */
  | "instance"
  /** Identify the session. */
  | "session"
>;

/** Name the place of the requests of a located session. */
function originOf({ info, session }: Located): Origin {
  return {
    source: "opencode",
    instance: instanceOf(info),
    session,
  };
}

/** Receive a request of any kind by its IDs. */
type NativeKey = {
  /** Identify the request within its session. */
  readonly id: string;

  /** Identify the session that waits. */
  readonly sessionID: string;
};

/** The reply describes exactly the requested form or permission. */
function isRequested({ session, request }: NativeRequest, { id, sessionID }: NativeKey) {
  return id === request && sessionID === session;
}

/** Build a request, or nothing if it belongs to another session or its text cannot be shown. */
function requestOf(origin: Origin, { id, sessionID }: NativeKey, shown: unknown): Translated {
  if (sessionID !== origin.session) {
    return undefined;
  }

  if (!isShown(shown)) {
    return undefined;
  }

  return {
    ...origin,
    request: id,
    shown,
  };
}

/** Read the text of a choice. */
function labelOf({ label }: Choice) {
  return label;
}

/** Join the texts beside a field. Its key stands in where the service names none. */
function describeField({ key, title, description }: ChoiceField) {
  const texts = [title, description].filter(Boolean);

  return texts.join(": ") || key;
}

/** Translate a field of a form. */
function fieldOf(field: ChoiceField): Field {
  const { key, type, options = [], custom } = field;

  const choices = options.map(labelOf);

  return {
    key,
    label: describeField(field),
    choices,
    // Without any choice only a free text can answer the field.
    freeText: custom === true || choices.length === 0,
    many: type === "multiselect",
  };
}

/** Translate a listed form, or return nothing if only the host can show it. */
function questionOf(origin: Origin, form: unknown): Translated {
  if (!isQuestionForm(form)) {
    return undefined;
  }

  return requestOf(origin, form, {
    kind: "question",
    title: form.title,
    fields: form.fields.map(fieldOf),
  });
}

/** List the tool calls of one message. Only a reply of the model has any. */
function callsOf(message: unknown): readonly PlacedCall[] {
  if (!isModelReply(message)) {
    return [];
  }

  const { id, content } = message;

  /** Keep the message ID beside the call. */
  function place(call: ToolCall): PlacedCall {
    return {
      message: id,
      call,
    };
  }

  return content.filter(isToolCall).map(place);
}

/** Order two fields of an object by the code units of their keys, which never are equal. */
function compareFields([left]: [string, unknown], [right]: [string, unknown]) {
  return left < right ? -1 : 1;
}

/** Give an object sorted keys while it is written as JSON. Any other value stays. */
function withSortedKeys(_key: string, value: unknown) {
  if (!Predicate.isObject(value)) {
    return value;
  }

  return Object.fromEntries(Object.entries(value).toSorted(compareFields));
}

/** Write the input of a call as JSON in which the order of the keys has no effect. */
function canonicalInput({ call }: PlacedCall) {
  return JSON.stringify(call.state.input, withSortedKeys);
}

/** Translate a listed permission request, or return nothing if only the host can show it. */
function permissionOf(origin: Origin, calls: readonly PlacedCall[], entry: unknown): Translated {
  if (!isToolPermission(entry)) {
    return undefined;
  }

  const { action, resources, source } = entry;

  /** The request waits for this call. */
  function isSource({ message, call }: PlacedCall) {
    return message === source.messageID && call.id === source.id;
  }

  const placed = calls.find(isSource);

  // Without the call nobody could see what the permission allows.
  if (placed === undefined) {
    return undefined;
  }

  return requestOf(origin, entry, {
    kind: "permission",
    action,
    resources,
    input: canonicalInput(placed),
  });
}

/** Tessera can show the request. */
function isShowable(request: Translated): request is NativeRequest {
  return request !== undefined;
}

/** Keep the requests that Tessera can show and only count all others. */
function separate(translated: readonly Translated[]) {
  const requests = translated.filter(isShowable);

  return {
    requests,
    hostOnly: translated.length - requests.length,
  };
}

/** Read the reply of a lookup, or nothing if nobody has claimed one. */
function sentReply(lookup: Lookup): Reply | undefined {
  return "reply" in lookup ? lookup.reply : undefined;
}

/** Read the sent decision about a permission, or nothing without one. */
function sentDecision(lookup: Lookup) {
  const reply = sentReply(lookup);

  return reply?.kind === "permission" ? reply.decision : undefined;
}

/** Compare the winning answer of a form with the lookup. */
function compareAnswer(answer: unknown, lookup: Lookup): Found {
  const reply = sentReply(lookup);

  const isSent = reply?.kind === "answer" && isDeepStrictEqual(reply.values, answer);

  return isSent ? "same" : "other";
}

/** Compare the closing of a form with the lookup. Only a sent dismissal asks for this end. */
function compareCancellation(lookup: Lookup): Found {
  return sentReply(lookup)?.kind === "dismiss" ? "same" : "cancelled";
}

/**
 * Read the decision that one call proves, or nothing if it proves none. A running call proves none:
 * the service writes a rejection down only after the whole step, and until then the call looks as
 * if it runs.
 */
function provenDecision({ call }: PlacedCall): PermissionDecision | undefined {
  const { status, error } = call.state;

  if (status === "completed") {
    return "once";
  }

  return isRejection(error) ? "reject" : undefined;
}

/** Read the decision that every call proves, or nothing if they do not agree on one. */
function agreedDecision(calls: readonly PlacedCall[]) {
  const decisions = new Set(calls.map(provenDecision));

  const [decision] = decisions;

  return decisions.size === 1 ? decision : undefined;
}

/** The history shows no end of the call yet. */
function isRunning({ call }: PlacedCall) {
  return call.state.status === "running";
}

/** Judge a permission whose end the history does not prove. */
function judgeUnproven(calls: readonly PlacedCall[], lookup: Lookup, sameInstance: boolean): Found {
  // The wait lived in one process. A later one can neither hold it nor learn its outcome.
  if (!sameInstance) {
    return "gone";
  }

  // Tessera has sent nothing, so whoever ended the wait of a running call was somebody else.
  const isDecidedElsewhere = sentReply(lookup) === undefined && calls.some(isRunning);

  return isDecidedElsewhere ? "other" : "unknown";
}

/**
 * Judge a permission that does not wait any more by the effect on its call. This proves the effect
 * alone. It never tells who decided, so another client can have sent the same decision.
 */
function judgeCalls(calls: readonly PlacedCall[], lookup: Lookup, sameInstance: boolean): Found {
  const decision = agreedDecision(calls);

  if (decision === undefined) {
    return judgeUnproven(calls, lookup, sameInstance);
  }

  return decision === sentDecision(lookup) ? "same" : "other";
}

/** Judge what the service and the history tell about a request. */
function judgeReport(report: Report, lookup: Lookup, sameInstance: boolean): Found {
  switch (report.status) {
    case "pending":
      return "open";
    case "answered":
      return compareAnswer(report.answer, lookup);
    case "cancelled":
      return compareCancellation(lookup);
    case "missing":
      return "gone";
    case "ended":
      return judgeCalls(report.calls, lookup, sameInstance);
  }
}

/** The value of one field in a request body. */
type BodyValue =
  /** The value of a field that takes one text. */
  | string
  /** The values of a field that takes several. */
  | string[];

/** Copy one field of an answer, because a request body takes no read-only list. */
function copyField([key, value]: [string, BodyValue | readonly string[]]): [string, BodyValue] {
  return [key, typeof value === "string" ? value : [...value]];
}

/**
 * Reach the questions and permission requests of one OpenCode session. A question is reported with
 * the answer that won. OpenCode forgets a permission as soon as somebody decides it. A reply that it
 * took is the winner. Without that answer the outcome comes from the ended tool call: this proves
 * the effect of the decision, but not who caused it.
 *
 * A request does not name its tool call. The call is found again by its input, and calls with the
 * same input prove a decision only if they agree on it.
 * @param target Operation whose session holds the requests.
 * @param transport Client, access rules and reads of the adapter.
 * @returns The adapter for the session of this target alone.
 */
export function openCodeDecisions(target: Target, transport: Transport): DecisionAdapter {
  const { client, checkService, guard, locate, readHistory, remote: bounded } = transport;

  /**
   * Hold the retry IDs of the permission replies that OpenCode took through this adapter. It takes
   * only the first decision and reports every later one as not found, so a success proves the winner
   * before the history does.
   */
  const accepted = new Set<string>();

  /** OpenCode took this very reply. */
  function wasAccepted(lookup: Lookup) {
    return "retry" in lookup && accepted.has(lookup.retry);
  }

  /** Send one request under the access rule of its action and the common deadline. */
  function send<A>(action: Action, request: (signal: AbortSignal) => Promise<A>) {
    const whileAllowed = guard(target, action);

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

  /** Find the session of the target. A fork is refused, because its history began elsewhere. */
  const locateOwn = Effect.fn(function* (action: Action) {
    const located = yield* locate(target, action);

    if (!located) {
      return yield* uncertain;
    }

    if (located.isFork) {
      return yield* uncertain;
    }

    return located;
  });

  /** Refuse a request of any other session than the one of the target. */
  const requireOwn = Effect.fn(function* (action: Action, { session }: NativeRequest) {
    const located = yield* locateOwn(action);

    if (located.session !== session) {
      return yield* uncertain;
    }
  });

  /** Read a list of open requests. An unreadable list never means that nothing waits. */
  const readList = Effect.fn(function* (request: (signal: AbortSignal) => Promise<unknown>) {
    const entries = yield* send("observe", request);

    if (!isList(entries)) {
      return yield* uncertain;
    }

    return entries;
  });

  /** Read the forms that the session holds open. */
  function readForms(sessionID: string) {
    /** Request the open forms. */
    function requestForms(signal: AbortSignal) {
      return client.session.form.list(
        {
          sessionID,
        },
        {
          signal,
        },
      );
    }

    return readList(requestForms);
  }

  /** Read the permission requests that the session holds open. */
  function readPermissions(sessionID: string) {
    /** Request the open permission requests. */
    function requestPermissions(signal: AbortSignal) {
      return client.permission.list(
        {
          sessionID,
        },
        {
          signal,
        },
      );
    }

    return readList(requestPermissions);
  }

  /** Read every tool call of the session in its order. */
  const readCalls = Effect.fn(function* (sessionID: string) {
    const messages = yield* readHistory(sessionID, guard(target, "observe"));

    return messages.flatMap(callsOf);
  });

  /** Translate the open permission requests. Without any the history is not read. */
  const translatePermissions = Effect.fn(function* (origin: Origin) {
    const entries = yield* readPermissions(origin.session);

    if (entries.length === 0) {
      return [];
    }

    // Read after the list, so that the call of every listed request is already in the history.
    const calls = yield* readCalls(origin.session);

    /** Translate one request with the calls of the session. */
    function translate(entry: unknown) {
      return permissionOf(origin, calls, entry);
    }

    return entries.map(translate);
  });

  const list = Effect.gen(
    /** Read what the session holds open and separate what Tessera can show. */
    function* listOpen() {
      const located = yield* locateOwn("observe");

      const origin = originOf(located);

      const forms = yield* readForms(origin.session);

      const permissions = yield* translatePermissions(origin);

      /** Translate one form. */
      function translate(form: unknown) {
        return questionOf(origin, form);
      }

      return separate([...forms.map(translate), ...permissions]);
    },
  );

  /** Ask where one form stands. */
  const readForm = Effect.fn(function* (request: NativeRequest) {
    /** Request the form with its state. */
    function requestForm(signal: AbortSignal) {
      const reply = client.session.form.get(
        {
          sessionID: request.session,
          formID: request.request,
        },
        {
          signal,
        },
      );

      // A missing form is an answer too, so access is checked again before it is used.
      return reply.catch(reportMissing);
    }

    const form: unknown = yield* send("observe", requestForm);

    if (form === missing) {
      return missing;
    }

    if (!isHeldForm(form)) {
      return yield* uncertain;
    }

    if (!isRequested(request, form)) {
      return yield* uncertain;
    }

    return form.state;
  });

  /** Ask whether one permission request still waits, or read the calls that tell its end. */
  const readPermission = Effect.fn(function* (request: NativeRequest, input: string) {
    /** Request the permission request itself. */
    function requestPermission(signal: AbortSignal) {
      const reply = client.permission.get(
        {
          sessionID: request.session,
          requestID: request.request,
        },
        {
          signal,
        },
      );

      return reply.catch(reportMissing);
    }

    const permission: unknown = yield* send("observe", requestPermission);

    if (permission === missing) {
      // Read only after the wait has ended. An earlier history could not show the end of the call.
      const calls = yield* readCalls(request.session);

      /** The call has the input that the request shows. */
      function hasShownInput(placed: PlacedCall) {
        return canonicalInput(placed) === input;
      }

      const ended: Report = {
        status: "ended",
        calls: calls.filter(hasShownInput),
      };

      return ended;
    }

    if (!hasNativeKey(permission)) {
      return yield* uncertain;
    }

    if (!isRequested(request, permission)) {
      return yield* uncertain;
    }

    return waiting;
  });

  /** Read what is known about one request of either kind. */
  function readReport(request: NativeRequest): Effect.Effect<Report, RuntimeFailure> {
    const { shown } = request;

    return shown.kind === "question" ? readForm(request) : readPermission(request, shown.input);
  }

  /** Tell what became of one request without changing it. */
  const find = Effect.fn(function* (lookup: Lookup) {
    const { request } = lookup;

    yield* requireOwn("observe", request);

    const report = yield* readReport(request);

    // Asked last. If the original process still answers now, it also gave every reply before.
    const info = yield* checkService(target, "observe");

    const sameInstance = instanceOf(info) === request.instance;

    return {
      found: wasAccepted(lookup) ? "same" : judgeReport(report, lookup, sameInstance),
      sameInstance,
    };
  });

  /**
   * Send a claimed reply. OpenCode takes no retry ID, but it keeps the first reply to a request, so
   * a repeat changes nothing.
   */
  const reply = Effect.fn(function* ({ request, reply: claimed, retry }: SentReply) {
    yield* requireOwn("dispatch", request);

    const { session: sessionID, request: id } = request;

    /** Choose the request that sends this kind of reply. */
    function sendClaimed(signal: AbortSignal): Promise<unknown> {
      switch (claimed.kind) {
        case "answer":
          return client.session.form.reply(
            {
              sessionID,
              formID: id,
              answer: Object.fromEntries(Object.entries(claimed.values).map(copyField)),
            },
            {
              signal,
            },
          );
        case "dismiss":
          return client.session.form.cancel(
            {
              sessionID,
              formID: id,
            },
            {
              signal,
            },
          );
        case "permission":
          return client.permission.reply(
            {
              sessionID,
              requestID: id,
              decision: claimed.decision,
            },
            {
              signal,
            },
          );
      }
    }

    yield* send("dispatch", sendClaimed);

    if (claimed.kind === "permission") {
      accepted.add(retry);
    }
  });

  return {
    replies: new Set<Reply["kind"]>(["answer", "permission", "dismiss"]),
    list,
    find,
    reply,
  };
}
