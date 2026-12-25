import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Effect, Result, Schema as S } from "effect";
import { SqlClient, type Statement } from "effect/sql";
import {
  judgeReply,
  Reply,
  Shown,
  transition,
  type DecisionState,
  type Found,
  type NativeRequest,
} from "../core/decision.ts";
import { jsonDigest } from "../digest.ts";
import { commitStep, type StoreStep } from "./host-receipts.ts";

/** Supply the run that native requests belong to, with its present grant and plan. */
export type DecisionRun = {
  /** Identify the project of the run. */
  readonly projectId: string;

  /** Identify the run. */
  readonly runId: string;

  /** Identify the execution that waits for the replies. */
  readonly executionId: string;

  /** Identify the grant under which the execution works. */
  readonly grantId: string;

  /** Supply the digest of the plan under which the execution works. */
  readonly planDigest: string;
};

/** Identify the run whose decisions are read. */
export type RunKey = Pick<
  DecisionRun,
  /** Select the project of the run. */
  | "projectId"
  /** Select the run within the project. */
  | "runId"
>;

/** Receive one stored decision. Every time is in epoch milliseconds of the database clock. */
export type Decision = DecisionRun &
  NativeRequest & {
    /** Receive the ID under which a client replies. */
    readonly decisionId: string;

    /** Receive the digest of the shown request, which a claim must repeat. */
    readonly shownDigest: string;

    /** Receive the time after which no reply can be claimed. */
    readonly deadline: number;

    /** Receive where the decision stands. */
    readonly state: DecisionState;

    /** Receive who claimed the reply. */
    readonly actorId:
      /** This actor claimed it. */
      | string
      /** Nobody has claimed a reply. */
      | null;

    /** Receive the request ID of the claim. */
    readonly requestId:
      /** The actor sent the claim under this ID. */
      | string
      /** Nobody has claimed a reply. */
      | null;

    /** Receive the claimed reply. It never changes, and only a withdrawal removes it. */
    readonly reply:
      /** This reply won. */
      | Reply
      /** Nobody has claimed a reply. */
      | null;

    /** Receive the ID under which the reply is sent, also when it is sent again. */
    readonly retry:
      /** The claim made this ID. */
      | string
      /** Nobody has claimed a reply. */
      | null;

    /** Receive the time at which the reply was claimed. */
    readonly claimedAt:
      /** The claim was stored at this time. */
      | number
      /** Nobody has claimed a reply. */
      | null;

    /** Receive the time at which the request was first stored. */
    readonly createdAt: number;

    /** Receive the time at which the decision reached its final state. */
    readonly settledAt:
      /** The state is final since this time. */
      | number
      /** The state can still change. */
      | null;
  };

/** Identify one stored decision. */
export type DecisionKey = Pick<
  Decision,
  /** Select the project of the decision. */
  | "projectId"
  /** Select the decision within the project. */
  | "decisionId"
>;

/** Supply the reply of one actor together with the facts under which it was given. */
export type Claim = {
  /** Identify the authenticated actor. */
  readonly actorId: string;

  /** Identify the command. A repeat under the same ID returns the first result. */
  readonly requestId: string;

  /** Supply the digest of the request as the actor saw it. */
  readonly seen: string;

  /** Supply the digest of the present plan. */
  readonly planDigest: string;

  /** Identify the present grant. */
  readonly grantId: string;

  /** Supply the reply itself. */
  readonly reply: Reply;
};

/** Say why a claim was refused. The first reason in this order counts. */
export type ClaimRefusal =
  /** The request ID already belongs to another reply or to another decision. */
  | "otherReply"
  /** Another reply won, or the decision ended. */
  | "settled"
  /** The deadline passed before the claim. */
  | "expired"
  /** The actor saw another text, or the plan or the grant changed. */
  | "stale"
  /** The request does not take this reply. */
  | "invalid";

/** Say that the row holds the reply of the claim. */
type Accepted =
  /** The claim won just now. */
  | "claimed"
  /** The same claim won earlier. */
  | "replayed";

