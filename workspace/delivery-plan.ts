import { Schema as S } from "effect";
import { DomainEvent, OperationId } from "../core/vocabulary.ts";
import { EngineeringSnapshot, fingerprint } from "../workflows/artifacts.ts";
import { engineeringRoute } from "../workflows/engineering.ts";
import type { Project } from "./allocation.ts";

const { approvalId, inputDigest } = DomainEvent.members[1].fields;
const { projectId, base: revision } = EngineeringSnapshot.fields.plan.fields;
const branch = S.String.check(S.isPattern(/^[a-z0-9][a-z0-9_-]{0,127}$/u));
const specification = S.Struct({
  path: S.String.check(S.isPattern(/^[\w-]+(?:\/[\w-]+)*$/u)),
  before: S.NullOr(revision),
  after: S.NullOr(revision),
});

const proposal = S.Struct({
  approvalId,
  target: branch,
  source: branch,
  specification,
  engineering: EngineeringSnapshot,
});

const scope = S.Struct({
  projectId,
  approvalId,
  action: S.Literal("repository.write"),
  target: branch,
  candidate: revision,
  inputDigest,
});

const grant = S.Struct({
  scope,
  decision: S.Struct({ result: S.Literal("valid"), operationId: OperationId }),
});

const decode = S.decodeUnknownSync(proposal, { onExcessProperty: "error" });
const authorization = S.decodeUnknownOption(grant);
const sameScope = S.toEquivalence(scope);

/** Replay authenticated receipts against fresh evidence before requesting or checking approval. */
export function deliveryPlan(project: Project, input: unknown) {
  const request = decode(input);
  const { engineering, source, target } = request;
  const { base, projectId } = engineering.plan;
  const acceptance = engineeringRoute(engineering);

  if (acceptance.status !== "accepted" || source === target) throw Error("Invalid delivery");
  const candidate = acceptance.artifact.revision;
  if (candidate === base) throw Error("No changeset");

  const snapshot = {
    source,
    base,
    acceptance: acceptance.reference,
    specification: Object.freeze(request.specification),
  };

  // A grant for the same branch name in another checkout must not authorize this write.
  const registration = [project.root, String(project.device), String(project.inode)];

  const subject = {
    projectId,
    approvalId: request.approvalId,
    action: "repository.write",
    target,
    candidate,
  } as const;

  const inputDigest = fingerprint({ registration, subject, snapshot });

  return Object.freeze({ ...snapshot, scope: Object.freeze({ ...subject, inputDigest }) });
}

export type DeliveryPlan = ReturnType<typeof deliveryPlan>;

/** Match only a fresh ledger retry decision for this exact write. */
export function approvedOperation(expected: DeliveryPlan["scope"], proof: unknown) {
  const current = authorization(proof);
  if (current._tag === "None" || !sameScope(expected, current.value.scope)) return;

  return current.value.decision.operationId;
}
