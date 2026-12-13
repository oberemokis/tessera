import { Context, Data, Effect, Schema as S } from "effect";
import {
  AttemptId,
  Command,
  ExecutionId,
  OperationId,
  RunId,
  StageId,
} from "../core/vocabulary.ts";

const name = S.String.check(S.isPattern(/\S/u));

/** Stable operation and assigned workspace, independent of the connected ADE client. */
export const Target = S.Struct({
  projectId: Command.members[0].fields.projectId,
  runId: RunId,
  executionId: ExecutionId,
  stageId: StageId,
  attemptId: AttemptId,
  operationId: OperationId,
  workspace: name,
  snapshot: name,
});
export type Target = typeof Target.Type;

const cost = S.Finite.check(S.isGreaterThanOrEqualTo(0));
const positive = S.Int.check(S.isGreaterThan(0));
const count = S.Int.check(S.isGreaterThanOrEqualTo(0));

function limits(value: typeof positive) {
  return S.Struct({
    cost: S.optionalKey(cost),
    tokens: S.optionalKey(value),
    calls: S.optionalKey(value),
    duration: S.optionalKey(value),
    concurrency: S.optionalKey(value),
  });
}

/** Only include limits the adapter can enforce at or below the requested value. */
export const Hard = limits(positive);
export const Names = S.Array(name);
export const Phase = S.Literals(["entry", "resume"]);

/** A fresh, normalized probe result for one target. Estimates are advisory. */
export const Offer = S.Struct({
  target: Target,
  phase: Phase,
  capabilities: Names,
  hard: Hard,
  estimates: limits(count),
});
export type Offer = typeof Offer.Type;

/** Stable failure codes. Unknown submission outcomes require reconciliation. */
export class RuntimeFailure extends Data.TaggedError("RuntimeFailure")<{
  readonly reason: "Unavailable" | "Denied" | "UnknownOutcome" | "InvalidReport" | "InvalidStage";
}> {}

type Call<A> = Effect.Effect<A, RuntimeFailure>;
type Work = { readonly target: Target; readonly session: string };
type Submission = Work & {
  readonly payload: string;
  readonly hard: typeof Hard.Type;
  readonly enabled: readonly string[];
};
type ObservationResult =
  | { state: "unknown" | "running" | "cancelled" | "failed" }
  | { state: "completed"; reference: string };

/** Probe current support without creating a session or submitting work. */
export class AgentRuntime extends Context.Service<
  AgentRuntime,
  {
    readonly probe: (target: Target, phase: typeof Phase.Type) => Call<Offer>;
  }
>()("tessera/AgentRuntime") {}

/** Opaque external handles. A failed lookup is not proof of operation absence. */
export class Sessions extends Context.Service<
  Sessions,
  {
    readonly create: (target: Target) => Call<string>;
    readonly locate: (target: Target) => Call<string | undefined>;
  }
>()("tessera/Sessions") {}

/** Submit an authorized intent with its actual ceilings. Acceptance is not completion. */
export class Dispatch extends Context.Service<
  Dispatch,
  {
    readonly submit: (request: Submission) => Call<void>;
  }
>()("tessera/Dispatch") {}

/** Observe without taking ownership or advancing the harness. */
export class Observation extends Context.Service<
  Observation,
  {
    readonly observe: (work: Work) => Call<ObservationResult>;
  }
>()("tessera/Observation") {}

/** Requesting cancellation does not prove termination. */
export class Cancellation extends Context.Service<
  Cancellation,
  {
    readonly cancel: (work: Work) => Call<"requested" | "confirmed">;
  }
>()("tessera/Cancellation") {}

/** Only an authoritative operation lookup may report absence. */
export class Reconciliation extends Context.Service<
  Reconciliation,
  {
    readonly reconcile: (work: Work) => Call<ObservationResult | { state: "absent" }>;
  }
>()("tessera/Reconciliation") {}
