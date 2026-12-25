import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Effect } from "effect";
import type { Found, NativeRequest, Reply } from "../core/decision.ts";
import type { DecisionAdapter, SentReply } from "./decisions.ts";
import { RuntimeFailure } from "./runtime.ts";

/** Report a send that had no effect. */
const notSent = new RuntimeFailure({
  reason: "Unavailable",
});

/** Report a send whose effect the caller cannot know. */
const unknownOutcome = new RuntimeFailure({
  reason: "UnknownOutcome",
});

/** End a request without an answer. A native cancellation and a sent dismissal do the same. */
const dismissal: Reply = {
  kind: "dismiss",
};

/** Supply a request before the present instance takes it. */
type NewRequest = Omit<
  NativeRequest,
  /** The service names its own instance. */
  "instance"
>;

/** Supply what `find` takes: a sent reply, or a request alone. */
type Lookup = Parameters<DecisionAdapter["find"]>[0];

/** One request with what became of it. */
type Held = {
  /** Supply the request under the instance that opened it. */
  readonly request: NativeRequest;

  /** Hold the one reply that took effect. */
  outcome:
    /** This reply won, natively or through the adapter. */
    | Reply
    /** The request still waits. */
    | undefined;

  /** Count how often the waiting operation went on. */
  times: number;
};

/** What one running instance knows. A restart replaces all of it. */
type Instance = {
  /** Name the instance, which no other instance shares. */
  readonly name: string;

  /** Find a request by its key, also after it ended. */
  readonly requests: Map<string, Held>;

  /** Hold the retry ID of every reply that took effect here. */
  readonly retries: Set<string>;
};

/** Everything behind one controlled adapter. */
type Service = {
  /** Hold the running instance. */
  instance: Instance;

  /** List every request in the order of asking. A restart keeps the list for the test. */
  readonly asked: Held[];

  /** List every sent reply that took effect. A restart keeps the list for the test. */
  readonly sent: SentReply[];

  /** Hold the kinds of reply that the adapter can send now. */
  replies: DecisionAdapter["replies"];

  /** Count the open requests that only the host can show. */
  hostOnly: number;

  /** Hold the effect that runs before the next send. */
  beforeNext: Effect.Effect<unknown>;

  /** Fail every list, lookup and send with this error while the host is away. */
  absence:
    /** The host is away. */
    | RuntimeFailure
    /** The host answers. */
    | undefined;

  /** Refuse the next send. */
  refusesNext: boolean;

  /** Lose the report of the next send that the service takes. */
  losesNext: boolean;
};

/** Count one request for a test. */
type Continuation = {
  /** Receive the request under the instance that opened it. */
  readonly request: NativeRequest;

  /** Receive how often its operation went on. Zero also stands for a request that still waits. */
  readonly times: number;
};

/** Start an instance that holds nothing. */
function startInstance(): Instance {
  return {
    name: `controlled-${randomUUID()}`,
    requests: new Map(),
    retries: new Set(),
  };
}

/** Start a service without requests and faults. Its adapter can send every kind of reply. */
function startService(): Service {
  return {
    instance: startInstance(),
    asked: [],
    sent: [],
    replies: new Set<Reply["kind"]>(["answer", "permission", "dismiss"]),
    hostOnly: 0,
    beforeNext: Effect.void,
    absence: undefined,
    refusesNext: false,
    losesNext: false,
  };
}

/**
 * Build the key that finds a request within its instance.
 * @param request Request under the instance that opened it.
 * @returns JSON text of the whole identity, so that a request of another instance has another key.
 */
function requestKey({ source, instance, session, request }: NativeRequest) {
  return JSON.stringify([source, instance, session, request]);
}

/** Read the request that an entry holds. */
function heldRequest({ request }: Held) {
  return request;
}

/** Nobody has replied to the request yet. */
function isWaiting({ outcome }: Held) {
  return outcome === undefined;
}

