import { Effect, Result, Schema as S } from "effect";
import type { SqlClient } from "effect/sql";
import {
  Answer,
  type AnswerConflict,
  type AnswerFailure,
  type AnswerReceipt,
  type Failure,
  type PendingView,
} from "./api/operations.ts";
import type { Reply } from "./core/decision.ts";
import { type Key, type Run, stopping } from "./core/guided.ts";
import { decisionTarget, readGuided } from "./guided.ts";
import { type ClientSession, createSessionAccess, type SessionAccess } from "./local-access.ts";
import type { DecisionAdapter, SentReply } from "./runtime/decisions.ts";
import type { RuntimeFailure } from "./runtime/runtime.ts";
import {
  claimReply,
  type Decision,
  type DecisionRun,
  observeDecisions,
  readDecisions,
  settleDecision,
  withdrawReply,
} from "./state/postgres-decisions.ts";

/** Supply the settings of a session that offers pending decisions. */
type Offer = NonNullable<ClientSession["decisions"]>;

/** Receive one decision as a client sees it. */
type ShownDecision = (typeof PendingView.Type)["decisions"][number];

/** Receive the part of a decision that only its claiming actor sees. */
type ReceiptField = Pick<
  ShownDecision,
  /** Receive the receipt only if the client claimed the reply. */
  "receipt"
>;

/** Name a request for the native side, together with its reply if somebody claimed one. */
type Lookup = Parameters<DecisionAdapter["find"]>[0];

/** Receive what the native side holds open now. */
type OpenRequests = Effect.Success<DecisionAdapter["list"]>;

/** Name the kinds of reply that can be sent. */
type ReplyKinds = DecisionAdapter["replies"];

/** Say whether the native side of a run can be asked now. */
type Native =
  /** The adapter reaches the session of the run. */
  | {
      /** Mark a session that can be asked. */
      readonly _tag: "reached";

      /** Supply the adapter that is bound to the session. */
      readonly adapter: DecisionAdapter;
    }
  /** The run has a session, but its executor is missing, was changed or offers no decisions. */
  | {
      /** Mark a session that only its host can show. */
      readonly _tag: "away";
    }
  /** The run has no session, so nothing waits there. */
  | {
      /** Mark a run without a session. */
      readonly _tag: "ended";
    };

/** Hold what a client may learn before the view is fitted to its grants. */
type Overview = Pick<
  typeof PendingView.Type,
  /** Learn where every open request can be answered. */
  | "route"
  /** Name what the adapter lacks. */
  | "missing"
> & {
  /** Supply the decisions of the execution, the oldest first. */
  readonly decisions: readonly Decision[];

  /** Name the kinds of reply that can be sent now. */
  readonly sendable: ReplyKinds;
};

/** Hold one client together with the execution that it asks about. */
type Client = {
  /** Check the grants of the session. They can end during the call. */
  readonly access: SessionAccess;

  /** Identify the execution. */
  readonly key: Key;
};

/** Hold one reply of one client. */
type Call = Client & {
  /** Supply the validated request. */
  readonly input: typeof Answer.Type;
};

/** Hold a native session together with the work that its requests belong to. */
type Reached = {
  /** Supply the run with its present grant and plan. */
  readonly work: DecisionRun;

  /** Supply the adapter that is bound to the session. */
  readonly adapter: DecisionAdapter;

  /** Supply the seconds to reply to a request that is new. */
  readonly windowSeconds: number;
};

/** Identify the execution whose decisions are read. */
type ExecutionKey = Pick<
  DecisionRun,
  /** Select the project of the run. */
  | "projectId"
  /** Select the run within the project. */
  | "runId"
  /** Select the execution within the run. */
  | "executionId"
>;

/** Work on a reply, which can end in the reason why the reply was not sent. */
type ReplyStep<A> = Effect.Effect<A, AnswerFailure, SqlClient.SqlClient>;

/** Receive a value, or nothing for a decision without a claim. */
type OfClaim<A> =
  /** The decision holds a claim. */
  | A
  /** Nobody has claimed a reply. */
  | undefined;

/** Hide that a run or a decision exists. */
const missing: Failure = {
  _tag: "Missing",
};

