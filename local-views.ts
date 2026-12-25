import type { Plan, Status } from "./api/operations.ts";
import type { Binding } from "./core/binding.ts";
import type { Run } from "./core/guided.ts";
import { type IssueBrief, issueTarget, type SavedIssue } from "./memory/repository-issue.ts";
import { managedSlot } from "./workspace/allocation.ts";

/** Project only the settings safe to expose during preview and plan review. */
export function publicSettings(snapshot: Run["definition"]["snapshot"]) {
  return {
    profile: snapshot.name,
    orchestrator: snapshot.profile.orchestrator,
    checks: snapshot.values["evaluation.checks"],
    responseLength: snapshot.values["output.responseLength"],
  };
}

/** An evidence digest has meaning only within its owner's namespace. */
function evidence(ownerId: Run["definition"]["command"]["actorId"], digest: string) {
  return {
    ownerId,
    digest,
  };
}

/** The part of a status that reports the selected inputs. */
type SelectionField = Pick<
  typeof Status.Type,
  /** A run without a saved selection has no such field. */
  "inputs"
>;

/** Repeat the saved selection, or leave the field out in a phase that has none. */
function selectionField(progress: Run["progress"]): SelectionField {
  if (!("delivery" in progress)) {
    return {};
  }

  if (!progress.delivery) {
    return {};
  }

  return {
    inputs: progress.delivery,
  };
}

/** Never expose intermediate evidence, runtime handles or workspace paths. */
export function status({ ticket, progress, definition }: Run) {
  const published =
    progress._tag === "succeeded" ? evidence(definition.command.actorId, progress.evidence) : null;

  return {
    ticket,
    phase: progress._tag,
    evidence: published,
    ...selectionField(progress),
  };
}

/** Use the identity registered by the owner, never the external checkout's path. */
function externalWorkspace(identity: string) {
  return {
    ownership: "external",
    id: identity,
  } as const;
}

/** Derive the same public slot that the allocator will use for this execution. */
function managedWorkspace(executionId: string) {
  return {
    ownership: "managed",
    id: managedSlot(executionId),
  } as const;
}

/** Select the workspace using only the committed launch definition. */
function workspace({ external, command }: Run["definition"]) {
  if (external) {
    return externalWorkspace(external.identity);
  }

  return managedWorkspace(command.executionId);
}

/** The part of a plan that names its issue. */
type IssueField = Pick<
  typeof Plan.Type,
  /** A run that started without an issue has no such field. */
  "issue"
>;

/** What a plan shows about its issue: the issue itself, or that it is withheld. */
export type ShownIssue = NonNullable<IssueField["issue"]>;

/**
 * Name the captured issue and its version, but never quote it.
 * @param source Stored issue of the run.
 * @param brief Analysis of that issue, or nothing if no review applies to it.
 */
export function planIssue(
  { binding, issue, contentVersion }: SavedIssue,
  brief?: IssueBrief,
): ShownIssue {
  return {
    ...issueTarget(binding, issue.number),
    version: contentVersion,
    // Without a brief no trusted review settles the statements.
    ready: brief?.ready ?? false,
  };
}

/** Leave the field out for a run without an issue. */
function issueField(issue?: ShownIssue): IssueField {
  if (!issue) {
    return {};
  }

  return {
    issue,
  };
}

/** The part of a plan that lists its frozen inputs. */
type InputsField = Pick<
  typeof Plan.Type,
  /** A run that started without inputs has no such field. */
  "inputs"
>;

/** One entry of the frozen manifest. */
type FrozenInput = NonNullable<Run["definition"]["inputs"]>[number];

/** Show what the approver judges. The owner and the size of an input stay in the definition. */
function planInput({ digest, type, required }: FrozenInput) {
  return {
    digest,
    type,
    required,
  };
}

/** List the inputs in the order of their delivery, or leave the field out for a run without any. */
function inputsField({ inputs }: Run["definition"]): InputsField {
  if (!inputs) {
    return {};
  }

  return {
    inputs: inputs.map(planInput),
  };
}

/** The part of a plan that lists the adapter of each stage. */
type BindingsField = Pick<
  typeof Plan.Type,
  /** A run from before the bindings has no such field. */
  "bindings"
>;

/** Show who does the work and why. The fingerprint and the optional wishes stay private. */
function planBinding({ stage, contract, adapter, origin, required, gaps }: Binding) {
  return {
    stage,
    contract,
    adapter,
    origin,
    required,
    gaps,
  };
}

/** List the choices in their saved order, or leave the field out for a run that saved none. */
function bindingsField({ bindings }: Run["definition"]): BindingsField {
  // An empty list was saved as well, so only a missing one leaves the field out.
  if (!bindings) {
    return {};
  }

  return {
    bindings: bindings.map(planBinding),
  };
}

/**
 * Reattachment must show the exact settings and input the approver was asked to accept.
 * @param run Committed run whose definition is shown.
 * @param issue Issue of the run as the reader may see it, or nothing if its start named none.
 */
export function plan({ ticket, definition, progress }: Run, issue?: ShownIssue): typeof Plan.Type {
  const { snapshot, command, plan, base, approverId, expiresAt, inputEvidence } = definition;

  return {
    ticket,
    taskId: command.taskId,
    plan,
    base,
    approverId,
    expiresAt,
    ...publicSettings(snapshot),
    contextVersion: ticket.digest,
    workspace: workspace(definition),
    inputEvidence: inputEvidence ? evidence(command.actorId, inputEvidence) : null,
    pendingDecision: progress._tag === "waiting" ? "accept-plan" : null,
    ...inputsField(definition),
    ...bindingsField(definition),
    ...issueField(issue),
  };
}
