import { Effect, Schema as S } from "effect";
import { type Found, judgeReply, type NativeRequest, type Reply, Shown } from "../core/decision.ts";
import type { DecisionAdapter, SentReply } from "./decisions.ts";
import { uncertain, unknownOperationOutcome } from "./operations.ts";
import { observeWorker, type OrcaAnswer, type OrcaCommand, type OrcaWorker } from "./orca-work.ts";
import { RuntimeFailure } from "./runtime.ts";
import type { WorkObservation } from "./work.ts";

/** Name what an access rule is asked about. */
type Action =
  /** Read what waits and what became of it. */
  | "observe"
  /** Let the worker go on, which an answer does. */
  | "dispatch";

/** Supply what a trusted host knows about one supervised worker. */
type Binding = {
  /** Run one command of the Orca that holds the run. */
  readonly command: OrcaCommand;

  /** Supply the enrolled worker. Questions of any other dispatch stay out of reach. */
  readonly worker: OrcaWorker;

  /** Identify the terminal of the coordinator, which reads and answers for the run. */
  readonly coordinator: string;

  /** Tell whether the access to one action stands at the moment of the call. */
  readonly allow: (action: Action) => boolean;
};

/** Supply what `find` takes: a sent reply, or a request alone. */
type Lookup = Parameters<DecisionAdapter["find"]>[0];

/** Receive what the adapter reports about one request. */
type Finding = Effect.Success<ReturnType<DecisionAdapter["find"]>>;

/** Receive what the worker holds open. */
type OpenRequests = Effect.Success<DecisionAdapter["list"]>;

/** Say whether the worker can still take an answer. */
type Wait = Extract<
  Found,
  /** The worker can take an answer. */
  | "open"
  /** The worker has settled or exited. */
  | "gone"
  /** Orca describes the dispatch in a word that Tessera does not know. */
  | "unknown"
>;

/** Name a command of Orca that this adapter writes itself. */
type CommandName =
  /** List the messages of a run. */
  | "check"
  /** Show what Orca recorded under one retry ID. */
  | "request-show"
  /** Answer one question. */
  | "reply";

/** Decode the standard output of one command. Its error can quote Orca and must not leave. */
type Decode<A> = (stdout: string) => Effect.Effect<A, unknown>;

/** Refuse an operation whose access does not stand. */
const denied = new RuntimeFailure({
  reason: "Denied",
});

/** Refuse a reply that Orca cannot carry. No command has left. */
const notSent = new RuntimeFailure({
  reason: "Unavailable",
});

/** Report on a request of another run or dispatch, about which the enrolled worker says nothing. */
const foreignFinding: Finding = {
  found: "unknown",
  sameInstance: false,
};

/** Report that nothing can take an answer any more. */
const nothingOpen: OpenRequests = {
  requests: [],
  hostOnly: 0,
};

/** Name the only field of a question. Orca takes one text and has no name for it. */
const answerKey = "answer";

/** Name the only type of message that waits for an answer. */
const questionType = "question";

/** Describe a question of a worker. */
const question = S.Struct({
  /** Identify the message. A blank ID could not be answered. */
  id: S.String.check(S.isPattern(/\S/u)),

  /** Only a question has this type. */
  type: S.Literal(questionType),

  /** Name the sender. Orca writes this handle itself, unlike the payload. */
  from_handle: S.String,

  /** Supply the question itself. */
  body: S.String,

  /** Receive the details of the sender, which Orca passes on as JSON text. */
  payload: S.fromJsonString(
    S.Struct({
      /** Name the dispatch that asked. The sender writes this, so alone it proves nothing. */
      dispatchId: S.String,

      /** List the offered answers. An absent key and an empty list both mean that there are none. */
      options: S.optionalKey(S.Array(S.String)),
    }),
  ),
});

/** Receive a question of a worker. */
type Question = typeof question.Type;

/** The message is no question, so nobody waits for an answer to it. */
function isOtherType(type: string) {
  return type !== questionType;
}

/** Describe any other message. Its payload can be anything, so only the type is read. */
const otherMessage = S.Struct({
  /** Refuse the type of a question, so that a malformed question fails instead of being skipped. */
  type: S.String.check(S.makeFilter(isOtherType)),
});

