import { Data, Schema as S } from "effect";
import { Binding, ContractRef } from "./binding.ts";
import { Command, DomainEvent, OperationId, StageId } from "./vocabulary.ts";

/** Validate Harness execution keys with the same identifiers as start commands. */
const { projectId, runId, executionId } = Command.members[0].fields;

/** Use the journal's approval digest format for Harness tickets. */
const digest = DomainEvent.members[1].fields.inputDigest;

/** Supply a revision of exactly 40 or 64 lowercase hexadecimal digits. */
const revision = S.String.check(S.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u));

/** Supply nonblank text up to 4,096 characters long. */
const text = S.String.check(S.isPattern(/\S/u), S.isMaxLength(4096));

/** Supply the observation text that a completed attempt can store. */
export const ObservationText = text;

/**
 * Build a validator for a bounded count that may be zero.
 * @param max Largest accepted integer.
 * @returns A schema accepting integers from zero through the maximum.
 */
function count(max: number) {
  return S.Int.check(
    S.isBetween({
      minimum: 0,
      maximum: max,
    }),
  );
}

/**
 * Build a validator for a bounded count that must be at least one.
 * @param max Largest accepted integer.
 * @returns A schema accepting integers from one through the maximum.
 */
function positive(max: number) {
  return count(max).check(S.isGreaterThan(0));
}

/** One composable route within a running journal execution. */
export const HarnessKey = S.Struct({
  /** Identify the project containing the journal run. */
  projectId,
  /** Identify the journal run within the project. */
  runId,
  /** Identify the execution within the journal run. */
  executionId,
});

/** Identify a journal route using project, run, and execution IDs. */
export type HarnessKey = typeof HarnessKey.Type;

/** Supply a journal route, input digest, and positive integer cursor. */
export const HarnessTicket = S.Struct({
  /** Identify the ticket's route by project, run, and execution IDs. */
  ...HarnessKey.fields,

  /** Provide the input digest associated with the ticket. */
  digest,

  /** Supply a positive integer for the ticket's cursor. */
  cursor: S.Int.check(S.isGreaterThan(0)),
});

/** A ticket pairs a journal route with a digest and positive cursor. */
export type HarnessTicket = typeof HarnessTicket.Type;

/** Permissions an agent stage may request for its remote session. */
export const agentGrants = [
  /** Open or resume an assigned session. */
  "loadSession",
  /** Submit work to the assigned session. */
  "dispatch",
  /** Inspect the outcome of submitted work. */
  "observe",
  /** Ask the remote agent to stop its current work. */
  "requestCancellation",
] as const;

/** List every permission a plan can grant. The host cannot grant one of these in the plan's place. */
const planGrants = [
  /** Grant permission to perform a rule check. */
  "check",
  /** Authorize session loading, dispatch, observation, or cancellation requests. */
  ...agentGrants,
  /** Allow opening an isolated session to prove what the adapter cannot declare. No stage must hold it. */
  "prepareSession",
] as const;

/** Choose permission to check, run an agent through its lifecycle, or prepare a session. */
const grant = S.Literals(planGrants);

const planGrantNames = new Set<string>(planGrants);

/** Report whether a capability is outside the plan's grants, so only current host policy can grant it. */
export function isNativeName(name: string) {
  return !planGrantNames.has(name);
}

/** Supply what an agent stage needs from its adapter besides the lifecycle grants. */
const AgentNeeds = S.Struct({
  /** List the capabilities the stage cannot run without. */
  required: Binding.fields.required,

  /** List the capabilities the stage uses only when offered and granted. */
  optional: Binding.fields.optional,
});

/** Receive the required and optional capabilities of one agent stage. */
export type AgentNeeds = typeof AgentNeeds.Type;

/** Combine the lifecycle that every agent stage uses with the stage's own needs, without repeats. */
export function agentNeeds({
  needs,
}: {
  /** Supply the stage's own needs, or omit them when the lifecycle is enough. */
  readonly needs?: AgentNeeds;
}): AgentNeeds {
  if (!needs) {
    return {
      required: agentGrants,
      optional: [],
    };
  }

  return {
    required: [...new Set([...agentGrants, ...needs.required])],
    optional: needs.optional,
  };
}

