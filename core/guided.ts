import { Data, Schema as S } from "effect";
import { Bindings } from "./binding.ts";
import { Delivery, Manifest } from "./input.ts";
import { Command, DomainEvent, OperationId } from "./vocabulary.ts";

/** Derive guided launch identities from the start command. */
const Start = Command.members[0];

/** Use the command's exact identifier schemas for the caller and execution. */
const { projectId, runId, executionId, actorId } = Start.fields;

/** Supply text containing at least one character other than whitespace. */
const text = S.String.check(S.isPattern(/\S/u));

/** Supply an integer greater than zero. */
const count = S.Int.check(S.isGreaterThan(0));

/** Match the digest format used by the approval request in the journal. */
const digest = DomainEvent.members[1].fields.inputDigest;

/** Supply at least one nonblank name without duplicates. */
const names = S.NonEmptyArray(text).check(S.isUnique());

// Reject other routes and unsupported settings rather than silently skipping a stage or limit.

/** Supply a named snapshot with selection, sequential profile, settings, paths, origins, and rejections. */
const snapshot = S.Struct({
  /** Give the workflow snapshot a nonblank name. */
  name: text,

  /** Supply nonblank text identifying the workflow selection. */
  selection: text,

  /** Specify sequential execution, an attempt limit, and the five required stages. */
  profile: S.Struct({
    /** Use the standard sequential orchestrator with a positive attempt limit. */
    orchestrator: S.Struct({
      /** Select the standard sequential orchestrator for this workflow. */
      use: S.Literal("standard:orchestrator/sequential"),

      /** Set the maximum number of attempts to a positive integer. */
      maxAttempts: count,
    }),

    /** List planning, approval, implementation, testing, and review in that order. */
    stages: S.Tuple([
      /** Use the planning harness to produce the plan. */
      S.Struct({
        /** Use plan as the first stage's identifier. */
        id: S.Literal("plan"),

        /** Assign the planning harness to the first stage. */
        harness: S.Literal("planning"),

        /** Declare the plan as the planning stage's output. */
        produces: S.Literal("plan"),
      }),

      /** Require a plan acceptance decision in the second stage. */
      S.Struct({
        /** Use approve as the second stage's identifier. */
        id: S.Literal("approve"),

        /** Specify plan acceptance as the required decision. */
        decision: S.Literal("accept-plan"),

        /** List the plan as the only approval prerequisite. */
        requires: S.Tuple([
          /** Identify the plan as the required approval input. */
          S.Literal("plan"),
        ]),
      }),

      /** Pair the implementation stage with the development harness. */
      S.Struct({
        /** Use implement as the third stage's identifier. */
        id: S.Literal("implement"),
        /** Assign the development harness to implementation work. */
        harness: S.Literal("development"),
        /** Optionally name the agent executor for implementation work. */
        adapter: S.optionalKey(text),
      }),

      /** Pair the test stage with the testing harness. */
      S.Struct({
        /** Use test as the fourth stage's identifier. */
        id: S.Literal("test"),
        /** Select the testing harness for the fourth stage. */
        harness: S.Literal("testing"),
        /** Optionally name the adapter for the check operation. */
        adapter: S.optionalKey(text),
      }),

      /** Pair the final review stage with the review harness. */
      S.Struct({
        /** Use review as the final stage's identifier. */
        id: S.Literal("review"),
        /** Select the review harness for the fifth stage. */
        harness: S.Literal("review"),
      }),
    ]),
  }),

  /** Specify evaluation checks, the response length, and any executor selection settings. */
  values: S.Struct({
    /** List at least one evaluation check using distinct, nonblank names. */
    "evaluation.checks": names,

    /** Choose short, standard, or detailed responses. */
    "output.responseLength": S.Literals([
      /** Request a brief response from the workflow. */
      "short",
      /** Request a response of standard length. */
      "standard",
      /** Request a detailed response from the workflow. */
      "detailed",
    ]),

    /** Optionally name the default agent executor for a stage that names none. */
    "runtime.adapter": S.optionalKey(text),

    /** Optionally list capabilities the executor must declare beyond the stage's own needs. */
    "runtime.requiredCapabilities": S.optionalKey(S.Array(text)),

    /** Optionally list capabilities whose absence the binding records as a gap. */
    "runtime.optionalCapabilities": S.optionalKey(S.Array(text)),
  }),

  /** Supply a paths section with no required entries. */
  paths: S.Struct({}),

  /** Map nonblank setting names to lists of nonblank source names. */
  origins: S.Record(text, S.Array(text)),

  /** List rejected settings with each key, source, and rejection reason. */
  rejected: S.Array(
    S.Struct({
      /** Identify the rejected setting with a nonblank key. */
      key: text,
      /** Identify the rejected setting's source using nonblank text. */
      source: text,
      /** Give a nonblank reason for rejecting the setting. */
      reason: text,
    }),
  ),
});