/** Describe one unread message of the run. */
const unreadMessage = S.Union([
  /** A worker asks something. */
  question,
  /** A message of any other type. */
  otherMessage,
]);

/** Receive one unread message of the run. */
type UnreadMessage = typeof unreadMessage.Type;

/** Recognize a question among the decoded messages. */
const isQuestion = S.is(question);

/** Recognize what a client can see and PostgreSQL can hold. */
const isShown = S.is(Shown);

/** Read the unread messages of a run. */
const decodeUnread = S.decodeUnknownEffect(
  S.fromJsonString(
    S.Struct({
      /** Orca sets this to true only for a successful command. */
      ok: S.Literal(true),

      /** Receive the answer of `check`. */
      result: S.Struct({
        /** List the messages in the order of Orca. */
        messages: S.Array(unreadMessage),
      }),
    }),
  ),
);

/** Read what Orca recorded under a retry ID. */
const decodeRecord = S.decodeUnknownEffect(
  S.fromJsonString(
    S.Struct({
      /** Orca sets this to true only for a successful command. */
      ok: S.Literal(true),

      /** Receive the answer of `request-show`. */
      result: S.Struct({
        /** Name the state of the record. Any other state proves nothing and is refused. */
        state: S.Literals([
          /** Orca applied the request. */
          "completed",
          /** Orca has no record. A refused reply leaves none either, so this proves no absence. */
          "absent",
        ]),
      }),
    }),
  ),
);

/** Receive the state of a record. */
type RecordState = Effect.Success<ReturnType<typeof decodeRecord>>["result"]["state"];

/** Read the receipt of an accepted reply. */
const decodeReceipt = S.decodeUnknownEffect(
  S.fromJsonString(
    S.Struct({
      /** Orca sets this to true only for a successful command. */
      ok: S.Literal(true),

      /** Receive the answer of `reply`. */
      result: S.Struct({
        /** Describe the question after the reply. */
        question: S.Struct({
          /** Any other status is no accepted reply. */
          status: S.Literal("answered"),
        }),
      }),
    }),
  ),
);

/** Name a refusal that tells what became of the question. Any other code proves nothing. */
const refusalCode = S.Literals([
  /** Another answer was first. */
  "answer_conflict",
  /** The dispatch takes no answer any more. */
  "dispatch_inactive",
]);

/** Translate each refusal into what it proves. */
const refusalFindings: Readonly<Record<typeof refusalCode.Type, Found>> = {
  answer_conflict: "other",
  dispatch_inactive: "gone",
};

/** Read the refusal of a reply. Its other fields quote the question and the text. */
const decodeRefusal = S.decodeUnknownEffect(
  S.fromJsonString(
    S.Struct({
      /** Orca sets this to false only for a refused command. */
      ok: S.Literal(false),

      /** Describe the refusal. */
      error: S.Struct({
        /** Name the reason. */
        code: refusalCode,
      }),
    }),
  ),
);

/** Write the arguments of one command. */
function argumentsFor(name: CommandName, options: readonly string[]) {
  return ["orchestration", name, ...options, "--environment", "local", "--json"];
}

/**
 * Decode the output of a successful command.
 * @param answer Exit code and output of the command.
 * @param decode Reads the expected body.
 * @returns The decoded body, or an unknown outcome without any text of Orca.
 */
function decodeSuccess<A>(
  { exitCode, stdout }: OrcaAnswer,
  decode: Decode<A>,
): Effect.Effect<A, RuntimeFailure> {
  // The output of a failed command can still look like a whole answer.
  if (exitCode !== 0) {
    return Effect.fail(uncertain);
  }

  // The error of the schema can quote the output, so it is replaced.
  return decode(stdout).pipe(Effect.mapError(unknownOperationOutcome));
}

/** The request belongs to the enrolled worker. */
function isOwnRequest({ instance, session }: NativeRequest, { runId, dispatchId }: OrcaWorker) {
  return instance === runId && session === dispatchId;
}

