import { isDeepStrictEqual } from "node:util";
import type { OpenCodeClient } from "@opencode/client";
import { Clock, Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { nativeSource } from "./native-source.ts";
import {
  assignment,
  bindSessionTransport,
  canSubmitSession,
  denied,
  failedObservation,
  isListedAsActive,
  isRunningWithoutOutcome,
  runningObservation,
  unknownObservation,
  type GuardedRead,
  type Options,
  remote,
} from "./opencode.ts";
import { type SubmissionGuard, uncertain } from "./operations.ts";
import { evidence, readCall } from "./read-evidence.ts";
import { compileRead, type ReadPlan, type ReadProfile, SourceFailure } from "./read-profile.ts";
import type { RuntimeFailure, Target } from "./runtime.ts";

/** Research operations can fail through the runtime or the read source. */
type Failure =
  /** Runtime failures can indicate that the execution service is unavailable. */
  | RuntimeFailure
  /** Source failures can identify unsafe read profiles. */
  | SourceFailure;

/** Callers receive one permission request from OpenCode's session permission list. */
type Request = Awaited<ReturnType<OpenCodeClient["permission"]["list"]>>[number];

/** A session and project together identify the research work. */
type Work = {
  /** The session identifier links the work to an OpenCode session. */
  session: string;
  /** The project identifier identifies the project associated with the session. */
  project: string;
};

/** Callers receive read evidence with its session, project, target, and OpenCode build. */
type Provenance = NonNullable<ReturnType<typeof evidence>> &
  Work & {
    /** The target identifies the operation and workspace that the evidence covers. */
    target: Target;
    /** The build string identifies the OpenCode version associated with the evidence. */
    build: string;
  };

/** Observations report read status and include provenance only for completed reads. */
type Observation =
  /** Running, unknown, and failed observations carry no read provenance. */
  | {
      /** The status distinguishes ongoing reads, unknown outcomes, and failed reads. */
      state:
        /** OpenCode reports a running session with no saved outcome. */
        | "running"
        /** Session activity, missing outcomes, or conflicting outcomes leave the read unresolved. */
        | "unknown"
        /** The saved outcome lacks a corresponding read call or supporting evidence. */
        | "failed";
    }
  /** Callers receive read provenance alongside confirmation that the read completed. */
  | {
      /** Completion confirms matching outcomes and supporting evidence for the inactive session. */
      state: "completed";
      /** Provenance links read evidence to its session, project, target, and OpenCode build. */
      provenance: Provenance;
    };

/**
 * Mark the approvals of this module, so that no function without the mark is passed by accident. It
 * is no proof, because a caller can copy it on purpose with `Object.assign`.
 */
const approvalMark = Symbol("tessera/ReadApproval");

/** Name the read that asks for an approval. */
type RequestedRead = {
  /** Identify the operation that asks for the read. */
  readonly target: Target;

  /** Identify the exact read. This is `readDigest(profile)`. */
  readonly inputDigest: string;
};

/** Answer whether one read may be granted now. */
type ApprovalCheck = (call: RequestedRead) => SubmissionGuard;

/**
 * Decide on the Tessera approval of one exact read. It runs in the transaction that records the
 * grant. False refuses the read and keeps the audit entry. A failure or an interruption rolls back
 * both. Only `readApproval` and `noReadApproval` build one, so nobody forgets the terms by accident.
 */
export type ReadApproval = ApprovalCheck & {
  /** Carry the mark that the constructors of this module set. */
  readonly [approvalMark]: true;
};

/** Bind an approval to one operation and one read until it expires. */
type ReadTerms = {
  /** Identify the only operation that may use the approval. */
  readonly operationId: string;

  /** Identify the only read that the approval permits. This is `readDigest(profile)`. */
  readonly inputDigest: string;

  /** Refuse from this moment on, in milliseconds since the Unix epoch. */
  readonly expiresAt: number;
};

/** Turn a check of this module into an approval. */
function markApproval(check: ApprovalCheck): ReadApproval {
  return Object.assign(check, {
    [approvalMark]: true,
  } as const);
}

/** Consume the saved approval that has these terms. */
type Consumption = (terms: ReadTerms) => SubmissionGuard;

/**
 * Build the approval of one exact read.
 * @param terms Operation, read and expiry that the approval names. They are copied.
 * @param consume Consumption of the approval. It runs only for a read that matches the terms, and it
 * receives a copy of them. It must refuse a saved approval with other terms.
 * @returns An approval that refuses every other read without consuming anything.
 */
export function readApproval(terms: ReadTerms, consume: Consumption): ReadApproval {
  const { operationId, inputDigest, expiresAt } = terms;

  /** The approval names this operation and this read. */
  function namesRead(call: RequestedRead) {
    return call.target.operationId === operationId && call.inputDigest === inputDigest;
  }

  /** Consume the approval for the named read, or refuse any other one. */
  const consumeForRead = Effect.fn(function* (call: RequestedRead) {
    // The grant can wait for its transaction, so the time is read only when the check runs.
    const now = yield* Clock.currentTimeMillis;

    // Ask for validity instead of expiry, so that a moment that is not a number refuses too.
    const isApproved = namesRead(call) && now < expiresAt;

    if (!isApproved) {
      return false;
    }

    // A ledger can compare its entry with these terms. Without them, the consumption of one approval
    // could serve two reads.
    return yield* consume({
      operationId,
      inputDigest,
      expiresAt,
    });
  });

  return markApproval(consumeForRead);
}

/** Permit every read. */
function permitRead(): SubmissionGuard {
  return Effect.succeed(true);
}

/** The read needs no Tessera approval. The access policy and the native rules still apply. */
export const noReadApproval: ReadApproval = markApproval(permitRead);

/** Submit a single read, permit its exact native call once, or reconcile without granting access. */
export class Research extends Context.Service<
  Research,
  {
    /** Callers submit a target and receive its session identifier or a failure. */
    submit: (target: Target) => Effect.Effect<string, Failure>;

    /** Callers request one-time approval and receive a waiting status, dispatch confirmation, or failure. */
    grant: (target: Target) => Effect.Effect<
      /** OpenCode lists no permission requests for the target session. */
      | "waiting"
      /** The service sent a one-time approval for the matching permission request. */
      | "sent",
      Failure
    >;

    /** Callers request a target's read status and receive an observation or failure. */
    observe: (target: Target) => Effect.Effect<Observation, Failure>;
  }
>()("tessera/Research") {}

/** Require matching action and input, exactly one wildcard resource, and no mandatory-approval flag. */
function canGrant(request: Request, plan: ReadPlan) {
  // OpenCode 2.5.1 marks mandatory human approvals with required: true.
  return (
    request.metadata?.required === undefined &&
    request.action === plan.action &&
    isDeepStrictEqual(request.resources, ["*"]) &&
    isDeepStrictEqual(request.metadata?.input, plan.input)
  );
}

/** Match an eligible, identified request to the session's message and unresolved running tool call. */
function pending(
  request: Request,
  call: NonNullable<ReturnType<typeof readCall>>,
  plan: ReadPlan,
  session: string,
) {
  return (
    !call.outcome &&
    call.item.state.status === "running" &&
    request.sessionID === session &&
    request.id &&
    canGrant(request, plan) &&
    request.source?.type === "tool" &&
    request.source.messageID === call.message &&
    request.source.id === call.item.id
  );
}

/** Only verified, authorized evidence may leave the runtime. */
function completedRead(provenance: Provenance) {
  return {
    state: "completed",
    provenance,
  } as const;
}

/** Build a service to submit, authorize, and observe reads under one plan. */
function research(
  sql: SqlClient.SqlClient,
  options: Options,
  plan: ReadPlan,
  permit: SubmissionGuard,
  approval: ReadApproval,
) {
  const assigned = assignment(options, sql, plan.restriction);

  const { client, create, locate, authorize, guard, confirm, withholdFailure, readHistory } =
    assigned;

  const { sessionActivity, sendPrompt } = bindSessionTransport(assigned);

  const source = nativeSource(client, options, plan);

  /** A session must still be empty after source verification to qualify for its first prompt. */
  const claimSession = Effect.fn(function* (
    target: Target,
    session: string,
    whileAllowed: GuardedRead,
  ) {
    const saved = yield* locate(target, "dispatch");

    if (!saved) {
      return yield* uncertain;
    }

    if (!canSubmitSession(saved, session)) {
      return yield* uncertain;
    }

    yield* source.initialize(session, whileAllowed);

    yield* source.verify(saved, whileAllowed);

    const messages = yield* readHistory(session, whileAllowed);
    if (messages.length) {
      return yield* uncertain;
    }

    // Claim before sending: the server can accept a prompt even if its reply is lost.
    yield* withholdFailure(saved.store.claim(session, permit), target, "dispatch");

    // The claim can block while another request revokes access.
    yield* source.verify(saved, whileAllowed);
  });

  /** Submit one read and return its session only after receiving a matching receipt. */
  const submit = Effect.fn(function* (target: Target) {
    const session = yield* create(target);

    yield* claimSession(target, session, guard(target, "dispatch"));

    yield* sendPrompt(target, session, plan.text);

    // The prompt stays sent, but its session is private once access has ended.
    yield* confirm(target, "dispatch");

    return session;
  });

  /** Report uncertainty without a saved submission; otherwise verify identity and access before reopening. */
  const reopen = Effect.fn(function* (
    target: Target,
    action:
      /** The caller reopens submitted work to authorize its pending read. */
      | "grant"
      /** The caller reopens submitted work to inspect progress without granting permission. */
      | "observe",
  ) {
    const saved = yield* locate(target, action);
    if (!saved?.submitted) {
      return yield* uncertain;
    }

    const whileAllowed = guard(target, action);

    // Live context includes private history. Check the source account before asking for it.
    yield* source.identity(whileAllowed);

    yield* source.verify(saved, whileAllowed);

    return saved;
  });

  /** Find the planned read call in the target session's history. */
  const inspect = Effect.fn(function* (target: Target, session: string, whileAllowed: GuardedRead) {
    const messages = yield* readHistory(session, whileAllowed);

    return readCall(target, messages, plan);
  });

  /** Fetch the current permission list through the same cancellable transport as the reply. */
  function pendingPermissions(sessionID: string, whileAllowed: GuardedRead) {
    /** Fetch pending permission requests for the saved OpenCode session. */
    function listSessionRequests(signal: AbortSignal) {
      /** Request the asks that still wait for a decision. */
      function requestPermissions() {
        return client.permission.list(
          {
            sessionID,
          },
          {
            signal,
          },
        );
      }

      return whileAllowed(requestPermissions);
    }

    return remote(listSessionRequests);
  }

  /** Identify a single native ask for the exact inspected tool call before recording a grant. */
  const pendingRequest = Effect.fn(function* (
    target: Target,
    sessionID: string,
    whileAllowed: GuardedRead,
  ) {
    const requests = yield* pendingPermissions(sessionID, whileAllowed);
    if (!Array.isArray(requests)) {
      return yield* uncertain;
    }

    if (!requests.length) {
      return undefined;
    }

    const [request] = requests;

    // Every nonempty list triggers inspection first, so history failures take precedence over a mismatch.
    const call = yield* inspect(target, sessionID, whileAllowed);

    if (!request) {
      return yield* denied;
    }

    if (requests.length !== 1) {
      return yield* denied;
    }

    if (!call) {
      return yield* denied;
    }

    if (!pending(request, call, plan, sessionID)) {
      return yield* denied;
    }

    return {
      request,
      key: call.key,
    };
  });

  /** Reauthorize at the transport boundary; the permission can change after the grant is saved. */
  function replyOnce(target: Target, sessionID: string, request: Request) {
    /** Recheck grant authorization and approve the session's specific permission request once. */
    function sendOneTimeApproval(signal: AbortSignal) {
      authorize(target, "grant");

      return client.permission.reply(
        {
          sessionID,
          requestID: request.id,
          decision: "once",
        },
        {
          signal,
        },
      );
    }

    return remote(sendOneTimeApproval);
  }

  /** Consume the approval of this exact read in the transaction that records its grant. */
  function recordGrant(
    { store, session }: Effect.Success<ReturnType<typeof reopen>>,
    target: Target,
    call: string,
  ) {
    const consumption = approval({
      target,
      inputDigest: plan.restriction.profile,
    });

    return withholdFailure(store.grant(session, call, consumption), target, "grant");
  }

  /** Return waiting for no requests, deny mismatches, and approve a sole match once. */
  const grant = Effect.fn(function* (target: Target) {
    const saved = yield* reopen(target, "grant");

    /** The saved work already records a grant or an outcome. */
    function hasGrantOrOutcome() {
      return saved.grant !== null || saved.outcome;
    }

    if (hasGrantOrOutcome()) {
      return yield* uncertain;
    }

    const sessionID = saved.session;

    const whileAllowed = guard(target, "grant");

    const match = yield* pendingRequest(target, sessionID, whileAllowed);
    if (!match) {
      return "waiting" as const;
    }

    // Persist first so an ambiguous reply cannot cause a second approval.
    yield* recordGrant(saved, target, match.key);

    yield* source.verify(saved, whileAllowed);

    yield* replyOnce(target, sessionID, match.request);

    // OpenCode accepted the approval and nobody can resend it, so report that even if access ended.
    return "sent" as const;
  });

  /** Resolve incomplete observations before attempting to release any evidence. */
  function reconcileRead(
    saved: Effect.Success<ReturnType<typeof reopen>>,
    call: ReturnType<typeof readCall>,
    active: Effect.Success<ReturnType<typeof sessionActivity>>,
  ) {
    const { session, outcome } = saved;

    if (isRunningWithoutOutcome(active[session], outcome)) {
      return runningObservation();
    }

    /** Active sessions and sessions without a saved outcome lack a final result. */
    function isUnsettled() {
      return isListedAsActive(active, session) || !outcome;
    }

    if (isUnsettled()) {
      return unknownObservation();
    }

    if (!call) {
      return failedObservation();
    }

    if (call.outcome !== outcome) {
      return unknownObservation();
    }

    return evidence(plan, call, saved.grant) ?? failedObservation();
  }

  /** Recheck access after fetching activity and before exposing verified read provenance. */
  const observe = Effect.fn(function* (target: Target) {
    const saved = yield* reopen(target, "observe");

    const { session, project } = saved;

    const whileAllowed = guard(target, "observe");

    const call = yield* inspect(target, session, whileAllowed);

    const active = yield* sessionActivity(whileAllowed);

    const result = reconcileRead(saved, call, active);
    if ("state" in result) {
      return result;
    }

    // The source account and the caller's access can both change while evidence is being fetched.
    yield* source.identity(whileAllowed);

    const provenance = {
      ...result,
      session,
      project,
      target,
      build: "2.5.1",
    };

    return completedRead(provenance);
  });

  return Research.of({
    submit,
    grant,
    observe,
  });
}

/**
 * Bind an isolated, trusted OpenCode installation and one reviewed public read profile.
 * @param options Service, project and access rule of the operation. Research cannot enforce the
 * approved route of a restricted stage, so its key must be absent.
 * @param profile Reviewed read profile, which is fixed when the layer is built.
 * @param approval Tessera approval of the read. The terms of `readApproval` are fixed when the
 * layer is built, so its `grant` serves only the operation that they name. Another operation or a
 * new expiry needs a new layer. Pass `noReadApproval` for a read that needs none. It has no such
 * limit.
 * @param permit Guard that runs inside the submission transaction. Without it every claim passes.
 * @returns A layer that provides `Research` and fails for an unsafe profile or a restricted route.
 */
export function openCodeResearch(
  options: Omit<
    Options,
    /** Only the stage adapter enforces an approved route. */
    "restricted"
  >,
  profile: ReadProfile,
  approval: ReadApproval,
  permit: SubmissionGuard = Effect.succeed(true),
) {
  return Layer.effect(
    Research,
    Effect.gen(
      /** Build the research service with the SQL client, compiled plan, and submission guard. */
      function* buildResearchService() {
        const sql = yield* SqlClient.SqlClient;

        /** Compile the supplied read profile into a read plan. */
        function compileProfile() {
          return compileRead(profile);
        }

        /** Describe a profile that does not compile or a restriction that would be ignored. */
        function unsafeProfile() {
          return new SourceFailure({
            reason: "UnsafeProfile",
          });
        }

        // The type cannot refuse a variable that was declared with every option.
        if ("restricted" in options) {
          return yield* unsafeProfile();
        }

        const plan = yield* Effect.try({
          try: compileProfile,
          catch: unsafeProfile,
        });

        return research(sql, options, plan, permit, approval);
      },
    ),
  );
}