/** Answer that the client lacks the grant for the kind of the request. */
const denied: Failure = {
  _tag: "Denied",
};

/** Answer that nothing is known now, without the cause. */
const unavailable: Failure = {
  _tag: "Unavailable",
};

/** Describe a session that only its host can show. */
const away: Native = {
  _tag: "away",
};

/** Describe a run without a session. */
const ended: Native = {
  _tag: "ended",
};

/** Let no kind of reply be sent. */
const nothingSendable: ReplyKinds = new Set();

/** List every kind of reply in the order in which a view names the missing ones. */
const replyKinds: readonly Reply["kind"][] = ["answer", "permission", "dismiss"];

/** Name the right and the reply that belong to each kind of request. */
const requirements = {
  /** A dismissal is optional, because not every tool can close a question. */
  question: {
    /** Require the grant to answer a question. */
    operation: "answerQuestion",

    /** Require that an answer can be sent. */
    reply: "answer",
  },

  /** A permission is no approval of Tessera, so it has a grant of its own. */
  permission: {
    /** Require the grant to decide about a tool call. */
    operation: "answerPermission",

    /** Require that a permission decision can be sent. */
    reply: "permission",
  },
} as const;

/** Recognize the identifier of a request that came through the API. */
const isRequestId = S.is(Answer.fields.requestId);

/** Hide the details of a failed store, a damaged run and an unreachable native side. */
function serviceFailure() {
  return unavailable;
}

/** Describe a reply that this call did not send. */
function conflict(reason: (typeof AnswerConflict.Type)["reason"]): typeof AnswerConflict.Type {
  return {
    _tag: "Conflict",
    reason,
  };
}

/** Supply what a failed load of a run tells. */
type LoadError = {
  /** Name the kind of the failure. */
  readonly _tag: string;

  /** Supply the reason of a guided refusal. */
  readonly reason?: unknown;
};

/** Give a hidden run the same answer as an unknown one. */
function loadFailure({ _tag, reason }: LoadError): Failure {
  if (_tag !== "GuidedBlocked") {
    return unavailable;
  }

  switch (reason) {
    case "Denied":
    case "Stale":
    case "Invalid":
      return missing;
    default:
      return unavailable;
  }
}

/** Keep the coordinates of the execution alone. */
function keyOf({ projectId, runId, executionId }: Key): Key {
  return {
    projectId,
    runId,
    executionId,
  };
}

/** Load the run as it stands now. The guided host decides about the read. */
function loadRun({ access, key }: Client) {
  return readGuided(access.session.guided, key).pipe(Effect.mapError(loadFailure));
}

/** Require a session that offers decisions. Any other one knows neither operation. */
function requireOffer({ decisions }: ClientSession): Effect.Effect<Offer, Failure> {
  return decisions === undefined ? Effect.fail(missing) : Effect.succeed(decisions);
}

/** Require a time to reply from one minute to one day in whole seconds. */
function requireWindow({ windowSeconds }: Offer): Effect.Effect<void, Failure> {
  const isInRange = windowSeconds >= 60 && windowSeconds <= 86_400;

  const isValid = isInRange && Number.isInteger(windowSeconds);

  return isValid ? Effect.void : Effect.fail(unavailable);
}

/** Read the operation that a run works under. Without one no new claim fits the run. */
function grantOf({ progress }: Run) {
  return "grant" in progress ? progress.grant : "";
}

/** Describe the run with its present grant and plan, as the store compares them. */
function workOf(key: Key, run: Run): DecisionRun {
  return {
    ...key,
    grantId: grantOf(run),
    planDigest: run.ticket.digest,
  };
}

/** Bind the native side of a run. This asks nothing yet. */
const bindNative = Effect.fn(function* ({ guided }: ClientSession, run: Run) {
  if (!("session" in run.progress)) {
    return ended;
  }

  const found = yield* decisionTarget(guided, run).pipe(Effect.mapError(serviceFailure));

  if (found === undefined) {
    return away;
  }

  const { executor, place, target } = found;

  const { decisions } = executor.implementation;

  if (decisions === undefined) {
    return away;
  }

  const native: Native = {
    _tag: "reached",
    adapter: yield* decisions(place, target),
  };

  return native;
});