/** The guided v1 planning harness takes a proposed plan, never a live profile pointer. */
const proposal = {
  /** Supply the start command for the proposed run. */
  command: Start,

  /** Identify the base revision with 40 or 64 lowercase hexadecimal digits. */
  base: S.String.check(S.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u)),

  /** Supply nonblank text describing the proposed plan. */
  plan: text,

  /** Supply nonblank policy text for the proposal. */
  policy: text,

  /** Identify the proposed approver by their actor ID. */
  approverId: actorId,

  /** Set the proposal's expiration to a positive Unix timestamp in milliseconds. */
  expiresAt: count,

  /** Include the workflow snapshot rather than a live profile reference. */
  snapshot,

  /** Optionally provide a digest of the input evidence. */
  inputEvidence: S.optionalKey(digest),

  /** Freeze the inputs of the stages in their order. A run that started without any has no such key. */
  inputs: S.optionalKey(Manifest),
};

/** Supply a launch proposal and an optional nonblank external path. */
export const LaunchInput = S.Struct({
  /** Include the start command, base revision, plan, policy, approver, expiration, and snapshot. */
  ...proposal,
  /** Optionally supply a nonblank external path for the host to resolve. */
  externalPath: S.optionalKey(text),
});

/** The host resolves the external path to an identity before hashing the approval target. */
export const Launch = S.Struct({
  /** Carry the proposal and its snapshot into the resolved launch. */
  ...proposal,

  /** Optionally pair the external path with its resolved identity digest. */
  external: S.optionalKey(
    S.Struct({
      /** Provide the nonblank path to the external target. */
      path: text,
      /** Supply the digest identifying the resolved external target. */
      identity: digest,
    }),
  ),

  /** Supply the registration digest for the launch. */
  registration: digest,

  /**
   * Receive the adapter choices fixed at launch. An absent key marks a run recorded before bindings.
   * Keep it last: the digest covers the serialized key order.
   */
  bindings: S.optionalKey(Bindings),
});

/** Receive the proposal and registration digest, optionally with an external target and adapter bindings. */
export type Launch = typeof Launch.Type;

/** A ticket is valid at exactly one committed workflow cursor. */
export const Key = S.Struct({
  /** Identify the project to which the run belongs. */
  projectId,
  /** Identify the run within the project. */
  runId,
  /** Identify the execution within the run. */
  executionId,
});

/** Identify a workflow execution by project, run, and execution IDs. */
export type Key = typeof Key.Type;

/** Supply an execution key, digest, and positive integer cursor for the ticket. */
export const Ticket = S.Struct({
  /** Include the project, run, and execution IDs on the ticket. */
  ...Key.fields,
  /** Supply the digest associated with this workflow ticket. */
  digest,
  /** Specify the ticket's committed workflow cursor as a positive integer. */
  cursor: count,
});

/** Receive a ticket valid at exactly one committed workflow cursor. */
export type Ticket = typeof Ticket.Type;

/** A grant identifies the operation authorized to proceed. */
const grant = {
  /** Carry the granted operation ID into subsequent work. */
  grant: OperationId,
};

/** Use a version 4 UUID to distinguish lease generations. */
const generation = S.TemplateLiteral([text, "-", text, "-", text, "-", text, "-", text]).check(
  S.isUUID(4),
);

