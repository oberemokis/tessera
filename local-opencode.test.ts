import { Effect, type Scope, Struct } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { interruptedConnection } from "./api/cli-fixture.ts";
import { openCode } from "./api/opencode-fixture.ts";
import type { Receipt } from "./api/operations.ts";
import type { Ticket } from "./core/guided.ts";
import { control, initial, listen, owner, session, setup, start } from "./local-api-fixture.ts";
import { storeArtifact } from "./state/postgres-artifacts.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";

const selection = { taskId: start.taskId, profile: "guided" };
const target = Struct.pick(start, ["runId", "executionId"]);
const begin = { ...selection, ...target, requestId: start.requestId };
const after = "PROJECT-a:RUN-guided:2";
type Plugin = Effect.Success<ReturnType<typeof openCode>>;

const receipts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select project_id, actor_id, request_id from tessera_client_commands`;
});

const intents = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select project_id from tessera_intents`;
});

const verifySelection = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);
  const plugin = yield* openCode({ ...server, socket: server.path }, owner);

  expect(yield* plugin.call("profile", selection)).toMatchObject({
    profile: "guided",
    checks: ["tracked"],
    orchestrator: { use: "standard:orchestrator/sequential", maxAttempts: 2 },
  });

  const unknown = { ...selection, profile: "unknown" };
  expect(yield* plugin.call("profile", unknown)).toEqual({ error: "missing" });

  const { digest, ownerId } = yield* storeArtifact(owner, Uint8Array.of(0, 1, 255, 128), 60);
  expect(yield* plugin.call("evidence", { digest, ownerId })).toEqual({
    digest,
    ownerId,
    base64: "AAH/gA==",
  });

  expect(plugin.loads()).toMatch(/^\.+$/u);

  yield* server.rotate();
  expect(yield* plugin.call("profile", selection)).toEqual({ error: "unauthorized" });
  expect(yield* plugin.exposed).toBe(false);
});

const verifyBinding = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);
  const plugin = yield* openCode(server, owner);

  for (const input of [
    "{",
    " ".repeat(65536) + JSON.stringify(begin),
    target,
    { ...begin, actorId: initial.approverId },
    { ...begin, projectId: "PROJECT-other" },
    { ...begin, expectedVersion: 0 },
    { ...begin, requestId: null },
  ]) {
    expect(yield* plugin.call("start", input)).toEqual({ error: "invalid" });
  }

  const files = [{ uri: "data:text/plain;base64,QQ==" }];
  expect(yield* plugin.call("start", begin, files)).toEqual({ error: "invalid" });

  const other = yield* plugin.foreign;
  expect(yield* other.call("start", begin)).toEqual({ error: "forbidden" });
  expect(yield* receipts).toEqual([]);

  expect(yield* plugin.call("start", begin)).toMatchObject({ requestId: start.requestId });
  expect(yield* plugin.exposed).toBe(false);
});

const initialAttachment = Effect.fn(function* (plugin: Plugin, ticket: Ticket) {
  expect(yield* plugin.call("attach", target)).toMatchObject({
    status: { ticket, phase: "waiting", evidence: null },
    frame: { event: "snapshot", id: after, data: { sequence: 2 } },
  });

  const client = plugin.reconnect();
  expect(yield* client.call("attach", { ...target, after })).toMatchObject({
    frame: { event: "ready", data: {} },
  });

  const foreign = { ...target, after: "PROJECT-a:RUN-other:2" };
  expect(yield* client.call("attach", foreign)).toEqual({ error: "invalid" });
});

const verifyReplay = Effect.fn(function* (plugin: Plugin, original: typeof Receipt.Type) {
  const before = plugin.loads();
  yield* plugin.reload;

  expect(yield* plugin.call("start", begin)).toEqual(original);
  expect(plugin.loads()).toBe(before + ".");
  expect(before).toMatch(/^\.+$/u);

  const modified = { ...begin, executionId: "EXEC-new" };
  expect(yield* plugin.call("start", modified)).toEqual({ error: "request" });
  expect(yield* receipts).toEqual([
    {
      actor_id: owner.actorId,
      project_id: owner.projectId,
      request_id: start.requestId,
    },
  ]);
});

