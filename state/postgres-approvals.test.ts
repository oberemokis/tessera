import { SqlClient } from "effect/sql";
import { Effect } from "effect";
import { expect, test } from "vitest";
import { auditHistory, decideApproval } from "./postgres-approvals.ts";
import { migrate } from "./migrations.ts";
import { postgresSuite } from "./postgres-fixture.ts";

const plan = {
  projectId: "PROJECT-a",
  requestId: "REQUEST-a",
  approvalId: "APPROVAL-a",
  actorId: "ACTOR-owner",
  approverId: "ACTOR-lead",
  action: "repository.write",
  target: "repo-a",
  candidate: "rev-a",
  stageId: "STAGE-build",
  environment: "preview",
  inputDigest: "a".repeat(64),
  policy: "policy-1",
  expiresAt: Date.UTC(2099, 0, 1),
};

const principal = { actorId: plan.actorId, projectId: plan.projectId, role: "operator" };
const lead = { ...principal, actorId: plan.approverId, role: "approver" };
const auditor = { ...principal, actorId: "ACTOR-audit", role: "auditor" };

function facts(role = "implementer") {
  const { actorId, projectId, target, stageId, environment, action } = plan;
  const context = { actorId, projectId, stageId, environment };

  return {
    ...context,
    action,
    resource: { projectId, target },
    lineage: [{ ...context, target, role }],
    tools: [action],
  };
}

postgresSuite("approval ledger", ({ database, reconnect }) => {
  const submit = (
    event: string,
    caller = principal,
    access: unknown = facts(),
    scope = plan,
    live = scope,
  ) =>
    database().runPromise(
      decideApproval({ event, scope }, Effect.succeed({ caller, access, live })),
    );

  const history = (caller = auditor) =>
    database().runPromise(auditHistory(plan.requestId, Effect.succeed(caller)));

  async function open() {
    await database().runPromise(migrate);
    expect(await submit("request")).toEqual({ result: "pending" });
  }

  test("a denied pre-run request survives reconnect without exposing credentials or unrelated history", async () => {
    await database().runPromise(migrate);

    const denied = await submit("request", principal, {
      ...facts(),
      credential: "private-test-marker",
    });
    expect(denied).toMatchObject({ result: "denied", reason: "invalid" });

    await reconnect();

    await expect(history(principal)).rejects.toThrow();
    expect(await history({ ...auditor, projectId: "PROJECT-b" })).toEqual([]);

    const entries = await history();
    expect(entries).toMatchObject([
      { actor_id: plan.actorId, reason: "invalid", event: "request" },
    ]);
    expect(JSON.stringify(entries)).not.toContain("private-test-marker");
  });

  test("a competing answer and cancellation produce exactly one terminal decision", async () => {
    await open();

    const results = await Promise.all([submit("approve", lead), submit("cancel")]);

    expect(results.filter((x) => x.result === "denied")).toHaveLength(1);
    expect(results.some((x) => x.result === "consumed" || x.result === "cancelled")).toBe(true);
    expect(await submit("approve", lead)).toMatchObject({ result: "denied" });
  });

  test("bind answers to the authorized reviewer and current plan", async () => {
    await open();

    expect(await submit("approve", principal)).toMatchObject({ result: "denied" });
    expect(await submit("override", lead)).toMatchObject({ result: "denied" });

    for (const change of [
      { candidate: "rev-b" },
      { inputDigest: "b".repeat(64) },
      { target: "repo-b" },
      { policy: "policy-2" },
    ]) {
      expect(await submit("approve", lead, facts(), { ...plan, ...change })).toMatchObject({
        result: "denied",
      });
    }

    expect(await submit("approve", lead, facts(), plan, { ...plan, candidate: "rev-b" })).toEqual({
      result: "denied",
      reason: "stale",
    });

    expect(await history()).toContainEqual(
      expect.objectContaining({ event: "override", reason: "forbidden" }),
    );
  });

  test("forged scope cannot attribute a denial to a different target or policy", async () => {
    await open();

    const forged = { ...plan, target: "forged-target", policy: "forged-policy" };
    await submit("approve", principal, facts(), forged, plan);
    await submit("approve", lead, facts(), forged, plan);

    const entries = await history();
    expect(entries).toMatchObject([
      { result: "pending" },
      { reason: "forbidden" },
      { reason: "mismatch" },
    ]);
    expect(JSON.stringify(entries)).not.toContain("forged");
  });

  test("foreign project metadata never enters local audit history", async () => {
    await database().runPromise(migrate);

    const foreign = {
      ...plan,
      projectId: "PROJECT-b",
      policy: "foreign-policy",
      target: "foreign-target",
      approvalId: "APPROVAL-foreign",
    };
    expect(await submit("request", principal, facts(), plan, foreign)).toMatchObject({
      result: "denied",
      reason: "forbidden",
    });

    const rows = await history();
    expect(rows).toMatchObject([{ target: "redacted", policy: "redacted", approval_id: null }]);
    expect(JSON.stringify(rows)).not.toContain("foreign");
  });

  test("expired requests cannot become pending", async () => {
    await database().runPromise(migrate);
    expect(await submit("request", principal, facts(), { ...plan, expiresAt: 1 })).toMatchObject({
      result: "denied",
      reason: "expired",
    });
  });

  test("a terminated transaction leaves approval reusable and a lost commit reply cannot duplicate intent", async () => {
    await open();

    const sql = await database().runPromise(SqlClient.SqlClient);
    await database()
      .runPromise(sql`create function stop_intent() returns trigger language plpgsql as $$
 begin perform pg_terminate_backend(pg_backend_pid()); return new; end $$`);
    await database().runPromise(
      sql`create trigger stop before insert on tessera_intents for each row execute function stop_intent()`,
    );

    await expect(submit("approve", lead)).rejects.toThrow();
    await reconnect();

    const recovered = await database().runPromise(SqlClient.SqlClient);
    await database().runPromise(recovered`drop trigger stop on tessera_intents`);
    expect(await history()).toHaveLength(1);

    const accepted = await submit("approve", lead);
    expect(accepted).toMatchObject({ result: "consumed" });

    await reconnect();
    expect(await submit("approve", lead)).toMatchObject({ result: "denied" });

    const fresh = await database().runPromise(SqlClient.SqlClient);
    const rows = await database().runPromise(
      fresh`select i.operation_id from tessera_intents i join tessera_audit a using(operation_id) where a.result='consumed'`,
    );
    expect(rows).toEqual([{ operation_id: accepted.operationId }]);
  });

  test("revocation blocks retry and survives restoration of the old grant", async () => {
    await open();
    const accepted = await submit("approve", lead);

    expect(await submit("retry")).toEqual({ result: "valid", operationId: accepted.operationId });
    expect(await submit("retry", principal, facts("reviewer"))).toMatchObject({
      result: "denied",
      reason: "grant",
    });
    expect(await submit("retry")).toMatchObject({ result: "denied" });

    expect(await history()).toContainEqual(
      expect.objectContaining({ event: "retry", reason: "grant" }),
    );
  });
});