/** The dispatch of the enrolled worker sent the question and names itself in it. */
function isAskedBy({ dispatchId }: OrcaWorker, { from_handle: sender, payload }: Question) {
  const isNamed = payload.dispatchId === dispatchId;

  // The sender writes the payload and can name any dispatch there, but Orca writes the handle.
  const isSender = sender === `dispatch:${dispatchId}`;

  return isNamed && isSender;
}

/** Translate a question. Orca keeps it on disk for the run and the dispatch, so they name it. */
function requestOf(
  { id, body, payload }: Question,
  { runId, dispatchId }: OrcaWorker,
): NativeRequest {
  const { options: choices = [] } = payload;

  return {
    source: "orca",
    instance: runId,
    session: dispatchId,
    request: id,
    shown: {
      kind: "question",
      title: body,
      fields: [
        {
          key: answerKey,
          label: "Answer",
          choices,
          // Orca would take any text for any question. Tessera holds the reply to the options.
          freeText: choices.length === 0,
          many: false,
        },
      ],
    },
  };
}

/** Tessera can store and show every text of the request. */
function isShowable({ shown }: NativeRequest) {
  return isShown(shown);
}

/** Translate the questions, and only count those that Tessera cannot show. */
function openRequests(questions: readonly Question[], worker: OrcaWorker): OpenRequests {
  /** Translate one question of the worker. */
  function translate(asked: Question) {
    return requestOf(asked, worker);
  }

  const requests = questions.map(translate).filter(isShowable);

  return {
    requests,
    hostOnly: questions.length - requests.length,
  };
}

/** A question with this ID is unread. */
function isUnread(questions: readonly Question[], id: string) {
  /** Compare the ID of one question. */
  function hasId(asked: Question) {
    return asked.id === id;
  }

  return questions.some(hasId);
}

/** Judge whether the worker can still take an answer. */
function waitOf(observation: WorkObservation): Wait {
  // An ended process takes no answer, whatever Orca says about its dispatch.
  if (observation.process === "exited") {
    return "gone";
  }

  switch (observation.outcome) {
    case "pending":
      return "open";
    case "unknown":
      return "unknown";
    case "succeeded":
    case "failed":
    case "cancelled":
      return "gone";
  }
}

/** Read the text that Orca can carry, or nothing if the reply must not leave. */
function textToSend(shown: Shown, reply: Reply) {
  // A question also takes a dismissal, but Orca has no command for one.
  if (reply.kind !== "answer") {
    return undefined;
  }

  // Orca does not compare the text with the options, so nothing behind this line would.
  if (judgeReply(shown, reply) !== "ok") {
    return undefined;
  }

  const text = reply.values[answerKey];

  return typeof text === "string" ? text : undefined;
}

/** Write the arguments that answer one question under the saved retry ID. */
function replyArguments(id: string, text: string, coordinator: string, retry: string) {
  return argumentsFor("reply", [
    "--id",
    id,
    // As an argument of its own, a text with leading dashes would pass for an option of Orca.
    `--body=${text}`,
    "--from",
    coordinator,
    "--retry-request",
    retry,
    "--full",
  ]);
}

/**
 * Reach the questions of one supervised Orca worker. Orca keeps a question unread after its worker
 * has ended, so an unread question counts as open only while the worker can take an answer.
 *
 * Orca records an accepted reply under its retry ID, which proves a lost one. It does not record a
 * refusal. The adapter remembers those itself, so another adapter for this worker knows none.
 * @param binding Command, enrolled worker, coordinator terminal and access rule of the host.
 * @returns The adapter for the questions of this worker alone. It can send only answers.
 */
