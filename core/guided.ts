import { Data, Schema as S } from "effect";
import { Command, DomainEvent, OperationId } from "./vocabulary.ts";

const Start = Command.members[0];
const { projectId, runId, executionId, actorId } = Start.fields;
const text = S.String.check(S.isPattern(/\S/u));
const count = S.Int.check(S.isGreaterThan(0));
const digest = DomainEvent.members[1].fields.inputDigest;
const names = S.NonEmptyArray(text).check(S.isUnique());

// Reject other routes and unsupported settings rather than silently skipping a stage or limit.
const snapshot = S.Struct({
  name: text,
  selection: text,
  profile: S.Struct({
    orchestrator: S.Struct({
      use: S.Literal("standard:orchestrator/sequential"),
      maxAttempts: count,
    }),
    stages: S.Tuple([
      S.Struct({
        id: S.Literal("plan"),
        harness: S.Literal("planning"),
        produces: S.Literal("plan"),
      }),
      S.Struct({
        id: S.Literal("approve"),
        decision: S.Literal("accept-plan"),
        requires: S.Tuple([S.Literal("plan")]),
      }),
      S.Struct({ id: S.Literal("implement"), harness: S.Literal("development") }),
      S.Struct({ id: S.Literal("test"), harness: S.Literal("testing") }),
      S.Struct({ id: S.Literal("review"), harness: S.Literal("review") }),
    ]),
  }),
  values: S.Struct({
    "evaluation.checks": names,
    "output.responseLength": S.Literals(["short", "standard", "detailed"]),
  }),
  paths: S.Struct({}),
  origins: S.Record(text, S.Array(text)),
  rejected: S.Array(S.Struct({ key: text, source: text, reason: text })),
});

/** The guided v1 planning harness takes a proposed plan, never a live profile pointer. */
const proposal = {
  command: Start,
  base: S.String.check(S.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u)),
  plan: text,
  policy: text,
  approverId: actorId,
  expiresAt: count,
  snapshot,
  inputEvidence: S.optionalKey(digest),
};

export const LaunchInput = S.Struct({ ...proposal, externalPath: S.optionalKey(text) });

/** The host resolves the external path to an identity before hashing the approval target. */
export const Launch = S.Struct({
  ...proposal,
  external: S.optionalKey(S.Struct({ path: text, identity: digest })),
  registration: digest,
});
export type Launch = typeof Launch.Type;

/** A ticket is valid at exactly one committed workflow cursor. */
export const Key = S.Struct({ projectId, runId, executionId });
export type Key = typeof Key.Type;
export const Ticket = S.Struct({ ...Key.fields, digest, cursor: count });
export type Ticket = typeof Ticket.Type;

const grant = { grant: OperationId };
const generation = S.TemplateLiteral([text, "-", text, "-", text, "-", text, "-", text]).check(
  S.isUUID(4),
);
const work = {
  ...grant,
  attempt: count,
  lease: S.Struct({ path: text, generation, identity: digest }),
};
const remote = { ...work, session: text };
const completed = { ...remote, reference: text };
const retirement = { retire: S.optionalKey(work.lease) };

/** Each nonterminal phase names the next permitted effect or reconciliation. */
export const Progress = S.Union([
  S.TaggedStruct("waiting", {}),
  S.TaggedStruct("ready", grant),
  S.TaggedStruct("paused", grant),
  S.TaggedStruct("allocating", grant),
  S.TaggedStruct("open", work),
  S.TaggedStruct("locate", work),
  S.TaggedStruct("send", remote),
  S.TaggedStruct("observe", remote),
  S.TaggedStruct("interrupt", remote),
  S.TaggedStruct("cancelling", remote),
  S.TaggedStruct("draining", remote),
  S.TaggedStruct("capture", completed),
  S.TaggedStruct("verify", { ...completed, revision: digest }),
  S.TaggedStruct("checking", { ...completed, revision: digest }),
  S.TaggedStruct("succeeded", { ...retirement, revision: digest, evidence: digest }),
  S.TaggedStruct("failed", { ...retirement, reason: text }),
  S.TaggedStruct("cancelled", { ...retirement, late: S.NullOr(text) }),
]);
export type Progress = typeof Progress.Type;
export type Work = Extract<Progress, { lease: unknown }>;
export type Remote = Extract<Work, { session: string }>;

/** The start event owns the outer attempt; implementation attempts are nested operations. */
export type Run = {
  ticket: Ticket;
  definition: Launch;
  start: (typeof DomainEvent.members)[0]["Type"];
  progress: Progress;
};

/** Persist the exact external writer to retire only when the terminal step commits. */
export function withRetirement(run: Run, next: Progress): Progress {
  if (!run.definition.external || !("lease" in run.progress)) return next;

  switch (next._tag) {
    case "cancelled":
    case "failed":
    case "succeeded":
      return { ...next, retire: run.progress.lease };
    default:
      return next;
  }
}

export class Blocked extends Data.TaggedError("GuidedBlocked")<{
  readonly reason: "Denied" | "Stale" | "Invalid" | "Drift" | "Uncertain" | "Evidence";
}> {}

/** Pause only at a quiescent boundary. Cancellation must drain any submitted prompt. */
export function control(
  progress: Progress,
  action: "pause" | "resume" | "cancel",
): Progress | undefined {
  if (action === "pause")
    return progress._tag === "ready" ? { ...progress, _tag: "paused" } : undefined;
  if (action === "resume")
    return progress._tag === "paused" ? { ...progress, _tag: "ready" } : undefined;

  switch (progress._tag) {
    case "observe":
    case "cancelling":
      // Only a new operator command may re-arm an interrupt with no acknowledgement.
      return { ...progress, _tag: "interrupt" };
    case "waiting":
    case "ready":
    case "paused":
    case "open":
    case "send":
    case "capture":
    case "verify":
      return { _tag: "cancelled", late: null };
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
    | { state: "running" | "unknown" | "cancelled" | "failed" | "absent" }
    | { state: "completed"; reference: string },
): Progress | undefined {
  if (result.state === "running" || result.state === "unknown" || result.state === "absent")
    return undefined;
  if (stopping(progress) || result.state === "cancelled")
    return { _tag: "cancelled", late: result.state === "completed" ? result.reference : null };

  if (result.state === "completed")
    return { ...progress, _tag: "capture", reference: result.reference };

  return { _tag: "failed", reason: "runtime" };
}

/** A correction is a new bounded operation, never a transport retry. */
export function reviewed(
  progress: Extract<Progress, { _tag: "verify" }>,
  limit: number,
  status: "passed" | "failed" | "inconclusive",
  evidence: string,
): Progress {
  if (status === "passed") return { _tag: "succeeded", revision: progress.revision, evidence };
  if (status === "inconclusive") return { _tag: "failed", reason: "inconclusive" };
  if (progress.attempt >= limit) return { _tag: "failed", reason: "exhausted" };

  return {
    _tag: "open",
    lease: progress.lease,
    grant: progress.grant,
    attempt: progress.attempt + 1,
  };
}