/** Receive the answer to a claim. */
export type ClaimAnswer =
  /** The row holds the reply of the claim. */
  | {
      /** Say whether the claim is new or a repeat. */
      readonly _tag: Accepted;

      /** Receive the decision with the reply and its retry ID. */
      readonly decision: Decision;
    }
  /** The reply was not stored. */
  | {
      /** Mark a refusal. */
      readonly _tag: "refused";

      /** Receive the reason. */
      readonly reason: ClaimRefusal;
    };

/** Supply what the native side reported about a request. */
export type NativeReport = {
  /** Name the reported outcome. */
  readonly found: Found;

  /** Say whether the instance that opened the request made the report. */
  readonly sameInstance: boolean;
};

/** Receive a row before its two JSON columns are validated. */
type DecisionRow = Omit<
  Decision,
  /** The column holds unchecked JSON. */
  | "shown"
  /** The column holds unchecked JSON or null. */
  | "reply"
> & {
  /** Receive the stored request before it is validated. */
  readonly shown: unknown;

  /** Receive the stored reply before it is validated, and null without a claim. */
  readonly reply: unknown;
};

/** Name one thing that can happen to a decision. */
type DecisionEvent = Parameters<typeof transition>[1];

/** Hold everything that decides about a claim, as it was read under both locks. */
type Standing = {
  /** Supply the decision that the claim names. */
  readonly decision: Decision;

  /** Supply the decision that already holds the request ID of the claim. */
  readonly holder:
    /** The actor used the ID for this decision. */
    | Decision
    /** The actor has not used the ID yet. */
    | undefined;

  /** The deadline has passed by the clock of the database. */
  readonly isLate: boolean;
};

/** Name the result of judging a claim. */
type ClaimVerdict =
  /** The row holds the reply or takes it now. */
  | Accepted
  /** The reply is not stored. */
  | ClaimRefusal;

/** Validate a shown request, and reject fields that it does not declare. */
const decodeShown = S.decodeUnknownResult(Shown, {
  onExcessProperty: "error",
});

/** Validate a reply, and reject fields that it does not declare. */
const decodeReply = S.decodeUnknownResult(Reply, {
  onExcessProperty: "error",
});

/** Take a validated value. Another shape is a defect of the caller or of the row. */
function requireShape<A>(decoded: Result.Result<A, unknown>): Effect.Effect<A> {
  if (Result.isFailure(decoded)) {
    // The decoding error prints the rejected value, which can hold a question or an answer.
    return Effect.die(Error("A decision has an unexpected shape."));
  }

  return Effect.succeed(decoded.success);
}

/** Validate the JSON columns of one row. */
const decisionFrom = Effect.fn(function* (row: DecisionRow) {
  const decision: Decision = {
    ...row,
    shown: yield* requireShape(decodeShown(row.shown)),
    reply: row.reply === null ? null : yield* requireShape(decodeReply(row.reply)),
  };

  return decision;
});

/** Match the row of one decision. */
function ofKey(sql: SqlClient.SqlClient, { projectId, decisionId }: DecisionKey) {
  return sql`project_id=${projectId} and decision_id=${decisionId}`;
}

/** Read the decisions that match a condition, the oldest first. */
const selectDecisions = Effect.fn(function* (condition: Statement.Fragment) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<DecisionRow>`select project_id as "projectId",run_id as "runId",
      execution_id as "executionId",grant_id as "grantId",plan_digest as "planDigest",
      source,instance,session,request,shown,
      decision_id as "decisionId",shown_digest as "shownDigest",state,
      actor_id as "actorId",request_id as "requestId",reply,retry,
      floor(extract(epoch from deadline)*1000)::float8 as deadline,
      floor(extract(epoch from claimed_at)*1000)::float8 as "claimedAt",
      floor(extract(epoch from created_at)*1000)::float8 as "createdAt",
      floor(extract(epoch from settled_at)*1000)::float8 as "settledAt"
    from tessera_decisions
    where ${condition}
    order by created_at,decision_id`;

  return yield* Effect.forEach(rows, decisionFrom);
});

/** Read the one decision that matches a condition. A missing row is a defect of the caller. */
const requireDecision = Effect.fn(function* (condition: Statement.Fragment) {
  const [decision] = yield* selectDecisions(condition);

  if (decision === undefined) {
    return yield* Effect.die(Error("The decision does not exist."));
  }

  return decision;
});

