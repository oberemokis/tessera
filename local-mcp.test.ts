import { Effect, type Scope, Struct } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { type Connection, interruptedConnection, terminal } from "./api/cli-fixture.ts";
import { adapter, connect } from "./api/mcp-fixture.ts";
import {
  answer,
  initial,
  listen,
  owner,
  session,
  setup,
  start,
  waitForQuery,
} from "./local-api-fixture.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";

const target = Struct.pick(start, ["runId", "executionId"]);
const selection = { taskId: start.taskId, profile: "guided" };
const input = { ...target, ...selection, requestId: start.requestId };
const scope = { ...owner, tools: ["status", "start"] };
const clean = { code: 0, signal: null, diagnostics: "", extra: [] };

type Peer = Effect.Success<ReturnType<typeof connect>>;

function result(value: unknown, isError = false) {
  return {
    structuredContent: value,
    content: [{ type: "text", text: JSON.stringify(value) }],
    isError,
  };
}

const receipts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select project_id, actor_id, request_id from tessera_client_commands`;
});

const verifyScope = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);
  const ipc = { ...server, socket: server.path };
  const child = yield* connect(ipc, { ...owner, tools: ["configuration"] });

  // Direct calls must honor the grant even before the first list.
  expect((yield* child.call(1, "start", input)).error).toMatchObject({ code: -32602 });

  const list = yield* child.request(2, "tools/list");
  expect(list.result).toMatchObject({
    tools: [
      {
        name: "configuration",
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: "object",
          properties: { taskId: { type: "string" }, profile: { type: "string" } },
          required: ["taskId"],
          additionalProperties: false,
        },
      },
    ],
  });

  const selected = yield* child.call(3, "configuration", selection);
  expect(selected.result).toMatchObject({
    structuredContent: { profile: "guided", checks: ["tracked"] },
  });

  expect((yield* child.call(4, "decide", {})).error).toMatchObject({ code: -32602 });
  expect(yield* receipts).toEqual([]);
  expect(yield* child.finish).toEqual(clean);
});

const invalidFields = [
  { actorId: initial.approverId },
  { projectId: "PROJECT-other" },
  { expectedVersion: 1 },
  { profile: { hidden: "private-marker" } },
  { runId: "../other" },
  { requestId: undefined },
];

const rejectInvalidStarts = Effect.fn(function* (child: Peer) {
  for (const [index, fields] of invalidFields.entries()) {
    const reply = yield* child.call(index + 2, "start", { ...input, ...fields });

    // MCP 2025-11-25 reports validation failures as tool errors, not unknown methods.
    expect(reply.result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: "Invalid tool arguments" }],
    });
    expect(JSON.stringify(reply)).not.toContain("private-marker");
  }
});

const verifyInputs = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);
  const child = yield* connect(server, scope);
  const list = yield* child.request(1, "tools/list");

  expect(list.result).toMatchObject({
    tools: [
      { name: "status", annotations: { readOnlyHint: true } },
      {
        name: "start",
        annotations: { readOnlyHint: false },
        inputSchema: {
          properties: { requestId: { type: "string", maxLength: 128 } },
          required: expect.arrayContaining(["runId", "executionId", "requestId", "taskId"]),
          additionalProperties: false,
        },
      },
    ],
  });

  yield* rejectInvalidStarts(child);

  expect(yield* receipts).toEqual([]);
  expect(yield* child.finish).toEqual(clean);
});

const sendInvalidEnvelopes = Effect.fn(function* (child: Peer) {
  for (const [index, id] of [undefined, null, 0.5].entries()) {
    const args = { ...input, requestId: `REQUEST-silent-${index}` };

    yield* child.send("tools/call", { name: "start", arguments: args }, id);
  }

  const params = { name: "start", arguments: { ...input, requestId: "REQUEST-array" } };
  yield* child.write(JSON.stringify({ jsonrpc: "2.0", method: ["tools/call"], params }) + "\n");

  // Notifications have no reply. Round-trip a read on the same connection.
  const selected = yield* child.call(1, "configuration", selection);
  expect(selected.result).toMatchObject({ structuredContent: { profile: "guided" } });
});

const verifyEnvelope = Effect.gen(function* () {
  const commands = new Set<string>();
  const binding = yield* setup;

  const api = yield* listen({
    ...binding,
    allow(resource) {
      if (resource.operation === "command") commands.add(resource.input.requestId);

      return true;
    },
  });
  const child = yield* connect(api.server, { ...owner, tools: ["configuration", "start"] });

  yield* sendInvalidEnvelopes(child);

  expect(commands.size).toBe(0);
  expect(yield* receipts).toEqual([]);

  const started = yield* child.call("valid", "start", input);
  expect(started.result).toMatchObject({ structuredContent: { requestId: input.requestId } });
  expect(yield* child.finish).toEqual(clean);

  expect([...commands]).toEqual([input.requestId]);
  expect(yield* receipts).toEqual([expect.objectContaining({ request_id: input.requestId })]);
});

const sendOversizedFrame = Effect.fn(function* (child: Peer) {
  // A discarded prefix must not turn its suffix into a new start request.
  const half = " ".repeat(512 * 1024);
  yield* child.write(half);
  yield* child.write(half + " ");

  const args = { ...input, requestId: "REQUEST-overflow" };
  yield* child.send("tools/call", { name: "start", arguments: args }, "overflow");
});

const readAtLimit = Effect.fn(function* (child: Peer) {
  const request = JSON.stringify({
    jsonrpc: "2.0",
    method: "tools/call",
    params: { name: "configuration", arguments: selection },
    id: 1,
  });

  yield* child.write(" ".repeat(1024 * 1024 - Buffer.byteLength(request)) + request + "\n");

  const selected = yield* child.receive(1);
  expect(selected.result).toMatchObject({ structuredContent: { profile: "guided" } });
});

const recoverFromParseError = Effect.fn(function* (child: Peer) {
  yield* child.write('{"private-marker":\n');
  yield* child.send("tools/list", {}, 2);

  const malformed = yield* child.receive(null);
  expect(malformed.error).toEqual({ code: -32700, message: "Parse error" });

  const list = yield* child.receive(2);
  expect(list.result).toMatchObject({ tools: [{ name: "configuration" }, { name: "start" }] });
});

const verifyFraming = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);
  const child = yield* connect(server, { ...owner, tools: ["configuration", "start"] });

  yield* sendOversizedFrame(child);
  yield* readAtLimit(child);
  yield* recoverFromParseError(child);

  expect(yield* child.finish).toEqual(clean);
  expect(yield* receipts).toEqual([]);
});

const verifyBinding = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);
  const invalid = yield* adapter(server, { ...owner, tools: ["start", "approve"] });

  expect(yield* invalid.finish).toEqual({ ...clean, code: 2 });

  const wrong = yield* connect(server, { ...scope, actorId: initial.approverId });

  expect((yield* wrong.call(1, "start", input)).result).toEqual(
    result({ error: "forbidden" }, true),
  );
  expect(yield* receipts).toEqual([]);
  expect(yield* wrong.finish).toEqual(clean);
});

const startFromCli = Effect.fn(function* (server: Connection) {
  const cli = yield* terminal(server, [
    "start",
    "--project",
    owner.projectId,
    "--actor",
    owner.actorId,
    "--task",
    input.taskId,
    "--profile",
    input.profile,
    "--run",
    target.runId,
    "--execution",
    target.executionId,
    "--request",
    input.requestId,
  ]);
  const receipt = yield* cli.next;

  expect(receipt).toMatchObject({ requestId: input.requestId, ticket: { ...target, cursor: 1 } });
  expect(yield* cli.remaining).toEqual([]);
  expect(yield* cli.exit).toEqual({ code: 0, signal: null, stderr: "" });

  return receipt;
});

const verifyReplay = Effect.gen(function* () {
  const binding = yield* setup;
  let granted = true;
  const api = yield* listen({ ...binding, allow: () => granted });
  const receipt = yield* startFromCli(api.server);
  const child = yield* connect(api.server, scope);

  expect((yield* child.call("rpc-1", "start", input)).result).toEqual(result(receipt));
  expect(yield* child.finish).toEqual(clean);

  const resumed = yield* connect(api.server, scope);
  expect((yield* resumed.call(7, "start", input)).result).toEqual(result(receipt));

  const changed = yield* resumed.call(8, "start", { ...input, executionId: "EXEC-new" });
  expect(changed.result).toEqual(result({ error: "request" }, true));

  const params = { projectId: owner.projectId, runId: target.runId };
  expect((yield* api.snapshot({ params })).sequence).toBe(2);

  granted = false;
  expect((yield* resumed.call(9, "start", input)).result).toEqual(
    result({ error: "forbidden" }, true),
  );

  expect(yield* receipts).toEqual([
    {
      project_id: owner.projectId,
      actor_id: owner.actorId,
      request_id: input.requestId,
    },
  ]);
  expect(yield* resumed.finish).toEqual(clean);
});

const verifyRecovery = Effect.gen(function* () {
  const api = yield* listen(yield* setup);
  const proxy = yield* interruptedConnection(api.server);
  const child = yield* connect(proxy, scope);
  const reply = yield* child.call(1, "start", input);

  expect(proxy.lostReceipt()).toBe(true);
  expect(yield* receipts).toHaveLength(1);

  const { ticket } = yield* api.status({ params: { ...target, projectId: owner.projectId } });
  expect(reply.result).toEqual(result({ requestId: input.requestId, ticket }));
  expect(yield* child.finish).toEqual(clean);
});

const cancelPendingRead = Effect.fn(function* (child: Peer) {
  const sql = yield* SqlClient.SqlClient;
  const id = "pending-status";

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`lock table tessera_guided in access exclusive mode`;
      yield* child.send("tools/call", { name: "status", arguments: target }, id);
      yield* waitForQuery("blocked");

      yield* child.send("notifications/cancelled", { requestId: id });
      yield* waitForQuery("released");
    }),
  );
});

const verifyCancellation = Effect.gen(function* () {
  const api = yield* listen(yield* setup);
  const child = yield* connect(api.server, scope);
  const started = yield* child.call(1, "start", input);

  const { ticket, phase } = yield* api.status({
    params: { ...target, projectId: owner.projectId },
  });
  expect(phase).toBe("waiting");
  expect(started.result).toEqual(result({ requestId: input.requestId, ticket }));

  yield* cancelPendingRead(child);

  const lead = yield* listen(yield* session(true));
  const approved = yield* lead.decide({ payload: answer(ticket, "approve") });

  const next = yield* child.call(2, "status", target);
  expect(next.result).toEqual(result({ ticket: approved.ticket, phase: "ready", evidence: null }));

  yield* api.server.rotate();
  const expired = yield* child.call(3, "status", target);
  expect(expired.result).toEqual(result({ error: "unauthorized" }, true));
  expect(yield* child.finish).toEqual(clean);
});

postgresSuite("Incoming stdio MCP", ({ database }) => {
  function check<E>(program: Effect.Effect<void, E, SqlClient.SqlClient | Scope.Scope>) {
    return database().runPromise(Effect.scoped(program));
  }

  test(
    "list only granted tools and deny direct calls before discovery",
    () => check(verifyScope),
    15000,
  );

  test(
    "reject identity overrides and malformed arguments before start",
    () => check(verifyInputs),
    15000,
  );

  test(
    "ignore tool notifications and dispatch the next start request",
    () => check(verifyEnvelope),
    15000,
  );

  test(
    "discard oversized frames and report malformed JSON before the next request",
    () => check(verifyFraming),
    15000,
  );

  test(
    "fail closed on invalid tool grants and a mismatched actor",
    () => check(verifyBinding),
    15000,
  );

  test(
    "share a CLI receipt across reconnects and reauthorize replay",
    () => check(verifyReplay),
    20000,
  );

  test(
    "recover a lost start response without repeating the transition",
    () => check(verifyRecovery),
    15000,
  );

  test(
    "interrupt a blocked request while leaving the run approvable",
    () => check(verifyCancellation),
    20000,
  );
});
