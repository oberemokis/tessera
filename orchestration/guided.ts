import { Context, Effect, Schema as S } from "effect";
import {
  Blocked,
  observed,
  stopping,
  type Progress,
  type Run,
  type Ticket,
  type Work,
} from "../core/guided.ts";
import { Cancellation, Dispatch, Reconciliation, Sessions, Target } from "../runtime/runtime.ts";
import { negotiate } from "../runtime/negotiation.ts";
import { inspectRun, type Policy } from "./preflight.ts";

/** Each successful write commits before returning the new cursor. */
export class GuidedWriter extends Context.Service<
  GuidedWriter,
  {
    /** Use a ticket to retrieve the guided run or receive a blocking reason. */
    readonly read: (ticket: Ticket) => Effect.Effect<Run, Blocked>;

    /** Submit the ticket and progress to receive the committed run or a blocking reason. */
    readonly save: (ticket: Ticket, next: Progress) => Effect.Effect<Run, Blocked>;
  }
>()("tessera/GuidedWriter") {}

/** List what implementation work needs from its executor. Launch records the same list in the binding. */
export const agentCapabilities = ["loadSession", "dispatch", "observe", "requestCancellation"];

/** All prompt capabilities must still be allowed at the submission fence. */
export function canSubmit(capabilities: readonly string[]) {
  /** Return whether the available capabilities include this submission requirement. */
  function hasSubmissionCapability(name: string) {
    return capabilities.includes(name);
  }

  return agentCapabilities.every(hasSubmissionCapability);
}

/** Require observation while stopping, add cancellation for interrupts, and require all submission capabilities otherwise. */
function requirements(work: Work) {
  if (work._tag === "interrupt") {
    return ["observe", "requestCancellation"];
  }

  if (stopping(work)) {
    return ["observe"];
  }

  return agentCapabilities;
}

/** A later policy can narrow access but cannot silently add checks to the approved plan. */
export function permitted(snapshot: Run["definition"]["snapshot"], policy: Policy, used: number) {
  const checks = snapshot.values["evaluation.checks"];

  /** Return whether the approved plan omits this policy-required check. */
  function omitsRequiredCheck(check: string) {
    return !checks.includes(check);
  }

  /** Detect required checks absent from the current policy input. */
  function missingRequiredCheck() {
    return policy.requiredChecks.some(omitsRequiredCheck);
  }

  if (missingRequiredCheck()) {
    return false;
  }

  const run = {
    ...snapshot,
    paths: {},
    rejected: [...snapshot.rejected],
  };

  return (
    inspectRun(run, policy, {
      implement: used,
    }).validation === null
  );
}

/** One operation per approved implementation attempt, independent of engine replay. */
export function targetFor(run: Run, work: Work) {
  const { projectId, runId, executionId, digest } = run.ticket;

  const suffix = `${work.grant}-${work.attempt}`;

  return S.decodeUnknownEffect(Target)({
    projectId,
    runId,
    executionId,
    stageId: "STAGE-implement",
    attemptId: `ATTEMPT-${suffix}`,
    operationId: `OP-${suffix}`,
    workspace: work.lease.identity,
    snapshot: digest,
  });
}

/** Supply work for opening or locating a runtime session. */
type SessionStart = Extract<
  Work,
  {
    /** Choose session creation or lookup of an existing session. */
    _tag:
      /** Request a new session for the current target. */
      | "open"
      /** Request the existing session without creating another one. */
      | "locate";
  }
>;

/** Save the lookup boundary before creating a runtime session. */
function locating(work: SessionStart): Progress {
  return {
    ...work,
    _tag: "locate",
  };
}

/** Mark the located session as the only target eligible for submission. */
function attached(work: SessionStart, session: string): Progress {
  return {
    ...work,
    _tag: "send",
    session,
  };
}

/** Save a single interrupt intent before the external call. */
function cancelling(work: Pending): Progress {
  return {
    ...work,
    _tag: "cancelling",
  };
}

