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
    readonly read: (ticket: Ticket) => Effect.Effect<Run, Blocked>;
    readonly save: (ticket: Ticket, next: Progress) => Effect.Effect<Run, Blocked>;
  }
>()("tessera/GuidedWriter") {}

const required = ["loadSession", "dispatch", "observe", "requestCancellation"];

/** All prompt capabilities must still be allowed at the submission fence. */
export function canSubmit(capabilities: readonly string[]) {
  return required.every((name) => capabilities.includes(name));
}

function requirements(work: Work) {
  if (work._tag === "interrupt") return ["observe", "requestCancellation"];
  if (stopping(work)) return ["observe"];

  return required;
}

/** A later policy can narrow access but cannot silently add checks to the approved plan. */
export function permitted(snapshot: Run["definition"]["snapshot"], policy: Policy, used: number) {
  const checks = snapshot.values["evaluation.checks"];
  if (policy.requiredChecks.some((check) => !checks.includes(check))) return false;

  const run = { ...snapshot, paths: {}, rejected: [...snapshot.rejected] };

  return inspectRun(run, policy, { implement: used }).validation === null;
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

type SessionStart = Extract<Work, { _tag: "open" | "locate" }>;

const startSession = Effect.fn(function* (run: Run, work: SessionStart, target: Target) {
  const writer = yield* GuidedWriter;
  const sessions = yield* Sessions;

  // Once creation starts, even a missing handle must go through lookup.
  const pending =
    work._tag === "open" ? yield* writer.save(run.ticket, { ...work, _tag: "locate" }) : run;
  const session =
    work._tag === "open" ? yield* sessions.create(target) : yield* sessions.locate(target);
  if (!session) return yield* new Blocked({ reason: "Uncertain" });

  return yield* writer.save(pending.ticket, { ...work, _tag: "send", session });
});

type Pending = Extract<Work, { _tag: "observe" | "interrupt" | "cancelling" | "draining" }>;

const settle = Effect.fn(function* (run: Run, work: Pending, target: Target) {
  const writer = yield* GuidedWriter;
  const resolver = yield* Reconciliation;
  const handle = { target, session: work.session };
  const result = yield* resolver.reconcile(handle);
  const next = observed(work, result);
  if (next) return yield* writer.save(run.ticket, next);

  if (result.state !== "running" || work._tag === "cancelling")
    return yield* new Blocked({ reason: "Uncertain" });
  if (work._tag !== "interrupt") return run;

  const pending = yield* writer.save(run.ticket, { ...work, _tag: "cancelling" });
  const cancellation = yield* Cancellation;

  yield* cancellation.cancel(handle);

  return yield* writer.save(pending.ticket, { ...work, _tag: "draining" });
});

/** A failed request never rolls the durable cursor back to a dispatchable phase. */
export const advanceRuntime = Effect.fn(function* (
  run: Run,
  work: SessionStart | Pending | Extract<Work, { _tag: "send" }>,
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
  if (!offer.ready) return yield* new Blocked({ reason: "Denied" });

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