/** List the requests that the present instance holds open, in the order of asking. */
function openRequests({ instance }: Service) {
  return [...instance.requests.values()].filter(isWaiting).map(heldRequest);
}

/** The operation goes on with an answer or a permission. A rejection and a dismissal stop it. */
function letsContinue(reply: Reply) {
  switch (reply.kind) {
    case "answer":
      return true;
    case "permission":
      return reply.decision === "once";
    case "dismiss":
      return false;
  }
}

/** Give a waiting request its one outcome. */
function settle(held: Held, reply: Reply) {
  held.outcome = reply;

  if (letsContinue(reply)) {
    held.times += 1;
  }
}

/** Let the first reply to a request win, and tell whether this reply is the one. */
function settleFirst({ instance }: Service, request: NativeRequest, reply: Reply) {
  const held = instance.requests.get(requestKey(request));

  // A restart forgets the request, so nothing is left that could take the reply.
  if (held === undefined) {
    return false;
  }

  if (!isWaiting(held)) {
    return false;
  }

  settle(held, reply);

  return true;
}

/** Take a sent reply, and tell whether it was accepted. A repeat is accepted without effect. */
function takeReply(service: Service, sent: SentReply) {
  const { retries } = service.instance;

  if (retries.has(sent.retry)) {
    return true;
  }

  if (!settleFirst(service, sent.request, sent.reply)) {
    return false;
  }

  retries.add(sent.retry);

  service.sent.push(sent);

  return true;
}

/** Take the effect for this send alone. It is removed first, because it can send a reply itself. */
function takeBeforeNext(service: Service) {
  const effect = service.beforeNext;

  service.beforeNext = Effect.void;

  return effect;
}

/** Use up a chosen refusal, and tell whether the send ends here. An unsupported kind also does. */
function takeRefusal(service: Service, { reply }: SentReply) {
  const isChosen = service.refusesNext;

  service.refusesNext = false;

  return isChosen || !service.replies.has(reply.kind);
}

/** Report an accepted send, or lose the report once. */
function reportSend(service: Service): Effect.Effect<void, RuntimeFailure> {
  if (!service.losesNext) {
    return Effect.void;
  }

  service.losesNext = false;

  return Effect.fail(unknownOutcome);
}

/** The lookup has a reply, and the request ended with exactly this one, whoever gave it. */
function hasSentOutcome(outcome: Reply, lookup: Lookup) {
  return "reply" in lookup && isDeepStrictEqual(outcome, lookup.reply);
}

/** Compare the outcome of an ended request with the lookup. */
function compareOutcome(outcome: Reply, lookup: Lookup): Found {
  // This comes first, because a sent dismissal and a cancellation leave the same outcome.
  if (hasSentOutcome(outcome, lookup)) {
    return "same";
  }

  return outcome.kind === "dismiss" ? "cancelled" : "other";
}

/** Tell what the present instance knows about a request. */
function findOutcome({ instance }: Service, lookup: Lookup): Found {
  const held = instance.requests.get(requestKey(lookup.request));

  if (held === undefined) {
    return "gone";
  }

  if (held.outcome === undefined) {
    return "open";
  }

  return compareOutcome(held.outcome, lookup);
}

/** Require the host at the moment of each call, because a test can lose it after the binding. */
function requirePresence({ absence }: Service): Effect.Effect<void, RuntimeFailure> {
  return absence === undefined ? Effect.void : Effect.fail(absence);
}

