import { inspect } from "node:util";
import { Effect } from "effect";
import { expect, test } from "vitest";
import { judgeReply, type Field, type NativeRequest, type Reply } from "../core/decision.ts";
import { orcaDecisions } from "./orca-decisions.ts";
import type { OrcaAnswer, OrcaCommand, OrcaWorker } from "./orca-work.ts";
import { RuntimeFailure } from "./runtime.ts";

/** Stand for any text of Orca that must not reach a failure. */
const marker = "SECRET-OF-ORCA";

/** The enrolled worker of these tests. */
const worker: OrcaWorker = {
  runId: "run_3cff49f06981",
  taskId: "task_f67ebe56a83e",
  dispatchId: "ctx_f6e07d36ee3c",
  workspace: "aefbb420-c958-4c26-807e-ae5bdcc2a632::/repo",
  terminal: "term_3c39a67f-220d-42cd-b4a9-01c11ea39ae3",
};

/** The terminal that the trusted host supplies for the coordinator. */
const coordinator = "term_coordinator";

/** The UUID that was saved with the intent. */
const retry = "22222222-2222-4222-8222-222222222222";

/** The recorded result of `worker-show` of a working worker. */
const working = {
  dispatchId: worker.dispatchId,
  taskId: worker.taskId,
  runId: worker.runId,
  state: "ready",
  stage: "input_accepted",
  liveness: "unverifiable",
  terminal: worker.terminal,
  terminalState: "active",
  workspace: worker.workspace,
};

/** Say what one scripted call of Orca gives. */
type Step =
  /** Orca answers. */
  | OrcaAnswer
  /** The command gives no answer. */
  | RuntimeFailure;

/** Write an answer with the given exit code and JSON body. */
function answered(exitCode: number, body: unknown): OrcaAnswer {
  return {
    exitCode,
    stdout: JSON.stringify(body),
  };
}

/** Write a successful answer around one result. */
function succeeded(result: unknown) {
  return answered(0, {
    ok: true,
    result,
  });
}

/** Write a refusal of Orca with its code. */
function refusal(code: string) {
  return answered(1, {
    ok: false,
    error: {
      code,
      message: marker,
    },
  });
}

/** Write the answer of `worker-show`, built from the working one. */
function shown(changes: Readonly<Record<string, unknown>> = {}) {
  return succeeded({
    ...working,
    ...changes,
  });
}

/** Say what differs from the usual question. */
type Asking = {
  /** Identify the message. */
  readonly id?: string;

  /** Name the type of the message. */
  readonly type?: string;

  /** Name the dispatch that asked. */
  readonly dispatchId?: string;

  /** List the options. An explicit `undefined` leaves the key out. */
  readonly options?: readonly string[] | undefined;

  /** Name the handle that sent the message. Without it, the asking dispatch sent it. */
  readonly from?: string;
};

/** Write one message of the run as `check --full` shows it, with its payload as JSON text. */
function message(changes: Asking = {}) {
  const asking = {
    id: "msg_first",
    type: "question",
    dispatchId: worker.dispatchId,
    options: ["yes", "no"],
    ...changes,
  };

  return {
    id: asking.id,
    type: asking.type,
    from_handle: asking.from ?? `dispatch:${asking.dispatchId}`,
    body: "Deploy now?",
    payload: JSON.stringify({
      taskId: worker.taskId,
      dispatchId: asking.dispatchId,
      question: "Deploy now?",
      options: asking.options,
    }),
  };
}

/** Write the recorded answer of `check` around the unread messages. */
function unread(...messages: readonly unknown[]) {
  return succeeded({
    messages,
  });
}

/** Write what `request-show` knows. A refused reply leaves the state `absent`, as recorded. */
function requestShown(state: string) {
  return succeeded({
    state,
  });
}

/** Write the recorded receipt of an accepted reply. */
function receipt(replayed: boolean) {
  return succeeded({
    question: {
      status: "answered",
      answer_message_id: "msg_answer",
      answer_body: "yes",
      dispatch_id: worker.dispatchId,
      run_id: worker.runId,
    },
    message: {
      delivered_at: null,
    },
    mutation: {
      requestId: retry,
      replayed,
    },
  });
}

/** The failure of a command that gave no usable answer. */
const lost = new RuntimeFailure({
  reason: "UnknownOutcome",
});

const checkCall = [
  "orchestration",
  "check",
  "--peek",
  "--run",
  "run_3cff49f06981",
  "--terminal",
  "term_coordinator",
  "--full",
  "--environment",
  "local",
  "--json",
];