/** Supply stage identity, parent, input, selection policy, failure policy, units, and permissions. */
const node = {
  /** Identify the stage in at most 128 characters: the ID becomes part of an indexed operation key. */
  id: StageId.check(S.isMaxLength(128)),

  /** Supply the parent stage ID or null for no parent. */
  parent: S.NullOr(StageId),

  /** Provide the input stage ID or null to inherit the enclosing binding. */
  input: S.NullOr(StageId),

  /** Specify whether the stage runs regardless of selection or only when selected. */
  when: S.Literals([
    /** Allow the stage to run regardless of objective selection. */
    "always",
    /** Run the stage only when the objective selects it. */
    "selected",
  ]),

  /** Choose whether stage failure blocks further work or allows it to continue. */
  failure: S.Literals([
    /** Block further progress when this stage fails. */
    "block",
    /** Allow further work even if this stage fails. */
    "continue",
  ]),

  /** Assign the stage a whole number of units from 1 through 128. */
  units: positive(128),

  /** List the stage's permissions without repeating any grant. */
  grants: S.Array(grant).check(S.isUnique()),
};

/** A runnable stage adds an attempt budget to the shared plan fields. */
const leaf = {
  /** Apply the enclosing plan's input, selection and failure rules. */
  ...node,
  /** Allow one through nine attempts, including the first execution. */
  maxAttempts: positive(9),
};

/** Supply the one tool call whose output a check stage observes. */
const CheckTool = S.Struct({
  /** Identify the exact contract the check depends on, whichever implementation serves it. */
  contract: ContractRef,

  /** Optionally name the implementation. The host's default applies when this is absent. */
  adapter: S.optionalKey(Binding.fields.adapter),

  /** Supply the call's input as nonblank JSON text of at most 4,096 characters. */
  input: text,
});

/** Receive the tool call of one check stage. */
export type CheckTool = typeof CheckTool.Type;

/** Define a sequence with a result stage, a rule check, or an agent. */
const Stage = S.Union([
  /** Group stages into a sequence and identify its result stage. */
  S.TaggedStruct("sequence", {
    /** Specify the sequence's ID, parent, input, execution policies, units, and permissions. */
    ...node,
    /** Identify the stage whose result the sequence returns. */
    result: StageId,
  }),

  /** Define a check stage with a rule, an attempt limit, and an optional tool call. */
  S.TaggedStruct("check", {
    /** Supply the check's stage settings and an attempt limit from 1 through 9. */
    ...leaf,
    /** Provide a nonblank check rule of at most 4,096 characters. */
    rule: text,
    /** Optionally supply the tool call whose output the check observes. */
    tool: S.optionalKey(CheckTool),
  }),

  /** Define an agent stage with instructions and an attempt limit. */
  S.TaggedStruct("agent", {
    /** Supply the agent's stage settings and an attempt limit from 1 through 9. */
    ...leaf,
    /** Provide nonblank agent instructions of at most 4,096 characters. */
    instructions: text,
    /** Optionally name the agent executor for this stage. */
    adapter: S.optionalKey(Binding.fields.adapter),
    /** Optionally list what the stage needs besides the lifecycle grants. */
    needs: S.optionalKey(AgentNeeds),
  }),
]);

/** A stage groups work, checks a rule, or directs an agent. */
export type Stage = typeof Stage.Type;

/** A leaf represents a check or agent stage, never a sequence. */
export type Leaf = Exclude<
  Stage,
  {
    /** The sequence tag identifies stages that cannot serve as leaves. */
    _tag: "sequence";
  }
>;