/** Keep only what identifies a request and what a client saw of it. */
function requestOf({ source, instance, session, request, shown }: Decision): SentReply["request"] {
  return {
    source,
    instance,
    session,
    request,
    shown,
  };
}

/** Build the native form of a claimed reply. */
function sentReplyOf(decision: Decision): OfClaim<SentReply> {
  const { reply, retry } = decision;

  const isClaimed = reply !== null && retry !== null;

  if (!isClaimed) {
    return undefined;
  }

  return {
    request: requestOf(decision),
    reply,
    retry,
  };
}

/** Build what the native side is asked about a decision. */
function lookupOf(decision: Decision): Lookup {
  const unanswered: Lookup = {
    request: requestOf(decision),
  };

  return sentReplyOf(decision) ?? unanswered;
}

/** Build the receipt of a claimed reply. The caller checks who may see it. */
function receiptOf(decision: Decision): OfClaim<typeof AnswerReceipt.Type> {
  const { decisionId, requestId, reply, state, claimedAt } = decision;

  const isClaimed = reply !== null && claimedAt !== null && isRequestId(requestId);

  if (!isClaimed) {
    return undefined;
  }

  return {
    decisionId,
    requestId,
    state,
    reply,
    recordedAt: claimedAt,
  };
}

/**
 * Take what a claimed decision has. A claim can vanish while a repeat of its request is at work,
 * because the first call takes it back when it may not send. Then the client has to ask again.
 */
function requireClaim<A>(value: OfClaim<A>): Effect.Effect<A, Failure> {
  return value === undefined ? Effect.fail(unavailable) : Effect.succeed(value);
}

/** Ask what became of a request, and record it. A failed lookup records nothing. */
const lookUp = Effect.fn(function* (adapter: DecisionAdapter, decision: Decision) {
  const finding = yield* adapter.find(lookupOf(decision)).pipe(Effect.mapError(serviceFailure));

  return yield* settleDecision(decision, finding).pipe(Effect.mapError(serviceFailure));
});

/** Read the decisions of one execution, because the store returns those of the whole run. */
const readRows = Effect.fn(function* (key: ExecutionKey) {
  const decisions = yield* readDecisions(key).pipe(Effect.mapError(serviceFailure));

  /** The decision belongs to this execution. */
  function isOwn({ executionId }: Decision) {
    return executionId === key.executionId;
  }

  return decisions.filter(isOwn);
});

/** Read the identifier of a decision. */
function decisionIdOf({ decisionId }: Decision) {
  return decisionId;
}

/** Only the native side can tell where the decision stands. A list proves only that it waits. */
function needsLookup({ decisionId, state, settledAt }: Decision, waiting: ReadonlySet<string>) {
  if (settledAt !== null) {
    return false;
  }

  return state === "intended" || !waiting.has(decisionId);
}

/** Store the requests that wait now, and look up every other decision that can still change. */
const refreshRows = Effect.fn(function* (
  { work, adapter, windowSeconds }: Reached,
  requests: Parameters<typeof observeDecisions>[1],
) {
  const observed = yield* observeDecisions(work, requests, windowSeconds).pipe(
    Effect.mapError(serviceFailure),
  );

  const waiting = new Set(observed.map(decisionIdOf));

  // Read after the list. A reply in flight was claimed before its send, so its row says so here.
  const rows = yield* readRows(work);

  /** Look a decision up if the list did not tell enough. */
  function refresh(row: Decision): Effect.Effect<Decision, Failure, SqlClient.SqlClient> {
    return needsLookup(row, waiting) ? lookUp(adapter, row) : Effect.succeed(row);
  }

  return yield* Effect.forEach(rows, refresh);
});

/** Name every kind of reply that the adapter cannot send. */
function missingReplies({ replies }: DecisionAdapter) {
  /** The adapter lacks this kind of reply. */
  function isMissing(kind: Reply["kind"]) {
    return !replies.has(kind);
  }

  return replyKinds.filter(isMissing);
}

/** Tell a host that cannot be asked now from one that refuses access to the session. */
function isAbsence({ reason }: RuntimeFailure) {
  return reason !== "Denied";
}