const showCall = [
  "orchestration",
  "worker-show",
  "--dispatch",
  "ctx_f6e07d36ee3c",
  "--environment",
  "local",
  "--json",
];

const requestShowCall = [
  "orchestration",
  "request-show",
  "--request",
  "22222222-2222-4222-8222-222222222222",
  "--environment",
  "local",
  "--json",
];

/** Write the arguments of a reply with one text. */
function replyCall(body: string) {
  return [
    "orchestration",
    "reply",
    "--id",
    "msg_first",
    // As an argument of its own, a text with leading dashes would pass for an option of Orca.
    `--body=${body}`,
    "--from",
    "term_coordinator",
    "--retry-request",
    "22222222-2222-4222-8222-222222222222",
    "--full",
    "--environment",
    "local",
    "--json",
  ];
}

/** Write the request that Tessera makes of one question. */
function questionRequest(id: string, field: Pick<Field, "choices" | "freeText">): NativeRequest {
  return {
    source: "orca",
    instance: "run_3cff49f06981",
    session: "ctx_f6e07d36ee3c",
    request: id,
    shown: {
      kind: "question",
      title: "Deploy now?",
      fields: [
        {
          key: "answer",
          label: "Answer",
          choices: field.choices,
          freeText: field.freeText,
          many: false,
        },
      ],
    },
  };
}

/** The usual question, which offers two choices. */
const asked = questionRequest("msg_first", {
  choices: ["yes", "no"],
  freeText: false,
});

/** A question without options, which takes any text. */
const askedFreely = questionRequest("msg_first", {
  choices: [],
  freeText: true,
});

/** Answer the only field of a question. */
function answerWith(value: string): Reply {
  return {
    kind: "answer",
    values: {
      answer: value,
    },
  };
}

/** Claim one reply for a request, as a caller does before sending it. */
function claim(value: string, request: NativeRequest = asked) {
  return {
    request,
    reply: answerWith(value),
    retry,
  };
}

/** Permit every action. */
function always() {
  return true;
}

/** Permit no action. */
function never() {
  return false;
}

/** Bind an adapter to a scripted Orca that records every call and dies on an unscripted one. */
function bound(steps: readonly Step[], allow?: (action: "observe" | "dispatch") => boolean) {
  const pending = [...steps];

  const calls: (readonly string[])[] = [];

  /** Record one call and give the next step. */
  const command: OrcaCommand = function command(args) {
    return Effect.suspend(
      /** Record at the time of the run, not when the effect is built. */
      function answerCall(): Effect.Effect<OrcaAnswer, RuntimeFailure> {
        calls.push([...args]);

        const step = pending.shift();

        if (step === undefined) {
          return Effect.die(new Error(`Unexpected call of Orca: ${args.join(" ")}`));
        }

        return step instanceof RuntimeFailure ? Effect.fail(step) : Effect.succeed(step);
      },
    );
  };

  const adapter = orcaDecisions({
    command,
    worker,
    coordinator,
    allow: allow ?? always,
  });

  return {
    adapter,
    calls,
  };
}

/** Write out an expected failure without any text of Orca. */
function refused(failure: RuntimeFailure["reason"] = "UnknownOutcome") {
  return {
    failure,
    quotesOrca: false,
  };
}

/** Describe a failure as it is compared. */
function refusalOf(failure: RuntimeFailure) {
  const whole = inspect(failure, {
    depth: 10,
  });

  return {
    failure: failure.reason,
    quotesOrca: whole.includes(marker),
  };
}

/** Keep a success as it is. */
function keep<A>(value: A) {
  return value;
}

/** Run one operation and give its result or its described failure. */
function outcome<A>(operation: Effect.Effect<A, RuntimeFailure>) {
  return Effect.runPromise(
    Effect.match(operation, {
      onFailure: refusalOf,
      onSuccess: keep,
    }),
  );
}

/** Fail unless the observed value is exactly the written one. */
function expectExactly(observed: unknown, expected: unknown) {
  expect(observed).toStrictEqual(expected);
}

// Group 1: the list.

test(
  "list one open question of the enrolled worker with its options",
  /** The message ID names the request. The worker is read after the messages. */
  async function listQuestion() {
    const orca = bound([unread(message()), shown()]);

    const listed = await outcome(orca.adapter.list);

    expectExactly(listed, {
      requests: [asked],
      hostOnly: 0,
    });

    expectExactly(orca.calls, [checkCall, showCall]);
  },
);

