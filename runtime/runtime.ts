import { Context, Data, Effect, Schema as S, type Scope } from "effect";
import type { InputType, Part } from "../core/input.ts";
import {
  AttemptId,
  Command,
  ExecutionId,
  OperationId,
  RunId,
  StageId,
} from "../core/vocabulary.ts";
import { ControlEvidence, Restriction, type Decision } from "./restrictions.ts";

/** Supply a name containing at least one non-whitespace character. */
const name = S.String.check(S.isPattern(/\S/u));

/** Stable operation and assigned workspace, independent of the connected ADE client. */
export const Target = S.Struct({
  /** Supply a project identifier that meets the command's requirements. */
  projectId: Command.members[0].fields.projectId,

  /** Identify the run that contains the target operation. */
  runId: RunId,

  /** Identify the execution associated with the target operation. */
  executionId: ExecutionId,

  /** Identify the stage containing the target operation. */
  stageId: StageId,

  /** Identify the stage attempt for this operation. */
  attemptId: AttemptId,

  /** Supply the operation's stable identifier across client connections. */
  operationId: OperationId,

  /** Supply the nonblank name of the operation's assigned workspace. */
  workspace: name,

  /** Supply a nonblank snapshot name for the target. */
  snapshot: name,
});

/** Identify the operation, workspace, and snapshot independently of the connected client. */
export type Target = typeof Target.Type;

/** Supply a finite cost of zero or more. */
const cost = S.Finite.check(S.isGreaterThanOrEqualTo(0));

/** Supply a positive integer for an enforceable resource limit. */
const positive = S.Int.check(S.isGreaterThan(0));

/** Supply a nonnegative integer for an estimated resource quantity. */
const count = S.Int.check(S.isGreaterThanOrEqualTo(0));

/** Build optional resource limits using finite nonnegative costs and the supplied integer constraint. */
function limits(value: typeof positive) {
  return S.Struct({
    /** Optionally specify a finite, nonnegative cost ceiling or estimate. */
    cost: S.optionalKey(cost),

    /** Optionally supply a positive token limit or a nonnegative token estimate. */
    tokens: S.optionalKey(value),

    /** Optionally supply a positive call limit or a nonnegative call estimate. */
    calls: S.optionalKey(value),

    /** Specify whole provider time units: a positive limit or a nonnegative estimate. */
    duration: S.optionalKey(value),

    /** Optionally supply a positive concurrency limit or a nonnegative concurrency estimate. */
    concurrency: S.optionalKey(value),
  });
}

/** Only include limits the adapter can enforce at or below the requested value. */
export const Hard = limits(positive);

/** Supply a list of nonblank capability names. */
export const Names = S.Array(name);

/** Specify whether the probe concerns starting or resuming work. */
export const Phase = S.Literals([
  /** Select initial entry when probing support for starting work. */
  "entry",
  /** Select resumption when probing support for continuing existing work. */
  "resume",
]);

/** A fresh, normalized probe result for one target. Estimates are advisory. */
export const Offer = S.Struct({
  /** Receive the operation, workspace, and snapshot the offer covers. */
  target: Target,

  /** Receive the phase the runtime evaluated for this target. */
  phase: Phase,

  /** Receive the names of capabilities the runtime currently offers. */
  capabilities: Names,

  /**
   * Receive the capabilities that only a live session can prove.
   * An absent key means that the probe left none open. A listed name is not an offer.
   */
  unverified: S.optionalKey(Names),

  /**
   * Receive what the probe observed about the controls of a restricted stage.
   * An absent key counts as no evidence. A stage without a restriction ignores it.
   */
  observations: S.optionalKey(S.Array(ControlEvidence)),

  /**
   * Receive the restriction that the adapter was built for.
   * An absent key means that it enforces none. A stage without a restriction ignores it.
   */
  restriction: S.optionalKey(Restriction),

  /** Receive only limits the adapter can enforce at or below requested values. */
  hard: Hard,

  /** Receive optional advisory resource estimates that may include zero. */
  estimates: limits(count),
});

/** Receive current capabilities, enforceable limits, and advisory estimates for one target and phase. */
export type Offer = typeof Offer.Type;

/** Stable failure codes. Unknown submission outcomes require reconciliation. */
export class RuntimeFailure extends Data.TaggedError("RuntimeFailure")<{
  /** Receive a stable failure reason: unavailability, denial, uncertain submission, invalid report, or invalid stage. */
  readonly reason:
    /** The runtime cannot provide the requested service. */
    | "Unavailable"
    /** The runtime denies permission for the requested operation. */
    | "Denied"
    /** The submission outcome remains unknown and requires reconciliation. */
    | "UnknownOutcome"
    /** The runtime flags the operation report as invalid. */
    | "InvalidReport"
    /** The runtime flags the requested stage as invalid. */
    | "InvalidStage";

  /**
   * List what a gate of a restricted stage refuses, without any path, text or digest.
   * An absent key means that no gate caused the failure.
   */
  readonly blockers?: Extract<
    Decision,
    {
      /** Only a refusal has blockers. */
      readonly admitted: false;
    }
  >["blockers"];
}> {}

/** Guard resources remain live through the commit of a claim or its denial audit. */
export type SubmissionGuard = Effect.Effect<boolean, RuntimeFailure, Scope.Scope>;

/** A runtime call yields a value or signals a runtime failure. */
type Call<A> = Effect.Effect<A, RuntimeFailure>;

/** One image or document with its content, ready to be sent. */
export type InputPart = {
  /** Identify the bytes by their lowercase SHA-256 digest. The adapter refuses other bytes. */
  readonly digest: string;

  /** Name the media type of the bytes. */
  readonly type: InputType;

  /** Supply the content exactly as the model has to receive it. */
  readonly bytes: Uint8Array;
};