/** Wait for termination after the runtime acknowledges cancellation. */
function draining(work: Pending): Progress {
  return {
    ...work,
    _tag: "draining",
  };
}

/** Create or locate the session, saving it for dispatch or blocking if unavailable. */
const startSession = Effect.fn(function* (run: Run, work: SessionStart, target: Target) {
  const writer = yield* GuidedWriter;

  const sessions = yield* Sessions;

  // Once creation starts, even a missing handle must go through lookup.
  const pending = work._tag === "open" ? yield* writer.save(run.ticket, locating(work)) : run;

  const session =
    work._tag === "open" ? yield* sessions.create(target) : yield* sessions.locate(target);
  if (!session) {
    return yield* new Blocked({
      reason: "Uncertain",
    });
  }

  return yield* writer.save(pending.ticket, attached(work, session));
});

/** Supply work that tracks session progress or coordinates cancellation. */
type Pending = Extract<
  Work,
  {
    /** Select observation, interruption, cancellation in progress, or waiting for shutdown. */
    _tag:
      /** Observe the session's current state without requesting cancellation. */
      | "observe"
      /** Request cancellation if the session still runs. */
      | "interrupt"
      /** Mark cancellation intent while the request's outcome remains uncertain. */
      | "cancelling"
      /** Wait for the session to stop after requesting cancellation. */
      | "draining";
  }
>;

/** Reconcile session progress, record cancellation before requesting it, and block on uncertainty. */
const settle = Effect.fn(function* (run: Run, work: Pending, target: Target) {
  const writer = yield* GuidedWriter;

  const resolver = yield* Reconciliation;

  const handle = {
    target,
    session: work.session,
  };

  const result = yield* resolver.reconcile(handle);

  const next = observed(work, result);
  if (next) {
    return yield* writer.save(run.ticket, next);
  }

  /** The runtime does not report running, or work remains in the cancelling phase. */
  function isNonrunningOrCancelling() {
    return result.state !== "running" || work._tag === "cancelling";
  }

  if (isNonrunningOrCancelling()) {
    return yield* new Blocked({
      reason: "Uncertain",
    });
  }

  if (work._tag !== "interrupt") {
    return run;
  }

  const pending = yield* writer.save(run.ticket, cancelling(work));

  const cancellation = yield* Cancellation;

  yield* cancellation.cancel(handle);

  return yield* writer.save(pending.ticket, draining(work));
});

/** A failed request never rolls the durable cursor back to a dispatchable phase. */
export const advanceRuntime = Effect.fn(function* (
  run: Run,
  work:
    /** Supply a request to open or locate a runtime session. */
    | SessionStart
    /** Supply work to observe, interrupt, or track cancellation of an existing session. */
    | Pending
    /** Supply work ready to submit a prompt through its assigned session. */
    | Extract<
        Work,
        {
          /** Identify prompt submission as the next runtime action. */
          _tag: "send";
        }
      >,
  capabilities: readonly string[],
) {
  const target = yield* targetFor(run, work);

  const stage = {
    target,
    required: requirements(work),
    optional: [],
    permitted: capabilities,
    hard: {},
  };

  const offer = yield* negotiate(stage, work._tag === "open" ? "entry" : "resume");
  if (!offer.ready) {
    return yield* new Blocked({
      reason: "Denied",
    });
  }

  switch (work._tag) {
    case "open":
    case "locate":
      return yield* startSession(run, work, target);
    case "observe":
    case "interrupt":
    case "cancelling":
    case "draining":
      return yield* settle(run, work, target);
    case "send": {
      const writer = yield* GuidedWriter;

      const dispatch = yield* Dispatch;

      yield* dispatch.submit({
        target,
        session: work.session,
        payload: run.definition.plan,
        hard: offer.hard,
        enabled: offer.enabled,
      });

      // The adapter commits the observe cursor together with its submission fence.
      return yield* writer.read(run.ticket);
    }
  }
});