test.each([
  {
    name: "no options key",
    options: undefined,
  },
  {
    name: "an empty list of options",
    options: [],
  },
])(
  "leave out foreign messages and take free text for a question with $name",
  /** Neither another dispatch nor another type of message is a question of this worker. */
  async function listBesideOthers({ options }) {
    const orca = bound([
      unread(
        message({
          id: "msg_foreign",
          dispatchId: "ctx_other",
        }),
        {
          ...message({
            id: "msg_status",
            type: "status",
          }),
          // Orca gives an ordinary message no payload.
          payload: null,
        },
        message({
          id: "msg_free",
          options,
        }),
        message(),
      ),
      shown(),
    ]);

    const listed = await outcome(orca.adapter.list);

    expectExactly(listed, {
      requests: [
        questionRequest("msg_free", {
          choices: [],
          freeText: true,
        }),
        asked,
      ],
      hostOnly: 0,
    });
  },
);

test(
  "leave out a question that another handle sent in the name of the worker",
  /** The sender writes the payload, but Orca writes the handle, so only the handle names it. */
  async function leaveOutForeignAuthor() {
    const forged = message({
      id: "msg_forged",
      from: "dispatch:ctx_other",
    });

    const listing = bound([unread(forged, message()), shown()]);

    const finding = bound([unread(forged, message()), shown()]);

    const results = {
      listed: await outcome(listing.adapter.list),
      found: await outcome(
        finding.adapter.find({
          request: questionRequest("msg_forged", {
            choices: ["yes", "no"],
            freeText: false,
          }),
        }),
      ),
    };

    expectExactly(results, {
      listed: {
        requests: [asked],
        hostOnly: 0,
      },
      found: {
        found: "unknown",
        sameInstance: true,
      },
    });
  },
);

test(
  "count a question that Tessera cannot store instead of showing it",
  /** PostgreSQL takes no U+0000. The user still learns that the host holds a question. */
  async function countHostOnly() {
    const orca = bound([
      unread(
        message({
          id: "msg_odd",
          options: ["yes", "n\u0000o"],
        }),
        message(),
      ),
      shown(),
    ]);

    const listed = await outcome(orca.adapter.list);

    expectExactly(listed, {
      requests: [asked],
      hostOnly: 1,
    });
  },
);

test(
  "fail the list of a worker in a state that Tessera does not know",
  /** An empty list would claim that nothing waits, a full one that the wait is still open. */
  async function refuseUnknownState() {
    const orca = bound([
      unread(message()),
      shown({
        state: "paused",
      }),
    ]);

    const listed = await outcome(orca.adapter.list);

    expectExactly(listed, refused());
  },
);

// Group 2: a settled worker.

test.each([
  {
    name: "succeeded",
    changes: {
      state: "succeeded",
    },
  },
  {
    name: "failed",
    changes: {
      state: "failed",
    },
  },
  {
    name: "was stopped",
    changes: {
      state: "stopped",
      liveness: "exited",
    },
  },
  {
    name: "exited",
    changes: {
      liveness: "exited",
    },
  },
])(
  "give no request of a worker that $name",
  /** Orca keeps the question unread. The control is the same list of a working worker. */
  async function leaveSettled({ changes }) {
    const settled = bound([unread(message()), shown(changes)]);

    const active = bound([unread(message()), shown()]);

    const results = {
      settled: await outcome(settled.adapter.list),
      active: await outcome(active.adapter.list),
    };

    expectExactly(results, {
      settled: {
        requests: [],
        hostOnly: 0,
      },
      active: {
        requests: [asked],
        hostOnly: 0,
      },
    });

    expectExactly(settled.calls, [checkCall, showCall]);
  },
);

// Group 3: the reply.

test.each(['say "yes"', "  two  blanks  ", "--from term_other", "--on=elsewhere", "two\nlines"])(
  "send the text %j as one argument",
  /** One command carries the message, the text, the coordinator and the saved ID. */
  async function sendText(text) {
    const orca = bound([receipt(false)]);

    const result = await outcome(orca.adapter.reply(claim(text, askedFreely)));

    expectExactly(result, undefined);

    expectExactly(orca.calls, [replyCall(text)]);
  },
);

test(
  "offer only answers",
  /** Orca has no dismissal and holds no permission request here. */
  function offerAnswers() {
    const orca = bound([]);

    expectExactly([...orca.adapter.replies], ["answer"]);
  },
);

// Group 4: the options.