/** What the selected route declares about its model. */
export type Media = {
  /** List the media types that the model takes. The list is empty for a model of text alone. */
  readonly types: readonly string[];

  /** Supply the context window in tokens. */
  readonly context: number;

  /** Supply the most tokens that one answer can have. */
  readonly output: number;
};

/**
 * Judge whether a route takes every input of a submission.
 * @param media Declaration of the route. A route without one takes no inputs.
 * @param inputs Inputs of the submission in any order.
 * @returns True if the route lists the type of each input, and always without inputs.
 */
export function takesInputs(media: Media | undefined, inputs: readonly Pick<Part, "type">[]) {
  /** The route lists the type of this input. */
  function isTaken({ type }: Pick<Part, "type">) {
    return media?.types.includes(type) ?? false;
  }

  return inputs.every(isTaken);
}

/** Supply a target and its external session identifier. */
type SessionWork = {
  /** Supply the target identifying the operation, workspace, and snapshot. */
  readonly target: Target;
  /** Supply the opaque session identifier from the external service. */
  readonly session: string;
};

/** Supply submitted work, with the inputs that its prompt had. */
type Work = SessionWork & {
  /**
   * List the inputs that the prompt was sent with, in their order. A completed attempt whose
   * session kept other ones is reported as failed. Without the key, or with an empty list, the
   * adapter does not judge inputs.
   */
  readonly inputs?: readonly Part[];
};

/** Supply a target, session, payload, inputs, actual ceilings, and enabled capabilities. */
type Submission = SessionWork & {
  /** Supply the text payload for the authorized operation. */
  readonly payload: string;

  /**
   * Supply the inputs in the order of delivery. Only an adapter that reports media takes them. An
   * absent key and an empty list both mean that the prompt is text alone.
   */
  readonly inputs?: readonly InputPart[];

  /** Specify the actual resource ceilings the adapter must enforce. */
  readonly hard: typeof Hard.Type;

  /** List the capabilities to enable for this submission. */
  readonly enabled: readonly string[];
};

/** Receive an operation state, with a reference only for completed work. */
export type ObservationResult =
  /** Receive no completion reference for unknown, running, cancelled, or failed work. */
  | {
      /** The status distinguishes unknown, running, cancelled, and failed operations. */
      state:
        /** The observer cannot determine the operation's current state. */
        | "unknown"
        /** The operation continues to run in its session. */
        | "running"
        /** The observer reports cancellation, not merely a request to cancel. */
        | "cancelled"
        /** The observer reports that the operation failed. */
        | "failed";
    }
  /** Receive a completion reference alongside the successful operation state. */
  | {
      /** The runtime reports that the operation finished successfully. */
      state: "completed";
      /** Receive a text reference for the completed operation. */
      reference: string;
    };

/** Probe current support without creating a session or submitting work. */
export class AgentRuntime extends Context.Service<
  AgentRuntime,
  {
    /** Probe current support for a target and phase without creating sessions or submitting work. */
    readonly probe: (target: Target, phase: typeof Phase.Type) => Call<Offer>;
  }
>()("tessera/AgentRuntime") {}

/** Opaque external handles. A failed lookup is not proof of operation absence. */
export class Sessions extends Context.Service<
  Sessions,
  {
    /**
     * Create a session for the target and receive its opaque identifier.
     * A denial can follow a saved session, so locate it before assuming that none exists.
     */
    readonly create: (target: Target) => Call<string>;

    /** Look up the target's session without inferring operation absence from lookup failure. */
    readonly locate: (target: Target) => Call<
      /** Receive the opaque identifier of the target's existing session. */
      | string
      /** A missing session identifier does not establish that the operation is absent. */
      | undefined
    >;
  }
>()("tessera/Sessions") {}

/** Submit an authorized intent with its actual ceilings. Acceptance is not completion. */
export class Dispatch extends Context.Service<
  Dispatch,
  {
    /** Submit authorized work with enforceable ceilings; acceptance does not establish completion. */
    readonly submit: (request: Submission) => Call<void>;

    /**
     * Report what the selected model takes, without creating a session or submitting work.
     * An adapter without this method takes no inputs.
     */
    readonly media?: (target: Target) => Call<
      /** Receive the declared input types and limits of the model. */
      | Media
      /** The service does not list the model, so nothing proves that it takes any input. */
      | undefined
    >;
  }
>()("tessera/Dispatch") {}

/** Observe without taking ownership or advancing the harness. */
export class Observation extends Context.Service<
  Observation,
  {
    /** Read work status without taking ownership or advancing the harness. */
    readonly observe: (work: Work) => Call<ObservationResult>;
  }
>()("tessera/Observation") {}

/** Requesting cancellation does not prove termination. */
export class Cancellation extends Context.Service<
  Cancellation,
  {
    /** Request cancellation and distinguish a request acknowledgement from confirmed cancellation. */
    readonly cancel: (work: Work) => Call<
      /** The runtime acknowledges the cancellation request without confirming termination. */
      | "requested"
      /** The runtime confirms cancellation of the specified work. */
      | "confirmed"
    >;
  }
>()("tessera/Cancellation") {}

/** Only an authoritative operation lookup may report absence. */
export class Reconciliation extends Context.Service<
  Reconciliation,
  {
    /** Receive an observation or authoritative confirmation that the operation is absent. */
    readonly reconcile: (work: Work) => Call<
      /** Receive the observed operation state, including a reference upon completion. */
      | ObservationResult
      /** An authoritative lookup establishes that the operation does not exist. */
      | {
          /** Only an authoritative operation lookup can report absence. */
          state: "absent";
        }
    >;
  }
>()("tessera/Reconciliation") {}