/** Stage order is sibling order; a null input inherits the enclosing binding. */
export const HarnessPlan = S.Struct({
  /** Use version 1 for the harness plan format. */
  schemaVersion: S.Literal(1),

  /** Identify the plan's journal route by project, run, and execution IDs. */
  ...HarnessKey.fields,

  /** Specify the objective's revision, brief, and distinct selected stage IDs. */
  objective: S.Struct({
    /** Identify the objective's revision with 40 or 64 lowercase hexadecimal digits. */
    revision,

    /** Supply a nonblank objective brief of at most 4,096 characters. */
    brief: text,

    /** List the selected stage IDs without duplicates. */
    selected: S.Array(StageId).check(S.isUnique()),
  }),

  /** Set limits on stage depth, child count, concurrency, timeout, and retries. */
  bounds: S.Struct({
    /** Set the maximum nesting depth from 0 through 8. */
    depth: count(8),

    /** Set the child stage limit from 0 through 64. */
    children: count(64),

    /** Allow only one stage to run at a time. */
    concurrency: S.Literal(1),

    /** Set the timeout from 1 through 86,400,000 whole milliseconds. */
    timeoutMs: positive(86400000),

    /** Set the retry limit from 0 through 8. */
    retries: count(8),
  }),

  /** Supply 1 to 65 stages in sibling order. */
  stages: S.NonEmptyArray(Stage).check(S.isMaxLength(65)),
});

/** A harness plan ties an objective, execution limits, and ordered stages to a route. */
export type HarnessPlan = typeof HarnessPlan.Type;

/** A trusted decision identifies either an accepted artifact or diagnostic evidence. */
export const Verdict = S.Struct({
  /** Report whether the attempt passed, failed, or needs another try. */
  status: S.Literals([
    /** Mark the attempt as successful and accept its artifact. */
    "passed",
    /** Report that the attempt failed its evaluation. */
    "failed",
    /** Request another attempt rather than accepting the current outcome. */
    "retry",
  ]),

  /** Supply a nonblank artifact or diagnostic reference of at most 4,096 characters. */
  reference: text,
});

/** A trusted verdict pairs an evaluation decision with an artifact or diagnostic reference. */
export type Verdict = typeof Verdict.Type;

/** A checked reference identifies the producing attempt and the input revision. */
export const Output = S.Struct({
  /** Use version 1 for the output format. */
  schemaVersion: S.Literal(1),

  /** Identify the input revision with 40 or 64 lowercase hexadecimal digits. */
  revision,

  /** Identify the stage that produced the output. */
  producer: StageId,

  /** Supply the operation ID of the attempt that produced the output. */
  operationId: OperationId,

  /** Supply a nonblank output reference of at most 4,096 characters. */
  reference: text,
});

/** A checked output links its reference to the producing attempt and input revision. */
export type Output = typeof Output.Type;

/** Supply stage and operation IDs, attempt number, input, and feedback. */
const attempt = {
  /** Identify the stage this attempt belongs to. */
  stageId: StageId,

  /** Identify the operation associated with this attempt. */
  operationId: OperationId,

  /** Number the attempt with an integer from 1 through 9. */
  number: positive(9),

  /** Supply a checked output as input or null for no input. */
  input: S.NullOr(Output),

  /** Supply nonblank feedback up to 4,096 characters long or null for none. */
  feedback: S.NullOr(text),
};

/** An assigned attempt has a remote session that later moves must reuse. */
const assigned = {
  /** Preserve the operation, attempt number, input and feedback. */
  ...attempt,
  /** Identify the session responsible for this attempt. */
  session: text,
};

/** Report a timeout, cancellation, or no stop reason. */
const stopReason = S.NullOr(
  S.Literals([
    /** Indicate that the time limit caused the stop. */
    "timeout",
    /** Indicate that cancellation caused the work to stop. */
    "cancelled",
  ]),
);