/** Ask the native side, or learn that its host is away. A refusal of access stays a failure. */
const askHost = Effect.fn(function* <A>(question: Effect.Effect<A, RuntimeFailure>) {
  const answer = yield* Effect.result(question);

  if (Result.isSuccess(answer)) {
    return answer.success;
  }

  return isAbsence(answer.failure) ? undefined : yield* Effect.fail(unavailable);
});

/** Bring the stored decisions up to date with what the native side lists as waiting. */
const overviewOfSession = Effect.fn(function* (
  reached: Reached,
  { progress }: Run,
  { requests, hostOnly }: OpenRequests,
) {
  const { adapter } = reached;

  const overview: Overview = {
    decisions: yield* refreshRows(reached, requests),
    route: hostOnly > 0 ? "host-only" : "tessera",
    missing: missingReplies(adapter),
    // The session of a run that is being stopped still waits, but the run takes no reply.
    sendable: stopping(progress) ? nothingSendable : adapter.replies,
  };

  return overview;
});

/** Describe the saved decisions alone, because nothing can be asked or sent now. */
function savedOverview(decisions: readonly Decision[], isAway: boolean): Overview {
  return {
    decisions,
    route: isAway ? "host-only" : "tessera",
    missing: isAway ? ["decisions"] : [],
    sendable: nothingSendable,
  };
}

/** Collect what waits for an execution. Without a reachable session no adapter is asked. */
const overviewOf = Effect.fn(function* (client: Client, { windowSeconds }: Offer) {
  const { access, key } = client;

  const run = yield* loadRun(client);

  const native = yield* bindNative(access.session, run);

  if (native._tag !== "reached") {
    return savedOverview(yield* readRows(key), native._tag === "away");
  }

  const reached: Reached = {
    work: workOf(key, run),
    adapter: native.adapter,
    windowSeconds,
  };

  const open = yield* askHost(native.adapter.list);

  // An unanswered list proves nothing, so every saved decision keeps its state and deadline.
  if (open === undefined) {
    return savedOverview(yield* readRows(key), true);
  }

  return yield* overviewOfSession(reached, run, open);
});

/** Ask now for the grant of this kind of request and for the read of the execution. */
function isGranted({ access, key }: Client, { decisionId, shown }: Decision) {
  const { operation } = requirements[shown.kind];

  return access.canRead({
    operation,
    input: {
      ...key,
      decisionId,
    },
  });
}

/** The client may reply now, and the adapter can send what the request asks for. */
function isAnswerable(client: Client, decision: Decision, sendable: ReplyKinds) {
  const { reply } = requirements[decision.shown.kind];

  const isWaiting = decision.state === "pending" && sendable.has(reply);

  return isWaiting && isGranted(client, decision);
}

/** Say what a reply leads to. The sentence is fixed, because the shown text is untrusted. */
function consequenceOf({ source, shown }: Decision) {
  if (shown.kind === "permission") {
    return "The tool runs once. This is no Tessera approval.";
  }

  return source === "orca"
    ? "The worker continues with this answer."
    : "The session continues with this answer.";
}

/** Read the receipt of the client. Another actor learns only the state. */
function ownReceipt({ session }: SessionAccess, decision: Decision) {
  return decision.actorId === session.actorId ? receiptOf(decision) : undefined;
}

/** Supply the receipt as an optional field, which is absent for every other actor. */
function receiptField(access: SessionAccess, decision: Decision): ReceiptField {
  const receipt = ownReceipt(access, decision);

  if (receipt === undefined) {
    return {};
  }

  return {
    receipt,
  };
}

/** Fit one decision to the grants of the client. */
function shownDecision(client: Client, decision: Decision, sendable: ReplyKinds): ShownDecision {
  const { decisionId, source, shown, shownDigest, deadline, state } = decision;

  return {
    decisionId,
    source,
    kind: shown.kind,
    consequence: consequenceOf(decision),
    shown,
    seen: shownDigest,
    deadline,
    state,
    canAnswer: isAnswerable(client, decision, sendable),
    ...receiptField(client.access, decision),
  };
}

/** Fit the overview to the grants of the client. */
function viewOf(
  client: Client,
  { decisions, route, missing: lacking, sendable }: Overview,
): typeof PendingView.Type {
  /** Show one decision to this client. */
  function show(decision: Decision) {
    return shownDecision(client, decision, sendable);
  }

  return {
    decisions: decisions.map(show),
    route,
    missing: lacking,
  };
}