/** Read the decision under a key. */
const readDecision = Effect.fn(function* (key: DecisionKey) {
  const sql = yield* SqlClient.SqlClient;

  return yield* requireDecision(ofKey(sql, key));
});

/** Add a request as pending. A known request keeps its ID, its text and its deadline. */
const insertRequest = Effect.fn(function* (
  { projectId, runId, executionId, grantId, planDigest }: DecisionRun,
  native: NativeRequest,
  windowSeconds: number,
) {
  const sql = yield* SqlClient.SqlClient;

  const { source, instance, session, request } = native;

  // The type allows undeclared fields, and one of them could carry another text into the row.
  const shown = yield* requireShape(decodeShown(native.shown));

  const decisionId = `DECISION-${randomUUID()}`;

  yield* sql`insert into tessera_decisions(
      project_id,decision_id,run_id,execution_id,grant_id,source,instance,session,request,
      shown,shown_digest,plan_digest,deadline)
    values(${projectId},${decisionId},${runId},${executionId},${grantId},
      ${source},${instance},${session},${request},
      ${JSON.stringify(shown)}::jsonb,${jsonDigest(shown)},${planDigest},
      clock_timestamp()+make_interval(secs => ${windowSeconds}::float8))
    on conflict(project_id,run_id,source,instance,session,request) do nothing`;
});

/** Read the decision of one native request. */
const readRequest = Effect.fn(function* (
  { projectId, runId }: DecisionRun,
  { source, instance, session, request }: NativeRequest,
) {
  const sql = yield* SqlClient.SqlClient;

  return yield* requireDecision(sql`project_id=${projectId} and run_id=${runId}
    and source=${source} and instance=${instance} and session=${session}
    and request=${request}`);
});

/** Store every request that is new, and read the decisions in the order of the requests. */
const storeRequests = Effect.fn(function* (
  run: DecisionRun,
  requests: readonly NativeRequest[],
  windowSeconds: number,
) {
  const decisions: Decision[] = [];

  for (const native of requests) {
    yield* insertRequest(run, native, windowSeconds);

    decisions.push(yield* readRequest(run, native));
  }

  return decisions;
});

/**
 * Store the open requests of a run. A request that is seen again keeps its row unchanged.
 * @param run Run of the requests with its present grant and plan.
 * @param requests Requests that a native tool holds open.
 * @param windowSeconds Time to reply in seconds, counted from now by the clock of the database.
 * @returns The decisions of these requests in their order, and no other decision of the run.
 */
export function observeDecisions(
  run: DecisionRun,
  requests: readonly NativeRequest[],
  windowSeconds: number,
): StoreStep<readonly Decision[]> {
  return commitStep(storeRequests(run, requests, windowSeconds));
}