/** Supply an operation grant, a positive attempt number, and a lease. */
const work = {
  /** Identify the work grant by its operation ID. */
  ...grant,

  /** Supply the implementation attempt number as a positive integer. */
  attempt: count,

  /** Describe the lease with its path, generation, and identity digest. */
  lease: S.Struct({
    /** Supply a nonblank path for the work lease. */
    path: text,
    /** Identify this lease generation with a version 4 UUID. */
    generation,
    /** Supply the identity digest for the leased target. */
    identity: digest,
  }),
};

/** Keep the selection of the inputs that belongs to the submission of one attempt. */
const selection = {
  /** List what the prompt carries. An absent key means that nothing was selected or needed. */
  delivery: S.optionalKey(Delivery),
};

/** Pin a remote session to the authorized work and its lease. */
const remote = {
  /** Keep the original grant, attempt and workspace identity. */
  ...work,
  /** Identify the session to query rather than opening another one. */
  session: text,
  /** Keep the selected inputs from the submission until the review of its result. */
  ...selection,
};

/** Record the output returned by the assigned session. */
const completed = {
  /** Retain the producing session and its exact work lease. */
  ...remote,
  /** Identify the completed output awaiting verification. */
  reference: text,
};

/** Optionally specify which lease to retire when the final step commits. */
const retirement = {
  /** Optionally include the external writer's exact lease for retirement. */
  retire: S.optionalKey(work.lease),
};

/** Each nonterminal phase names the next permitted effect or reconciliation. */
export const Progress = S.Union([
  /** The run waits without an operation grant or work lease. */
  S.TaggedStruct("waiting", {}),

  /** The run holds an operation grant and can begin work. */
  S.TaggedStruct("ready", grant),

  /** The paused run retains its operation grant. */
  S.TaggedStruct("paused", grant),

  /** The run carries its operation grant during lease allocation. */
  S.TaggedStruct("allocating", grant),

  /** Open a session for the granted attempt using its lease. */
  S.TaggedStruct("open", work),

  /** Locate the session for the granted attempt using its lease. */
  S.TaggedStruct("locate", work),

  /** Send the implementation prompt to the identified remote session. */
  S.TaggedStruct("send", remote),

  /** Observe the remote session for the submitted prompt's outcome. */
  S.TaggedStruct("observe", remote),

  /** Request an interrupt to stop the submitted prompt. */
  S.TaggedStruct("interrupt", remote),

  /** Track the remote session while cancellation remains unconfirmed. */
  S.TaggedStruct("cancelling", remote),

  /** Wait for the submitted prompt to settle before finalizing cancellation. */
  S.TaggedStruct("draining", remote),

  /** Use the completion reference to capture the remote attempt's revision. */
  S.TaggedStruct("capture", completed),

  /** Prepare to verify the captured revision of the completed work. */
  S.TaggedStruct("verify", {
    /** Provide the grant, attempt, lease, session, and completion reference for verification. */
    ...completed,
    /** Identify the revision awaiting verification by its digest. */
    revision: digest,
  }),

  /** Track ongoing verification of the completed attempt's revision. */
  S.TaggedStruct("checking", {
    /** Retain the grant, attempt, lease, session, and completion reference during checks. */
    ...completed,
    /** Supply the digest of the revision undergoing verification. */
    revision: digest,
  }),

  /** Success records revision and evidence digests and an optional lease for retirement. */
  S.TaggedStruct("succeeded", {
    /** Optionally include the lease to retire when success commits. */
    ...retirement,
    /** Supply the digest of the successful revision. */
    revision: digest,
    /** Supply the digest of the evidence supporting success. */
    evidence: digest,
    /** Keep the inputs that the successful attempt was sent with. */
    ...selection,
  }),

  /** Failure records a nonblank reason and an optional lease to retire. */
  S.TaggedStruct("failed", {
    /** Optionally include the lease to retire when failure commits. */
    ...retirement,
    /** Explain the failure with a nonblank reason. */
    reason: text,
  }),

  /** Cancellation records any late completion reference and an optional lease to retire. */
  S.TaggedStruct("cancelled", {
    /** Optionally include the lease to retire when cancellation commits. */
    ...retirement,
    /** Provide the nonblank late completion reference, or null if none exists. */
    late: S.NullOr(text),
  }),
]);

