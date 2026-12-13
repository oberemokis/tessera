import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { migrate } from "../state/migrations.ts";
import { decideApproval } from "../state/postgres-approvals.ts";
import { postgresSuite } from "../state/postgres-fixture.ts";
import { fixture, temporaryRoot } from "./delivery-fixture.ts";
import { deliveryPlan, type DeliveryPlan } from "./delivery-plan.ts";
import { integrate } from "./delivery.ts";
import { git } from "./git-root.ts";

function ledger(subject: DeliveryPlan["scope"]) {
  const { projectId, target, action } = subject;
  const operator = { projectId, actorId: "ACTOR-owner", role: "operator" };
  const approver = { projectId, actorId: "ACTOR-lead", role: "approver" };
  const stage = {
    projectId,
    actorId: operator.actorId,
    stageId: "STAGE-delivery",
    environment: "local",
  };

  const scope = {
    ...subject,
    ...stage,
    approverId: approver.actorId,
    requestId: "REQUEST-delivery",
    policy: "policy-1",
    expiresAt: Date.UTC(2099, 0, 1),
  };

  function submit(event: string, role = "implementer") {
    const caller = event === "approve" ? approver : operator;
    const access = {
      ...stage,
      action,
      resource: { projectId, target },
      lineage: [{ ...stage, target, role }],
      tools: [action],
    };

    return decideApproval({ scope, event }, Effect.succeed({ caller, live: scope, access }));
  }

  const check = (role: string) =>
    Effect.map(submit("retry", role), (decision) => ({ scope, decision }));

  return { request: submit("request"), accept: submit("approve"), check };
}

postgresSuite("delivery approval", ({ database, reconnect }) => {
  let root: string;

  beforeEach(() => {
    root = temporaryRoot();
  });

  afterEach(() => rmSync(root, { force: true, recursive: true }));

  it("uses the consumed operation after reconnect and denies revoked access to its receipt", async () => {
    const { project, request, base, revision } = await fixture(root);
    const approval = ledger(deliveryPlan(project, request).scope);

    await database().runPromise(migrate);
    expect(await database().runPromise(approval.request)).toEqual({ result: "pending" });
    const consumed = await database().runPromise(approval.accept);
    expect(consumed.result).toBe("consumed");

    const deliver = (role: string) => integrate(project, request, () => approval.check(role));
    const receipt = await database().runPromise(deliver("implementer"));
    expect(receipt).toMatchObject({
      status: "integrated",
      operationId: consumed.operationId,
      revision,
    });

    await reconnect();
    expect(await database().runPromise(deliver("implementer"))).toEqual(receipt);

    const denied = await database().runPromise(Effect.flip(deliver("reviewer")));
    expect(denied._tag).toBe("DeliveryDenied");
    expect(await git(root, "reflog", "show", "--format=%H", "delivery")).toBe(
      `${revision}\n${base}\n`,
    );
  });
});