export function orcaDecisions({ command, worker, coordinator, allow }: Binding): DecisionAdapter {
  /** Hold what a refusal proved, by the retry ID of the refused reply. */
  const refusals = new Map<string, Found>();

  /** Refuse to go on unless the access stands now. */
  const requireAccess = Effect.fn(function* (action: Action) {
    if (!allow(action)) {
      return yield* denied;
    }
  });

  /** Run one reading command. */
  const observe = Effect.fn(function* (args: readonly string[]) {
    yield* requireAccess("observe");

    const answer = yield* command(args);

    // The access can end during the command. Its text must not leave the adapter then.
    yield* requireAccess("observe");

    return answer;
  });

  /** The enrolled worker asked this question. */
  function isOwnQuestion(message: UnreadMessage): message is Question {
    return isQuestion(message) && isAskedBy(worker, message);
  }

  const readQuestions = Effect.gen(
    /** Read the unread questions of the worker. */
    function* readUnread() {
      // Without `--peek` the command would take the messages away from the coordinator.
      const answer = yield* observe(
        argumentsFor("check", [
          "--peek",
          "--run",
          worker.runId,
          "--terminal",
          coordinator,
          "--full",
        ]),
      );

      const { result } = yield* decodeSuccess(answer, decodeUnread);

      return result.messages.filter(isOwnQuestion);
    },
  );

  const list = Effect.gen(
    /** Read the questions and then whether the worker still waits for an answer to them. */
    function* listOpen() {
      const questions = yield* readQuestions;

      // Read last. A worker that can take an answer now could also take it when the list was read.
      const wait = waitOf(yield* observeWorker(observe, worker));

      if (wait === "unknown") {
        return yield* uncertain;
      }

      return wait === "open" ? openRequests(questions, worker) : nothingOpen;
    },
  );

  /** Judge a question by the unread messages and the worker. */
  const findQuestion = Effect.fn(function* (id: string) {
    const questions = yield* readQuestions;

    // Read in every case, so that a finding always rests on a usable answer about the worker.
    const wait = waitOf(yield* observeWorker(observe, worker));

    // A check without `--peek` also takes a question off the list, so this proves no answer.
    return isUnread(questions, id) ? wait : "unknown";
  });

  /** Read the state that Orca recorded under a retry ID. */
  const readRecord = Effect.fn(function* (retry: string) {
    const answer = yield* observe(argumentsFor("request-show", ["--request", retry]));

    const { result } = yield* decodeSuccess(answer, decodeRecord);

    return result.state;
  });

  /** Read what the send itself proved, or nothing if only the question can tell. */
  function provenBySend(state: RecordState, retry: string): Found | undefined {
    return state === "completed" ? "same" : refusals.get(retry);
  }

  /** Judge a claimed reply by its record, then by its refusal and only then by the question. */
  const findReply = Effect.fn(function* ({ request, retry }: SentReply) {
    const state = yield* readRecord(retry);

    const proven = provenBySend(state, retry);

    if (proven !== undefined) {
      return proven;
    }

    return yield* findQuestion(request.request);
  });

  /** Choose the evidence for a request of the enrolled worker. */
  function findOwn(lookup: Lookup): Effect.Effect<Found, RuntimeFailure> {
    return "retry" in lookup ? findReply(lookup) : findQuestion(lookup.request.request);
  }

  /** Tell what became of one request without changing it. */
  const find = Effect.fn(function* (lookup: Lookup) {
    // A foreign request runs no command, but its lookup needs the access as well.
    yield* requireAccess("observe");

    if (!isOwnRequest(lookup.request, worker)) {
      return foreignFinding;
    }

    const found = yield* findOwn(lookup);

    return {
      found,
      sameInstance: true,
    };
  });

  /** Remember what a refusal proves. A failed answer of any other kind proves nothing. */
  const rememberRefusal = Effect.fn(function* (retry: string, { stdout }: OrcaAnswer) {
    const { error } = yield* decodeRefusal(stdout).pipe(Effect.mapError(unknownOperationOutcome));

    refusals.set(retry, refusalFindings[error.code]);
  });

  /** Send a claimed answer once. Orca replays the receipt for a retry ID that it has applied. */
  const reply = Effect.fn(function* ({ request, reply: claimed, retry }: SentReply) {
    const text = textToSend(request.shown, claimed);

    if (text === undefined) {
      return yield* notSent;
    }

    if (!isOwnRequest(request, worker)) {
      return yield* uncertain;
    }

    // Checked only here. After the send a refusal would hide that the answer may have arrived.
    yield* requireAccess("dispatch");

    const answer = yield* command(replyArguments(request.request, text, coordinator, retry));

    if (answer.exitCode !== 0) {
      yield* rememberRefusal(retry, answer);

      return yield* uncertain;
    }

    yield* decodeSuccess(answer, decodeReceipt);
  });

  return {
    replies: new Set<Reply["kind"]>(["answer"]),
    list,
    find,
    reply,
  };
}