/** Receive the current workflow phase and its associated data. */
export type Progress = typeof Progress.Type;

/** Receive a workflow phase that carries a work lease. */
export type Work = Extract<
  Progress,
  {
    /** Require the work phase to include a lease. */
    lease: unknown;
  }
>;

/** Receive a leased work phase that identifies a remote session. */
export type Remote = Extract<
  Work,
  {
    /** Supply a nonblank session identifier for remote work. */
    session: string;
  }
>;

/** The start event owns the outer attempt; implementation attempts are nested operations. */
export type Run = {
  /** Supply the run's ticket for its current committed cursor. */
  ticket: Ticket;

  /** Include the resolved launch definition for this run. */
  definition: Launch;

  /** Provide the start event that owns the run's outer attempt. */
  start: (typeof DomainEvent.members)[0]["Type"];

  /** Record the run's current phase and its associated details. */
  progress: Progress;
};

/** Persist the exact external writer to retire only when the terminal step commits. */
export function withRetirement(run: Run, next: Progress): Progress {
  const progress = run.progress;

  if (!run.definition.external) {
    return next;
  }

  if (!("lease" in progress)) {
    return next;
  }

  switch (next._tag) {
    case "cancelled":
    case "failed":
    case "succeeded":
      return {
        ...next,
        retire: progress.lease,
      };
    default:
      return next;
  }
}

/** Receive a guided workflow error identifying why the operation cannot proceed. */
export class Blocked extends Data.TaggedError("GuidedBlocked")<{
  /** Distinguish denial, outdated information, invalidity, drift, uncertainty, and evidence problems. */
  readonly reason:
    /** Report that the workflow denies the requested operation. */
    | "Denied"
    /** Report that the operation relies on outdated information. */
    | "Stale"
    /** Report that the request fails validation. */
    | "Invalid"
    /** Report a departure from the expected state. */
    | "Drift"
    /** Report uncertainty that prevents the operation from proceeding. */
    | "Uncertain"
    /** Report an evidence problem that blocks the operation. */
    | "Evidence";
}> {}

/** Retain the grant while the operator suspends an idle execution. */
function paused(
  progress: Extract<
    Progress,
    {
      /** Only an idle execution may pause. */
      _tag: "ready";
    }
  >,
): Progress {
  return {
    ...progress,
    _tag: "paused",
  };
}

/** A resumed execution uses its original grant. */
function resumed(
  progress: Extract<
    Progress,
    {
      /** The pause must still own the cursor. */
      _tag: "paused";
    }
  >,
): Progress {
  return {
    ...progress,
    _tag: "ready",
  };
}

/** Keep the session identity so cancellation reaches the submitted operation. */
function interrupt(progress: Remote): Progress {
  return {
    ...progress,
    _tag: "interrupt",
  };
}

/** Record a late reply without treating it as successful work. */
function cancelled(
  late: Extract<
    Progress,
    {
      /** Cancellation is terminal. */
      _tag: "cancelled";
    }
  >["late"],
): Progress {
  return {
    _tag: "cancelled",
    late,
  };
}

/** Carry the observed reference to the next workspace capture. */
function capture(progress: Remote, reference: string): Progress {
  return {
    ...progress,
    _tag: "capture",
    reference,
  };
}

/** A terminal failure retains the reason, never an unverified revision. */
export function failedProgress(reason: string): Progress {
  return {
    _tag: "failed",
    reason,
  };
}

/** Copy the saved selection of an attempt, without a key when the attempt had none. */
function keptSelection({ delivery }: Pick<Remote, "delivery">): Pick<Remote, "delivery"> {
  if (!delivery) {
    return {};
  }

  return {
    delivery,
  };
}

/** Bind the passing evidence to the exact revision under review and to the inputs of its attempt. */
function succeeded(
  progress: Extract<
    Progress,
    {
      /** Only a verified revision can succeed. */
      _tag: "verify";
    }
  >,
  evidence: string,
): Progress {
  return {
    _tag: "succeeded",
    revision: progress.revision,
    evidence,
    ...keptSelection(progress),
  };
}

