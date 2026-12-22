import { isDeepStrictEqual } from "node:util";
import type { OpenCodeClient } from "@opencode/client";
import { Context, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { nativeSource } from "./native-source.ts";
import {
  assignment,
  bindSessionTransport,
  canSubmitSession,
  denied,
  failedObservation,
  isRunningWithoutOutcome,
  runningObservation,
  unknownObservation,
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
) {
  const assigned = assignment(options, sql, plan.restriction);

  const { client, create, locate, authorize, readHistory } = assigned;

  const { sessionActivity, sendPrompt } = bindSessionTransport(assigned);

  const source = nativeSource(client, options, plan);

  /** A session must still be empty after source verification to qualify for its first prompt. */
  const claimSession = Effect.fn(function* (
    target: Target,
    session: string,
    checkDispatch: () => void,
  ) {
    const saved = yield* locate(target, "dispatch");

    if (!saved) {
      return yield* uncertain;
    }

    if (!canSubmitSession(saved, session)) {
      return yield* uncertain;
    }

    yield* source.initialize(session);

    yield* source.verify(saved, checkDispatch);

    const messages = yield* readHistory(target, session, "dispatch");
    if (messages.length) {
      return yield* uncertain;
    }

    // Claim before sending: the server can accept a prompt even if its reply is lost.
    yield* saved.store.claim(session, permit);

    // The claim can block while another request revokes access.
    yield* source.verify(saved, checkDispatch);
  });

  /** Submit one read and return its session only after receiving a matching receipt. */
  const submit = Effect.fn(function* (target: Target) {
    const session = yield* create(target);

    /** Verify dispatch authorization for the specified target. */
    const checkDispatch = () => authorize(target, "dispatch");

    yield* claimSession(target, session, checkDispatch);

    yield* sendPrompt(target, session, plan.text);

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

    // Live context includes private history. Check access before asking for it.
    yield* source.identity();

    /** Verify that the target permits the requested grant or observation. */
    function authorizeReopenedWork() {
      return authorize(target, action);
    }

    yield* source.verify(saved, authorizeReopenedWork);

    return saved;
  });

  /** Find the planned read call in the target session's history. */
  const inspect = Effect.fn(function* (
    target: Target,
    session: string,
    action:
      /** The caller inspects session history to match a pending permission request. */
      | "grant"
      /** The caller inspects session history to reconcile the recorded read outcome. */
      | "observe",
  ) {
    const messages = yield* readHistory(target, session, action);

    return readCall(target, messages, plan);
  });

  /** Fetch the current permission list through the same cancellable transport as the reply. */
  function pendingPermissions(sessionID: string) {
    /** Fetch pending permission requests for the saved OpenCode session. */
    function listSessionRequests(signal: AbortSignal) {
      return client.permission.list(
        {
          sessionID,
        },
        {
          signal,
        },
      );
    }

    return remote(listSessionRequests);
  }

  /** Identify a single native ask for the exact inspected tool call before recording a grant. */
  const pendingRequest = Effect.fn(function* (target: Target, sessionID: string) {
    const requests = yield* pendingPermissions(sessionID);
    if (!Array.isArray(requests)) {
      return yield* uncertain;
    }

    if (!requests.length) {
      return undefined;
    }

    const [request] = requests;

    // Every nonempty list triggers inspection first, so history failures take precedence over a mismatch.
    const call = yield* inspect(target, sessionID, "grant");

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

    const match = yield* pendingRequest(target, sessionID);
    if (!match) {
      return "waiting" as const;
    }

    // Persist first so an ambiguous reply cannot cause a second approval.
    yield* saved.store.grant(sessionID, match.key);

    /** Recheck permission to approve this target's read during source verification. */
    function authorizeReadGrant() {
      return authorize(target, "grant");
    }

    yield* source.verify(saved, authorizeReadGrant);

    yield* replyOnce(target, sessionID, match.request);

    return "sent" as const;
  });

  /** Revalidate both grants after the remote reads and before exposing provenance. */
  const requireObservationAccess = Effect.fn(function* (target: Target) {
    // A role can be revoked while OpenCode is fetching evidence.
    yield* source.identity();

    if (!options.allow(target, "observe")) {
      return yield* denied;
    }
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
      return active[session] || !outcome;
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

    const call = yield* inspect(target, session, "observe");

    const active = yield* sessionActivity();

    const result = reconcileRead(saved, call, active);
    if ("state" in result) {
      return result;
    }

    yield* requireObservationAccess(target);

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

/** Bind an isolated, trusted OpenCode installation and one reviewed public read profile. */
export function openCodeResearch(
  options: Options,
  profile: ReadProfile,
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

        /** Convert profile compilation errors into source failures identifying an unsafe profile. */
        function unsafeProfile() {
          return new SourceFailure({
            reason: "UnsafeProfile",
          });
        }

        const plan = yield* Effect.try({
          try: compileProfile,
          catch: unsafeProfile,
        });

        return research(sql, options, plan, permit);
      },
    ),
  );
}