/** Require the settings of the session before anything else is looked at. */
const requireSettings = Effect.fn(function* (session: ClientSession) {
  const offer = yield* requireOffer(session);

  yield* requireWindow(offer);

  return offer;
});

/**
 * List the native requests of one execution and store the new ones. Listing answers nothing. The
 * caller of this function checks the grant of the session to list them.
 * @param session Authenticated session with its setting for decisions.
 * @param input Key of the execution.
 * @returns The decisions in any state, where to answer them and what the adapter lacks.
 */
export function listPending(
  session: ClientSession,
  input: Key,
): Effect.Effect<typeof PendingView.Type, Failure, SqlClient.SqlClient> {
  return Effect.gen(
    /** Check the settings, collect the decisions and show them to this client. */
    function* list() {
      const offer = yield* requireSettings(session);

      const client: Client = {
        access: createSessionAccess(session),
        key: keyOf(input),
      };

      const overview = yield* overviewOf(client, offer);

      return viewOf(client, overview);
    },
  );
}

/** Find the decision that a reply names. An unknown one is hidden like an unknown run. */
const requireRow = Effect.fn(function* ({ key, input }: Call) {
  const rows = yield* readRows(key);

  /** The reply names this decision. */
  function isNamed({ decisionId }: Decision) {
    return decisionId === input.decisionId;
  }

  const row = rows.find(isNamed);

  if (row === undefined) {
    return yield* Effect.fail(missing);
  }

  return row;
});

/** Reach an adapter that can send the reply now. A run that ended or is stopping takes none. */
const reachSender = Effect.fn(function* ({ access, input }: Call, run: Run) {
  const native = yield* bindNative(access.session, run);

  const isOver = native._tag === "ended" || stopping(run.progress);

  if (isOver) {
    return yield* Effect.fail(conflict("stale"));
  }

  const canSend = native._tag === "reached" && native.adapter.replies.has(input.reply.kind);

  if (!canSend) {
    return yield* Effect.fail(conflict("unsupported"));
  }

  return native.adapter;
});

/** The run still works under the grant and the plan of the decision. */
function isSameWork(run: Run, { grantId, planDigest }: Decision) {
  return grantOf(run) === grantId && run.ticket.digest === planDigest;
}

/** Check everything anew that a send needs, because each fact can have changed since the claim. */
const requireSender = Effect.fn(function* (call: Call, decision: Decision) {
  const run = yield* loadRun(call);

  if (!isSameWork(run, decision)) {
    return yield* Effect.fail(conflict("stale"));
  }

  const adapter = yield* reachSender(call, run);

  // The grant comes last, so that nothing waits between its check and the send.
  if (!isGranted(call, decision)) {
    return yield* Effect.fail(denied);
  }

  return adapter;
});

/** Send the saved reply once, and then ask what became of the request. */
const sendSaved = Effect.fn(function* (adapter: DecisionAdapter, decision: Decision) {
  const sent = yield* requireClaim(sentReplyOf(decision));

  // A failed send may still have taken effect, so only the lookup tells the outcome.
  yield* Effect.result(adapter.reply(sent));

  return yield* lookUp(adapter, decision);
});

/** Take back the claim that this call made, because nothing was sent for it. */
const takeBack = Effect.fn(function* (decision: Decision) {
  const { retry } = yield* requireClaim(sentReplyOf(decision));

  yield* withdrawReply(decision, retry).pipe(Effect.mapError(serviceFailure));
});

/** Send a reply that this call claimed, or take the claim back if it may not be sent any more. */
const sendClaimed = Effect.fn(function* (call: Call, decision: Decision) {
  const sender = yield* Effect.result(requireSender(call, decision));

  if (Result.isFailure(sender)) {
    yield* takeBack(decision);

    return yield* Effect.fail(sender.failure);
  }

  return yield* sendSaved(sender.success, decision);
});

/** The lookup proved that the same claim is still without effect, so its reply can go out again. */
function isUnsent(found: Decision, claimed: Decision) {
  return found.state === "intended" && found.retry === claimed.retry;
}