/** Preserve the approved lease and advance the bounded attempt counter. */
function correction(lease: Work["lease"], grant: Work["grant"], attempt: number): Progress {
  return {
    _tag: "open",
    lease,
    grant,
    attempt: attempt + 1,
  };
}

/** Pause only at a quiescent boundary. Cancellation must drain any submitted prompt. */
export function control(
  progress: Progress,
  action:
    /** Pause only a ready run, retaining its operation grant. */
    | "pause"
    /** Resume only a paused run, restoring readiness with the same grant. */
    | "resume"
    /** Request interruption while observing or cancelling; otherwise cancel only eligible phases directly. */
    | "cancel",
):
  /** Receive the next workflow phase when the requested action applies. */
  | Progress
  /** Receive no transition when the current phase disallows the requested action. */
  | undefined {
  if (action === "pause") {
    return progress._tag === "ready" ? paused(progress) : undefined;
  }

  if (action === "resume") {
    return progress._tag === "paused" ? resumed(progress) : undefined;
  }

  switch (progress._tag) {
    case "observe":
    case "cancelling":
      // Only a new operator command may re-arm an interrupt with no acknowledgement.
      return interrupt(progress);
    case "waiting":
    case "ready":
    case "paused":
    case "open":
    case "send":
    case "capture":
    case "verify":
      return cancelled(null);
    default:
      return undefined;
  }
}

/** Only stop and observation capabilities apply after cancellation has won the cursor. */
export function stopping(progress: Progress) {
  return (
    progress._tag === "interrupt" || progress._tag === "cancelling" || progress._tag === "draining"
  );
}

/** A terminal notification can settle cancellation, but cannot reverse it. */
export function observed(
  progress: Remote,
  result:
    /** Report running, unknown, cancelled, failed, or absent work without a completion reference. */
    | {
        /** Running, unknown, and absent states yield no transition; cancellation and failure end work. */
        state:
          /** The caller reports that the remote operation is still running. */
          | "running"
          /** The caller reports that the remote operation's status is unknown. */
          | "unknown"
          /** The caller reports remote cancellation, which settles progress as cancelled. */
          | "cancelled"
          /** The caller reports remote failure, which cannot override cancellation. */
          | "failed"
          /** The caller reports that the remote operation is absent. */
          | "absent";
      }
    /** The caller reports remote completion and supplies its reference. */
    | {
        /** The caller identifies the remote operation as complete. */
        state: "completed";
        /** The caller supplies a reference for capture or recording late completion. */
        reference: string;
      },
):
  /** The caller receives progress indicating capture, cancellation, or runtime failure. */
  | Progress
  /** The caller receives no update for running, unknown, or absent operations. */
  | undefined {
  /** The remote operation is running, has unknown status, or is absent. */
  function isRunningUnknownOrAbsent() {
    return result.state === "running" || result.state === "unknown" || result.state === "absent";
  }

  if (isRunningUnknownOrAbsent()) {
    return undefined;
  }

  /** Cancellation is underway locally or the remote operation reports cancellation. */
  function isStoppingOrReportsCancellation() {
    return stopping(progress) || result.state === "cancelled";
  }

  if (isStoppingOrReportsCancellation()) {
    return cancelled(result.state === "completed" ? result.reference : null);
  }

  if (result.state === "completed") {
    return capture(progress, result.reference);
  }

  return failedProgress("runtime");
}

/** A correction is a new bounded operation, never a transport retry. */
export function reviewed(
  progress: Extract<
    Progress,
    {
      /** The caller supplies progress at the verification stage. */
      _tag: "verify";
    }
  >,
  limit: number,
  status:
    /** A passing review confirms success with the revision and supplied evidence. */
    | "passed"
    /** A failed review opens another attempt or reports exhaustion at the limit. */
    | "failed"
    /** An inconclusive review ends the operation in failure without another attempt. */
    | "inconclusive",
  evidence: string,
): Progress {
  if (status === "passed") {
    return succeeded(progress, evidence);
  }

  if (status === "inconclusive") {
    return failedProgress("inconclusive");
  }

  if (progress.attempt >= limit) {
    return failedProgress("exhausted");
  }

  return correction(progress.lease, progress.grant, progress.attempt);
}