/** Build the adapter over a service. Every place and session reaches the same requests. */
function adapterOf(service: Service): DecisionAdapter {
  /** Ask whether the host is there when the effect runs, not when the adapter is built. */
  function askPresence() {
    return requirePresence(service);
  }

  const presence = Effect.suspend(askPresence);

  /** Read the open requests when the effect runs, not when the adapter is built. */
  function listOpen() {
    return {
      requests: openRequests(service),
      hostOnly: service.hostOnly,
    };
  }

  /** Report on one request of the present instance or of an earlier one. */
  function find(lookup: Lookup) {
    /** Read the outcome when the effect runs, so that it sees everything that happened before. */
    function report() {
      return {
        found: findOutcome(service, lookup),
        sameInstance: lookup.request.instance === service.instance.name,
      };
    }

    return Effect.andThen(presence, Effect.sync(report));
  }

  /** Send a reply through the fault points: the effect before it, a refusal and a lost report. */
  const reply = Effect.fn(function* (sent: SentReply) {
    yield* takeBeforeNext(service);

    yield* presence;

    if (takeRefusal(service, sent)) {
      return yield* notSent;
    }

    if (!takeReply(service, sent)) {
      return yield* notSent;
    }

    return yield* reportSend(service);
  });

  return {
    /** Read the kinds on every access, because a test can limit them after the binding. */
    get replies() {
      return service.replies;
    },

    list: Effect.andThen(presence, Effect.sync(listOpen)),
    find,
    reply,
  };
}

/** Copy the count of one request, so that a later reply does not change what a test has read. */
function continuationOf({ request, times }: Held): Continuation {
  return {
    request,
    times,
  };
}

/**
 * Build an in-memory native side for tests of pending decisions, with the adapter that reaches it.
 * Each fault applies once. Everything happens at the call, except for the effects of the adapter.
 */
export function controlledDecisions() {
  const service = startService();

  /** Open a request on the present instance. Its ID must be new within the session. */
  function ask(request: NewRequest): NativeRequest {
    const native: NativeRequest = {
      ...request,
      instance: service.instance.name,
    };

    const held: Held = {
      request: native,
      outcome: undefined,
      times: 0,
    };

    service.instance.requests.set(requestKey(native), held);

    service.asked.push(held);

    return native;
  }

  /** Reply in the native prompt, and tell whether this reply won. */
  function answerNatively(request: NativeRequest, reply: Reply) {
    return settleFirst(service, request, reply);
  }

  /** Close a request natively without an answer, and tell whether it still waited. */
  function cancelNatively(request: NativeRequest) {
    return settleFirst(service, request, dismissal);
  }

  /** Replace the instance by a new one that knows no request and no retry ID. */
  function restart() {
    service.instance = startInstance();
  }

  /** Let every call of the adapter fail without effect. The host itself keeps its requests. */
  function loseHost(reason: RuntimeFailure["reason"]) {
    service.absence = new RuntimeFailure({
      reason,
    });
  }

  /** Let the adapter reach the same host again. */
  function restoreHost() {
    service.absence = undefined;
  }

  /** Let the next accepted send take effect and fail with `UnknownOutcome`. */
  function loseNextReply() {
    service.losesNext = true;
  }

  /** Let the next send fail with `Unavailable` before it takes effect. */
  function refuseNextSend() {
    service.refusesNext = true;
  }

  /** Run an effect once, right before the next send reaches the native side or is refused. */
  function beforeNextSend(effect: Effect.Effect<unknown>) {
    service.beforeNext = effect;
  }

  /** Let the adapter send only these kinds. It refuses every other one without effect. */
  function limitReplies(kinds: Iterable<Reply["kind"]>) {
    service.replies = new Set(kinds);
  }

  /** Report this many open requests that Tessera cannot show, beside the listed ones. */
  function hideRequests(count: number) {
    service.hostOnly = count;
  }

  /** List every reply that took effect through the adapter, in order. Native ones are left out. */
  function sent(): readonly SentReply[] {
    return [...service.sent];
  }

  /** Count how often an answer or a permission let each request go on, in the order of asking. */
  function continued(): readonly Continuation[] {
    return service.asked.map(continuationOf);
  }

  return {
    /** Hand this adapter to a controlled executor. */
    adapter: adapterOf(service),

    ask,
    answerNatively,
    cancelNatively,
    restart,
    loseHost,
    restoreHost,
    loseNextReply,
    refuseNextSend,
    beforeNextSend,
    limitReplies,
    hideRequests,
    sent,
    continued,
  };
}