/**
 * Go on with a claim of an earlier call. The lookup comes first, and only a request that is still
 * open on its own instance gets the saved reply again. A refusal keeps the claim.
 */
const resumeReply = Effect.fn(function* (call: Call, run: Run, decision: Decision) {
  if (decision.settledAt !== null) {
    return decision;
  }

  const native = yield* bindNative(call.access.session, run);

  // Nobody can be asked, so the saved state is all that is known.
  if (native._tag !== "reached") {
    return decision;
  }

  const found = yield* lookUp(native.adapter, decision);

  if (!isUnsent(found, decision)) {
    return found;
  }

  const adapter = yield* requireSender(call, found);

  return yield* sendSaved(adapter, found);
});

/** Build the claim of a reply under the present grant and plan of the run. */
function claimOf({ access, input }: Call, run: Run): Parameters<typeof claimReply>[1] {
  const { requestId, seen, reply } = input;

  return {
    actorId: access.session.actorId,
    requestId,
    seen,
    planDigest: run.ticket.digest,
    grantId: grantOf(run),
    reply,
  };
}

/** Require a host that answers now. A claim that cannot be sent would keep other clients out. */
const requireHost = Effect.fn(function* (call: Call, run: Run, row: Decision) {
  const adapter = yield* reachSender(call, run);

  const finding = yield* askHost(adapter.find(lookupOf(row)));

  if (finding === undefined) {
    return yield* Effect.fail(conflict("unsupported"));
  }
});

/** Claim the reply, or find the same claim of an earlier call. */
const claimOnce = Effect.fn(function* (call: Call, run: Run, row: Decision) {
  // Only a pending decision takes a new claim. For any other one the store finds the repeat.
  if (row.state === "pending") {
    yield* requireHost(call, run, row);
  }

  const answer = yield* claimReply(row, claimOf(call, run)).pipe(Effect.mapError(serviceFailure));

  if (answer._tag === "refused") {
    return yield* Effect.fail(conflict(answer.reason));
  }

  return answer;
});

/** Bring one reply from its claim to the state that the native side proves. */
const settleReply = Effect.fn(function* (call: Call, run: Run, row: Decision) {
  const { _tag, decision } = yield* claimOnce(call, run, row);

  const settled: ReplyStep<Decision> =
    _tag === "claimed" ? sendClaimed(call, decision) : resumeReply(call, run, decision);

  return yield* settled;
});

/** Read the receipt of exactly this request. The row can hold a later claim of somebody else. */
function requestedReceipt({ access, input }: Call, decision: Decision) {
  const receipt = ownReceipt(access, decision);

  return receipt?.requestId === input.requestId ? receipt : undefined;
}

/** Work under the grant for this decision. Losing the grant hides every outcome, also a failure. */
const underGrant = Effect.fn(function* <A>(call: Call, row: Decision, work: ReplyStep<A>) {
  if (!isGranted(call, row)) {
    return yield* Effect.fail(denied);
  }

  const result = yield* Effect.result(work);

  if (!isGranted(call, row)) {
    return yield* Effect.fail(denied);
  }

  return yield* Effect.fromResult(result);
});

/**
 * Send the reply of one actor to a native request at most once, or return what is known about the
 * same request sent earlier. The reply is no approval of Tessera. A closed connection does not stop
 * a reply that has begun.
 * @param session Authenticated session with its setting for decisions.
 * @param input Validated reply.
 * @returns A receipt with the state that the native side proved, which can be another outcome.
 */
export function answerPending(
  session: ClientSession,
  input: typeof Answer.Type,
): ReplyStep<typeof AnswerReceipt.Type> {
  return Effect.gen(
    /** Find the decision, settle the reply under the grant and release the receipt. */
    function* answer() {
      yield* requireSettings(session);

      const call: Call = {
        access: createSessionAccess(session),
        key: keyOf(input),
        input,
      };

      const run = yield* loadRun(call);

      const row = yield* requireRow(call);

      // The server interrupts a request without a client. The outcome must still reach the store.
      const work = Effect.uninterruptible(settleReply(call, run, row));

      const settled = yield* underGrant(call, row, work);

      return yield* requireClaim(requestedReceipt(call, settled));
    },
  );
}