const verifyNewSession = Effect.fn(function* (plugin: Plugin, original: typeof Receipt.Type) {
  const fresh = yield* plugin.fresh;
  expect(yield* fresh.call("start", begin)).toEqual(original);

  expect(yield* fresh.call("attach", { ...target, after })).toMatchObject({
    status: { phase: "cancelled" },
    frame: {
      event: "progress",
      id: "PROJECT-a:RUN-guided:3",
      data: { kind: "ExecutionCancelled" },
    },
  });
});

const verifyRecovery = Effect.gen(function* () {
  const binding = yield* setup;
  let access = true;
  const api = yield* listen({ ...binding, allow: () => access });
  const relay = yield* interruptedConnection(api.server);
  const plugin = yield* openCode(relay, owner);

  const receipt = yield* plugin.call("start", begin);
  expect(relay.lostReceipt()).toBe(true);

  const original = yield* api.start({ payload: { ...start, profile: selection.profile } });
  expect(receipt).toEqual(original);

  yield* initialAttachment(plugin, original.ticket);
  yield* verifyReplay(plugin, original);

  yield* api.control({ payload: control(original.ticket, "cancel") });
  yield* verifyNewSession(plugin, original);

  access = false;
  expect(yield* plugin.call("attach", { ...target, after })).toEqual({ error: "forbidden" });
  expect(yield* plugin.call("start", begin)).toEqual({ error: "forbidden" });
  expect(yield* plugin.exposed).toBe(false);
});

function decision(ticket: Ticket) {
  return {
    ...target,
    action: "approve",
    requestId: "REQUEST-decision",
    digest: ticket.digest,
    expectedVersion: ticket.cursor,
  };
}

const verifyApproval = Effect.gen(function* () {
  const api = yield* listen(yield* setup);
  const lead = yield* listen(yield* session(true));
  const { ticket } = yield* api.start({ payload: start });
  const input = decision(ticket);

  const operator = yield* openCode(api.server, owner);
  expect(yield* operator.call("decide", input)).toEqual({ error: "forbidden" });

  const approver = yield* openCode(lead.server, { ...owner, actorId: initial.approverId });
  expect(yield* approver.call("plan", target)).toMatchObject({ ticket, plan: initial.plan });

  const stale = { ...input, requestId: "REQUEST-stale", expectedVersion: 2 };
  expect(yield* approver.call("decide", stale)).toEqual({ error: "version" });

  const accepted = { ...ticket, cursor: 2 };
  const receipt = { requestId: input.requestId, ticket: accepted };
  expect(yield* approver.call("decide", input)).toEqual(receipt);

  yield* approver.reload;
  expect(yield* approver.call("decide", input)).toEqual(receipt);
  expect(yield* approver.call("decide", { ...input, action: "reject" })).toEqual({
    error: "request",
  });

  const params = { ...target, projectId: owner.projectId };
  expect(yield* api.status({ params })).toMatchObject({ ticket: accepted, phase: "ready" });
  expect(yield* intents).toEqual([{ project_id: owner.projectId }]);
  expect(yield* approver.exposed).toBe(false);
});

postgresSuite("OpenCode commands over the local API", ({ database }) => {
  function check<E>(program: Effect.Effect<void, E, SqlClient.SqlClient | Scope.Scope>) {
    return database().runPromise(Effect.scoped(program));
  }

  test(
    "resolve a profile and read binary evidence over IPC until rotation",
    () => check(verifySelection),
    30000,
  );

  test(
    "reject malformed inputs, caller overrides and a foreign workspace",
    () => check(verifyBinding),
    30000,
  );

  test(
    "recover one receipt and resume progress across reconnect and plugin reload",
    () => check(verifyRecovery),
    45000,
  );

  test(
    "bind a decision to its approver, frozen plan and current ticket",
    () => check(verifyApproval),
    45000,
  );
});