/** Serialize the claims of one actor under one request ID until the end of the transaction. */
const lockRequestId = Effect.fn(function* (
  { projectId }: DecisionKey,
  { actorId, requestId }: Claim,
) {
  const sql = yield* SqlClient.SqlClient;

  const key = `decision-reply/${JSON.stringify([projectId, actorId, requestId])}`;

  yield* sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`;
});

/** Keep every other writer from one decision until the end of the transaction. */
const lockDecision = Effect.fn(function* (key: DecisionKey) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`select 1 from tessera_decisions where ${ofKey(sql, key)} for update`;
});

/** Find the decision for which the actor used the request ID of a claim. */
const findReplyHolder = Effect.fn(function* (
  { projectId }: DecisionKey,
  { actorId, requestId }: Claim,
) {
  const sql = yield* SqlClient.SqlClient;

  const [holder] = yield* selectDecisions(sql`project_id=${projectId}
    and actor_id=${actorId} and request_id=${requestId}`);

  return holder;
});

/** Compare the deadline with the clock of the database. */
const isPastDeadline = Effect.fn(function* (key: DecisionKey) {
  const sql = yield* SqlClient.SqlClient;

  const late = yield* sql`select 1 from tessera_decisions
    where ${ofKey(sql, key)} and deadline<=clock_timestamp()`;

  return late.length !== 0;
});

/** Read everything that decides about a claim. The caller holds both locks. */
const readStanding = Effect.fn(function* (key: DecisionKey, claim: Claim) {
  const standing: Standing = {
    decision: yield* readDecision(key),
    holder: yield* findReplyHolder(key, claim),
    isLate: yield* isPastDeadline(key),
  };

  return standing;
});

/** The holder of the request ID is this decision, and it holds this reply. */
function isReplay(holder: Decision, { decisionId }: Decision, { reply }: Claim) {
  // The database orders the keys of JSON anew, so only the structure can be compared.
  return holder.decisionId === decisionId && isDeepStrictEqual(holder.reply, reply);
}

/** The decision takes no claim in its present state. */
function isSettled({ state }: Decision) {
  const next = transition(state, {
    _tag: "claimed",
  });

  return next === "refused";
}

/** The actor saw another text, or the plan or the grant is not the one of the request. */
function isStale({ shownDigest, planDigest, grantId }: Decision, claim: Claim) {
  const sawOtherText = claim.seen !== shownDigest;

  return sawOtherText || claim.planDigest !== planDigest || claim.grantId !== grantId;
}

/** Judge a claim. A repeat comes first, so that it gets the same answer at any later time. */
function judgeClaim({ decision, holder, isLate }: Standing, claim: Claim): ClaimVerdict {
  if (holder !== undefined) {
    return isReplay(holder, decision, claim) ? "replayed" : "otherReply";
  }

  // The state comes before the deadline, so that a claimed decision never expires.
  if (isSettled(decision)) {
    return "settled";
  }

  if (isLate) {
    return "expired";
  }

  if (isStale(decision, claim)) {
    return "stale";
  }

  return judgeReply(decision.shown, claim.reply) === "ok" ? "claimed" : "invalid";
}

/** The state can still change, so the decision has no end yet. */
function isOpen(state: DecisionState) {
  return state === "pending" || state === "intended" || state === "uncertain";
}

/** Move a locked decision to where an event leads. An event that does not apply writes nothing. */
const moveDecision = Effect.fn(function* (decision: Decision, event: DecisionEvent) {
  const sql = yield* SqlClient.SqlClient;

  const next = transition(decision.state, event);

  if (next === "refused") {
    return;
  }

  yield* sql`update tessera_decisions set state=${next},
      settled_at=case when ${isOpen(next)}::boolean then null else clock_timestamp() end
    where ${ofKey(sql, decision)}`;
});

/** Store the winning reply with its actor, its time and a new retry ID. */
const saveReply = Effect.fn(function* (key: DecisionKey, { actorId, requestId, reply }: Claim) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_decisions set actor_id=${actorId},request_id=${requestId},
      reply=${JSON.stringify(reply)}::jsonb,retry=${randomUUID()}::uuid,
      claimed_at=clock_timestamp()
    where ${ofKey(sql, key)}`;
});

/** Add the audit row of a claim. It names the decision and holds no question, option or answer. */
const auditClaim = Effect.fn(function* (
  { projectId, decisionId }: DecisionKey,
  { actorId, requestId }: Claim,
) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`insert into tessera_audit(
      project_id,request_id,actor_id,action,target,policy,event,result,reason)
    values(${projectId},${requestId},${actorId},'write.answer',${decisionId},
      'client-v1','answer','allowed','allow')`;
});

/** Write what a verdict leaves behind. Only a new claim and a late one leave anything. */
const recordVerdict = Effect.fn(function* (
  decision: Decision,
  claim: Claim,
  verdict: ClaimVerdict,
) {
  if (verdict === "claimed") {
    yield* saveReply(decision, claim);

    yield* moveDecision(decision, {
      _tag: "claimed",
    });

    yield* auditClaim(decision, claim);
  }

  if (verdict === "expired") {
    yield* moveDecision(decision, {
      _tag: "expired",
    });
  }
});

/** The row holds the reply of the claim. */
function isAccepted(verdict: ClaimVerdict): verdict is Accepted {
  return verdict === "claimed" || verdict === "replayed";
}

/** Answer a claim. A refusal is a value, because a failure would undo the expiry of the row. */
const answerClaim = Effect.fn(function* (key: DecisionKey, verdict: ClaimVerdict) {
  if (isAccepted(verdict)) {
    const accepted: ClaimAnswer = {
      _tag: verdict,
      decision: yield* readDecision(key),
    };

    return accepted;
  }

  const refused: ClaimAnswer = {
    _tag: "refused",
    reason: verdict,
  };

  return refused;
});