/** Record an attempt's current check, agent session, or completion phase. */
const Attempt = S.Union([
  /** Identify an attempt in the rule evaluation phase. */
  S.TaggedStruct("check", attempt),

  /** Mark the attempt for opening an agent session. */
  S.TaggedStruct("open", attempt),

  /** Mark the attempt for locating an agent session. */
  S.TaggedStruct("locate", attempt),

  /** Mark the attempt for dispatch to its assigned session. */
  S.TaggedStruct("send", assigned),

  /** Mark the attempt for observation in its assigned session. */
  S.TaggedStruct("observe", assigned),

  /** Mark the attempt for interruption in its assigned session. */
  S.TaggedStruct("interrupt", assigned),

  /** Track cancellation of the attempt in its assigned session. */
  S.TaggedStruct("cancelling", assigned),

  /** Track the attempt while its assigned session drains. */
  S.TaggedStruct("draining", assigned),

  /** A completed attempt allows null for session, observation, verdict, and stop reason. */
  S.TaggedStruct("done", {
    /** Keep the completed attempt's stage ID, operation ID, number, input, and feedback. */
    ...attempt,

    /** Supply a nonblank session reference of at most 4,096 characters or null. */
    session: S.NullOr(text),

    /** Supply a nonblank runtime or tool observation of at most 4,096 characters or null. */
    observation: S.NullOr(ObservationText),

    /** Provide the trusted verdict or null when no decision exists. */
    verdict: S.NullOr(Verdict),

    /** Record timeout, cancellation, or null for no attempt stop reason. */
    stopped: stopReason,
  }),
]);

/** An attempt tracks a stage operation in a pending or completed state. */
export type Attempt = typeof Attempt.Type;

/** A pending attempt can occupy any phase except completion. */
export type Pending = Exclude<
  Attempt,
  {
    /** The completion tag excludes finished attempts from pending work. */
    _tag: "done";
  }
>;

/** Supply a run stop reason or null and up to 128 attempts. */
export const Progress = S.Struct({
  /** Record timeout, cancellation, or null for no run stop reason. */
  stop: stopReason,

  /** List up to 128 pending or completed attempts. */
  attempts: S.Array(Attempt).check(S.isMaxLength(128)),
});

/** Progress pairs the run's stop status with its attempt records. */
export type Progress = typeof Progress.Type;

/** A harness run combines its ticket, plan, registration, deadline, and progress. */
export type HarnessRun = {
  /** Provide the run's ticket with its route, digest, and cursor. */
  ticket: HarnessTicket;

  /** Supply the plan that defines the run's objective, limits, and stages. */
  plan: HarnessPlan;

  /** Identify the runtime registration frozen with the plan. */
  registration: string;

  /**
   * Receive one choice per agent stage and per check stage with a tool, in plan order.
   * An absent key marks a run recorded before bindings.
   */
  bindings?: readonly Binding[];

  /** Stop the run at this absolute deadline in milliseconds since the Unix epoch. */
  deadline: number;

  /** Track the run's stop status and attempt history. */
  progress: Progress;
};

/** A harness error identifies why execution cannot proceed. */
export class HarnessBlocked extends Data.TaggedError("HarnessBlocked")<{
  /** The read-only reason distinguishes denial, invalidity, staleness, and uncertainty. */
  readonly reason:
    /** Report that the harness denied the requested operation. */
    | "Denied"
    /** Identify invalidity as the reason the harness cannot proceed. */
    | "Invalid"
    /** Report that outdated information prevents the harness from proceeding. */
    | "Stale"
    /** Indicate that uncertainty prevents the harness from proceeding. */
    | "Uncertain";

  /** Name the stage whose executor or tool an admitted launch could not choose. */
  readonly stage?: Stage["id"];
}> {}

/** Evaluate synchronously without effects. A runtime or tool observation is never a verdict. */
export type Evaluation = {
  /** Supply the plan's objective for synchronous evaluation without side effects. */
  objective: HarnessPlan["objective"];

  /** Specify the check or agent stage to evaluate. */
  stage: Leaf;

  /** Provide the pending attempt that the evaluator must assess. */
  attempt: Pending;

  /** Supply a runtime or tool observation or null without treating observations as verdicts. */
  observation:
    /** Provide runtime observation text, which may be empty, or a check tool's output as JSON text. */
    | string
    /** Use null to indicate that neither a runtime nor a tool supplied an observation. */
    | null;
};
