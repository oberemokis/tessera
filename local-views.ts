import type { Plan } from "./api/operations.ts";
import type { Run } from "./core/guided.ts";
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

/** Never expose intermediate evidence, runtime handles or workspace paths. */
export function status({ ticket, progress, definition }: Run) {
  const published =
    progress._tag === "succeeded" ? evidence(definition.command.actorId, progress.evidence) : null;

  return {
    ticket,
    phase: progress._tag,
    evidence: published,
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

/** Reattachment must show the exact settings and input the approver was asked to accept. */
export function plan({ ticket, definition, progress }: Run): typeof Plan.Type {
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
  };
}