test.each<{
  /** Name the reply. */
  readonly name: string;

  /** Supply the reply that must not leave. */
  readonly reply: Reply;

  /** Name what `judgeReply` says about it. */
  readonly verdict: ReturnType<typeof judgeReply>;
}>([
  {
    name: "an answer outside the options",
    reply: answerWith("maybe"),
    verdict: "notAChoice",
  },
  {
    name: "a permission decision",
    reply: {
      kind: "permission",
      decision: "once",
    },
    verdict: "kindMismatch",
  },
  {
    name: "a dismissal",
    reply: {
      kind: "dismiss",
    },
    // A question takes a dismissal, so the adapter itself has to refuse what Orca cannot send.
    verdict: "ok",
  },
])(
  "send no command for $name",
  /** Orca would accept any text, so nothing but Tessera holds the reply back. */
  async function holdBack({ reply, verdict }) {
    const orca = bound([]);

    const result = await outcome(
      orca.adapter.reply({
        request: asked,
        reply,
        retry,
      }),
    );

    expectExactly(judgeReply(asked.shown, reply), verdict);

    expect(result).toMatchObject({
      quotesOrca: false,
    });

    expectExactly(orca.calls, []);
  },
);

// Group 5: the lookup.

test(
  "find a completed request as the same outcome",
  /** The record of Orca is enough, so nothing else is read. */
  async function findCompleted() {
    const orca = bound([requestShown("completed")]);

    const found = await outcome(orca.adapter.find(claim("yes")));

    expectExactly(found, {
      found: "same",
      sameInstance: true,
    });

    expectExactly(orca.calls, [requestShowCall]);
  },
);

/** One state of the question and the worker, and what a lookup makes of it. */
type LookupRow = {
  /** Name the situation. */
  readonly name: string;

  /** List the unread messages. */
  readonly messages: readonly unknown[];

  /** Change the working worker. */
  readonly changes: Readonly<Record<string, unknown>>;

  /** Name the outcome. */
  readonly found: string;
};

const lookupRows: readonly LookupRow[] = [
  {
    name: "an unread question of a working worker",
    messages: [message()],
    changes: {},
    found: "open",
  },
  {
    name: "an unread question of a stopped worker",
    messages: [message()],
    changes: {
      state: "stopped",
      liveness: "exited",
    },
    found: "gone",
  },
  {
    name: "an unread question of a worker in an unknown state",
    messages: [message()],
    changes: {
      state: "paused",
    },
    found: "unknown",
  },
  {
    // A check without `--peek` also takes a message off the list, so this proves no answer.
    name: "a question that is not unread any more",
    messages: [],
    changes: {},
    found: "unknown",
  },
];

test.each(lookupRows)(
  "judge an absent request by $name",
  /** An absent record proves nothing, so the question and the worker are read again. */
  async function findAbsent({ messages, changes, found }) {
    const orca = bound([requestShown("absent"), unread(...messages), shown(changes)]);

    const result = await outcome(orca.adapter.find(claim("yes")));

    expectExactly(result, {
      found,
      sameInstance: true,
    });

    expectExactly(orca.calls, [requestShowCall, checkCall, showCall]);
  },
);

test.each(lookupRows)(
  "judge an unclaimed request by $name",
  /** Without a saved ID there is no record to ask for. */
  async function findUnclaimed({ messages, changes, found }) {
    const orca = bound([unread(...messages), shown(changes)]);

    const result = await outcome(
      orca.adapter.find({
        request: asked,
      }),
    );

    expectExactly(result, {
      found,
      sameInstance: true,
    });

    expectExactly(orca.calls, [checkCall, showCall]);
  },
);

test.each([
  {
    name: "run",
    changes: {
      instance: "run_other",
    },
  },
  {
    name: "dispatch",
    changes: {
      session: "ctx_other",
    },
  },
])(
  "neither look up nor answer a request of another $name",
  /** The enrolled worker says nothing about a question that somebody else asked. */
  async function refuseForeign({ changes }) {
    const orca = bound([]);

    const sent = claim("yes", {
      ...asked,
      ...changes,
    });

    const results = {
      found: await outcome(orca.adapter.find(sent)),
      reply: await outcome(orca.adapter.reply(sent)),
    };

    expectExactly(results, {
      found: {
        found: "unknown",
        sameInstance: false,
      },
      reply: refused(),
    });

    expectExactly(orca.calls, []);
  },
);