/** Keep only the declared fields of a claim, so that the judged reply is the stored one. */
const declaredClaim = Effect.fn(function* (claim: Claim) {
  const declared: Claim = {
    ...claim,
    reply: yield* requireShape(decodeReply(claim.reply)),
  };

  return declared;
});

/** Decide about one claim while no other writer can change what it depends on. */
const decideClaim = Effect.fn(function* (key: DecisionKey, sent: Claim) {
  const claim = yield* declaredClaim(sent);

  // The row lock does not cover a second decision that is claimed under the same request ID.
  yield* lockRequestId(key, claim);

  yield* lockDecision(key);

  // Read only now, because the wait for a lock can outlast the deadline.
  const standing = yield* readStanding(key, claim);

  const verdict = judgeClaim(standing, claim);

  yield* recordVerdict(standing.decision, claim, verdict);

  return yield* answerClaim(key, verdict);
});

/**
 * Claim the one reply to a decision. The reply, its retry ID and the audit row are committed
 * together before anything is sent. A late claim ends the decision as expired.
 * @param key Key of a stored decision. An unknown one is a defect.
 * @param claim Reply of an authorized actor with the present plan and grant.
 * @returns The decision with the claimed reply, or the reason of the refusal.
 */
export function claimReply(key: DecisionKey, claim: Claim): StoreStep<ClaimAnswer> {
  return commitStep(decideClaim(key, claim));
}

/** Apply a native report to a locked decision. */
const applyReport = Effect.fn(function* (key: DecisionKey, { found, sameInstance }: NativeReport) {
  yield* lockDecision(key);

  const decision = yield* readDecision(key);

  yield* moveDecision(decision, {
    _tag: "found",
    found,
    sameInstance,
  });

  return yield* readDecision(key);
});

/**
 * Record what the native side reported. A final state never changes, whatever a later report says.
 * @param key Key of a stored decision. An unknown one is a defect.
 * @param report Reported outcome and whether it comes from the original instance.
 * @returns The decision after the report.
 */
export function settleDecision(key: DecisionKey, report: NativeReport): StoreStep<Decision> {
  return commitStep(applyReport(key, report));
}

/** Read where a withdrawal leads. Only the claim that made this retry ID can be withdrawn. */
function withdrawalOf(decision: Decision, retry: string) {
  if (decision.retry !== retry) {
    return "refused";
  }

  return transition(decision.state, {
    _tag: "withdrawn",
  });
}

/** Remove the claim from a locked decision. The state and the claim change in one statement. */
const removeClaim = Effect.fn(function* (key: DecisionKey, state: DecisionState) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_decisions set state=${state},
      actor_id=null,request_id=null,reply=null,retry=null,claimed_at=null
    where ${ofKey(sql, key)}`;
});

/** Withdraw a claim while no other writer can change the decision. */
const applyWithdrawal = Effect.fn(function* (key: DecisionKey, retry: string) {
  yield* lockDecision(key);

  const decision = yield* readDecision(key);

  const next = withdrawalOf(decision, retry);

  if (next === "refused") {
    return decision;
  }

  yield* removeClaim(key, next);

  return yield* readDecision(key);
});

/**
 * Take back a claim whose reply was provably not sent, so that anybody can claim the decision
 * again. A settled decision and the claim of another call stay as they are. The audit row of the
 * claim stays too, and the withdrawal adds none.
 * @param key Key of a stored decision. An unknown one is a defect.
 * @param retry Retry ID that the claim made.
 * @returns The decision afterwards, whether or not it was changed.
 */
export function withdrawReply(key: DecisionKey, retry: string): StoreStep<Decision> {
  return commitStep(applyWithdrawal(key, retry));
}

/** Read the decisions of one run. */
const selectRun = Effect.fn(function* ({ projectId, runId }: RunKey) {
  const sql = yield* SqlClient.SqlClient;

  return yield* selectDecisions(sql`project_id=${projectId} and run_id=${runId}`);
});

/**
 * Read every decision of one run. Like the writing steps, it is blocked on a held restore.
 * @param run Key of the run.
 * @returns The decisions in any state, the oldest first.
 */
export function readDecisions(run: RunKey): StoreStep<readonly Decision[]> {
  return commitStep(selectRun(run));
}