test.each([
  {
    code: "answer_conflict",
    found: "other",
  },
  {
    code: "dispatch_inactive",
    found: "gone",
  },
])(
  "find a send that Orca refused with $code as $found",
  /** The adapter keeps the refusal for this saved ID alone. */
  async function findRefused({ code, found }) {
    const orca = bound([
      refusal(code),
      requestShown("absent"),
      requestShown("absent"),
      unread(),
      shown(),
    ]);

    const sent = claim("yes");

    const results = {
      reply: await outcome(orca.adapter.reply(sent)),
      sent: await outcome(orca.adapter.find(sent)),
      another: await outcome(
        orca.adapter.find({
          ...sent,
          retry: "33333333-3333-4333-8333-333333333333",
        }),
      ),
    };

    expectExactly(results, {
      reply: refused(),
      sent: {
        found,
        sameInstance: true,
      },
      another: {
        found: "unknown",
        sameInstance: true,
      },
    });

    expectExactly(orca.calls.slice(0, 2), [replyCall("yes"), requestShowCall]);
  },
);

// Group 6: a lost reply.

test(
  "prove a reply whose answer was lost and replay it under the same ID",
  /** The failure says nothing about the effect. Sending again cannot answer twice. */
  async function proveLostReply() {
    const orca = bound([lost, requestShown("completed"), receipt(true)]);

    const sent = claim("yes");

    const results = [
      await outcome(orca.adapter.reply(sent)),
      await outcome(orca.adapter.find(sent)),
      await outcome(orca.adapter.reply(sent)),
    ];

    expectExactly(results, [
      refused(),
      {
        found: "same",
        sameInstance: true,
      },
      undefined,
    ]);

    expectExactly(orca.calls, [replyCall("yes"), requestShowCall, replyCall("yes")]);
  },
);

// Group 7: unknown answers.

test.each<{
  /** Name the defect. */
  readonly name: string;

  /** Supply what the command gives. */
  readonly step: Step;
}>([
  {
    name: "no JSON",
    step: {
      exitCode: 0,
      stdout: `${marker}: no such request`,
    },
  },
  {
    name: "another shape",
    step: succeeded({
      note: marker,
    }),
  },
  {
    name: "an unknown code",
    step: refusal("something_new"),
  },
  {
    name: "a failed exit around a usable body",
    step: answered(1, {
      ok: true,
      result: {
        state: "completed",
        messages: [message()],
        question: {
          status: "answered",
        },
        note: marker,
      },
    }),
  },
  {
    // The command line reports too much output as a failure without any answer.
    name: "too much output",
    step: lost,
  },
])(
  "fail without the text of Orca on $name",
  /** No defect passes for an outcome, for an open wait or for an accepted reply. */
  async function refuseUnusable({ step }) {
    const listing = bound([step]);

    const finding = bound([step]);

    const rereading = bound([requestShown("absent"), step]);

    const replying = bound([step]);

    const results = {
      list: await outcome(listing.adapter.list),
      find: await outcome(finding.adapter.find(claim("yes"))),
      reread: await outcome(rereading.adapter.find(claim("yes"))),
      reply: await outcome(replying.adapter.reply(claim("yes"))),
    };

    expectExactly(results, {
      list: refused(),
      find: refused(),
      reread: refused(),
      reply: refused(),
    });

    expectExactly(
      [listing.calls, finding.calls, rereading.calls, replying.calls],
      [[checkCall], [requestShowCall], [requestShowCall, checkCall], [replyCall("yes")]],
    );
  },
);

// Group 8: access.

test(
  "deny every operation once the access has ended",
  /** No command leaves the adapter. */
  async function denyWithoutAccess() {
    const orca = bound([], never);

    const results = [
      await outcome(orca.adapter.list),
      await outcome(orca.adapter.find(claim("yes"))),
      await outcome(orca.adapter.reply(claim("yes"))),
    ];

    expectExactly(results, [refused("Denied"), refused("Denied"), refused("Denied")]);

    expectExactly(orca.calls, []);
  },
);

/** Permit reading and nothing else. */
function observeOnly(action: "observe" | "dispatch") {
  return action === "observe";
}

test(
  "need the right to dispatch for a reply",
  /** A reply lets the worker go on, which reading does not allow. */
  async function denyReplyToObserver() {
    const orca = bound([], observeOnly);

    const result = await outcome(orca.adapter.reply(claim("yes")));

    expectExactly(result, refused("Denied"));

    expectExactly(orca.calls, []);
  },
);

test(
  "withhold a list when the access ends during the read",
  /** The messages have arrived, but their text does not leave the adapter. */
  async function denyDuringRead() {
    /** Permit until the first command has been sent. */
    function allow() {
      return orca.calls.length === 0;
    }

    const orca = bound([unread(message())], allow);

    const result = await outcome(orca.adapter.list);

    expectExactly(result, refused("Denied"));

    expectExactly(orca.calls, [checkCall]);
  },
);
