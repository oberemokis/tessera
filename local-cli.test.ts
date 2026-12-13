import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { Effect, type Scope, Struct } from "effect";
import type { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { type Connection, interruptedConnection, terminal } from "./api/cli-fixture.ts";
import type { Ticket } from "./core/guided.ts";
import { control, initial, listen, owner, session, setup, start } from "./local-api-fixture.ts";
import { storeArtifact } from "./state/postgres-artifacts.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";

const project = ["--project", start.projectId];
const task = [...project, "--task", start.taskId];
const run = [...project, "--run", start.runId];
const execution = [...run, "--execution", start.executionId];
const operator = ["--actor", start.actorId];
const begin = [
  "start",
  ...execution,
  ...operator,
  "--request",
  start.requestId,
  "--task",
  start.taskId,
  "--profile",
  "guided",
];

const stopped = Effect.fn(function* (
  child: Effect.Success<ReturnType<typeof terminal>>,
  code: number,
  error?: string,
) {
  expect(yield* child.remaining).toEqual([]);
  expect(yield* child.exit).toEqual({
    code,
    signal: null,
    stderr: error ? JSON.stringify({ error }) + "\n" : "",
  });
});

const invoke = Effect.fn(function* (server: Connection, args: string[], code = 0, error?: string) {
  const child = yield* terminal(server, args);
  const output = code === 0 ? yield* child.next : undefined;

  yield* stopped(child, code, error);

  return output;
});

function missingSocket(path: string) {
  if (process.platform === "win32") return "\\\\.\\pipe\\tessera-" + randomUUID();

  return join(dirname(path), "x", basename(path));
}

const verifySelection = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);
  const ipc = { ...server, socket: server.path };
  const config = ["config", ...task, "--profile"];

  expect(yield* invoke(ipc, [...config, "guided"])).toEqual({
    profile: "guided",
    orchestrator: { use: "standard:orchestrator/sequential", maxAttempts: 2 },
    checks: ["tracked"],
    responseLength: initial.snapshot.values["output.responseLength"],
  });

  const absent = { ...server, socket: missingSocket(server.path) };
  yield* invoke(absent, [...config, "guided"], 1, "unavailable");

  yield* invoke(server, [...config, "unknown"], 4, "missing");
  yield* invoke(server, [...begin.slice(0, -1), "unknown"], 4, "missing");
});

const verifyHelp = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);
  const requested = yield* terminal(server, ["start", "--help"]);

  expect((yield* requested.remaining).join("\n")).toContain("tessera start");
  expect(yield* requested.exit).toEqual({ code: 0, signal: null, stderr: "" });

  yield* invoke(server, ["start", "--no-help"], 2, "invalid");
  yield* invoke(server, [...begin, "--help=false"], 2, "invalid");
  yield* invoke(server, [...begin, "-h", "0"], 2, "invalid");
});

const verifyRequestLimit = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);

  // Exceed the API's 64 KiB body limit without exceeding the Windows command line limit.
  const profile = "界".repeat(22000);
  yield* invoke(server, [...begin.slice(0, -1), profile], 2, "invalid");
});

const verifySession = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);

  yield* invoke(server, ["start", ...execution], 2, "invalid");
  yield* invoke(server, ["status", ...run, "--execution", "../plan"], 2, "invalid");
  yield* invoke({ ...server, origin: server.origin + "/unexpected" }, begin, 2, "invalid");
  yield* invoke({ ...server, socket: "" }, begin, 2, "invalid");

  const stale = { ...server };
  yield* server.rotate();
  yield* invoke(stale, ["config", ...task], 3, "unauthorized");
});

type Api = Effect.Success<ReturnType<typeof listen>>;

const recoverStart = Effect.fn(function* (api: Api) {
  const relay = yield* interruptedConnection(api.server);
  const receipt = yield* invoke(relay, begin);

  expect(relay.lostReceipt()).toBe(true);

  const original = yield* api.start({ payload: { ...start, profile: "guided" } });
  expect(receipt).toEqual(original);

  const runKey = Struct.pick(start, ["projectId", "runId"]);
  expect((yield* api.snapshot({ params: runKey })).sequence).toBe(2);

  return original.ticket;
});

const inspect = Effect.fn(function* (api: Api, lead: Api, ticket: Ticket) {
  expect(yield* invoke(api.server, ["status", ...execution])).toEqual({
    ticket,
    phase: "waiting",
    evidence: null,
  });

  const plan = yield* invoke(lead.server, ["plan", ...execution]);
  expect(plan).toMatchObject({ ticket, plan: initial.plan, profile: "guided" });
});

function decision(digest: string, action: "approve" | "reject") {
  return [
    "decide",
    ...execution,
    "--digest",
    digest,
    "--cursor",
    "1",
    "--actor",
    initial.approverId,
    "--request",
    "REQUEST-decision",
    "--action",
    action,
  ];
}

const approve = Effect.fn(function* (api: Api, lead: Api, ticket: Ticket) {
  const args = decision(ticket.digest, "approve");
  yield* invoke(api.server, args, 3, "forbidden");

  const receipt = yield* invoke(lead.server, args);
  expect(receipt).toEqual({ requestId: "REQUEST-decision", ticket: { ...ticket, cursor: 2 } });

  return receipt;
});

const cancel = Effect.fn(function* (api: Api, ticket: Ticket) {
  const args = [
    "cancel",
    ...execution,
    ...operator,
    "--request",
    "REQUEST-stop",
    "--digest",
    ticket.digest,
    "--cursor",
  ];

  yield* invoke(api.server, [...args, "1"], 5, "version");
  expect(yield* invoke(api.server, [...args, "2"])).toEqual({
    requestId: "REQUEST-stop",
    ticket: { ...ticket, cursor: 3 },
  });

  const params = Struct.pick(start, ["projectId", "runId", "executionId"]);
  expect((yield* api.status({ params })).phase).toBe("cancelled");
});

const verifyCommands = Effect.gen(function* () {
  const api = yield* listen(yield* setup);
  const lead = yield* listen(yield* session(true));
  const ticket = yield* recoverStart(api);

  yield* inspect(api, lead, ticket);
  const approved = yield* approve(api, lead, ticket);
  yield* cancel(api, ticket);

  // The original approval receipt survives cancellation. A changed action is not a retry.
  expect(yield* invoke(lead.server, decision(ticket.digest, "approve"))).toEqual(approved);
  yield* invoke(lead.server, decision(ticket.digest, "reject"), 5, "request");
});

const verifyRejection = Effect.gen(function* () {
  const api = yield* listen(yield* setup);
  const lead = yield* listen(yield* session(true));
  const { ticket } = yield* api.start({ payload: start });

  const rejection = yield* invoke(lead.server, decision(ticket.digest, "reject"));
  const rejected = { ...ticket, cursor: 2 };
  expect(rejection).toEqual({ requestId: "REQUEST-decision", ticket: rejected });

  expect(yield* invoke(api.server, ["status", ...execution])).toEqual({
    ticket: rejected,
    phase: "failed",
    evidence: null,
  });
});

const watch = ["watch", ...run];
const id = "PROJECT-a:RUN-guided:2";
const cancelled = {
  event: "progress",
  id: "PROJECT-a:RUN-guided:3",
  data: {
    schemaVersion: 1,
    projectId: start.projectId,
    runId: start.runId,
    executionId: start.executionId,
    sequence: 3,
    kind: "ExecutionCancelled",
  },
};

const verifyWatch = Effect.gen(function* () {
  const api = yield* listen(yield* setup);
  const { ticket } = yield* api.start({ payload: start });
  const relay = yield* interruptedConnection(api.server);
  const stream = yield* terminal(relay, watch);

  expect(yield* stream.next).toMatchObject({ event: "snapshot", id, data: { sequence: 2 } });
  relay.cut();

  // An attachment at the last printed ID is ready, not a second snapshot.
  expect(yield* stream.next).toEqual({ event: "ready", data: {} });
  yield* api.control({ payload: control(ticket, "cancel") });
  expect(yield* stream.next).toEqual(cancelled);

  // The automatic reconnect budget has already been spent.
  yield* api.server.rotate();
  yield* stopped(stream, 1, "unavailable");

  const resumed = yield* terminal(api.server, [...watch, "--after", id]);
  expect(yield* resumed.next).toEqual(cancelled);

  yield* api.server.rotate();
  yield* stopped(resumed, 3, "unauthorized");
});

const verifyResumeGuards = Effect.gen(function* () {
  const binding = yield* setup;
  const api = yield* listen(binding);
  const denied = yield* listen({ ...binding, allow: () => false });
  yield* api.start({ payload: start });

  const after = [...watch, "--after"];
  yield* invoke(api.server, [...after, "PROJECT-a:RUN-other:2"], 2, "invalid");
  yield* invoke(api.server, [...after, "PROJECT-a:RUN-guided:3"], 2, "invalid");
  yield* invoke(denied.server, [...after, id], 3, "forbidden");
});

const verifyEvidence = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);
  const lead = yield* listen(yield* session(true));
  const { digest, ownerId } = yield* storeArtifact(owner, Uint8Array.of(0, 1, 255, 128), 60);
  const evidence = ["evidence", ...project, "--owner", ownerId, "--digest", digest];

  expect(yield* invoke(server, evidence)).toEqual({ ownerId, digest, base64: "AAH/gA==" });
  yield* invoke(lead.server, evidence, 4, "missing");
});

postgresSuite("Terminal commands over the local API", ({ database }) => {
  function check<E>(program: Effect.Effect<void, E, SqlClient.SqlClient | Scope.Scope>) {
    return database().runPromise(Effect.scoped(program));
  }

  test(
    "resolve the selected profile over IPC without falling back to TCP",
    () => check(verifySelection),
    30000,
  );

  test(
    "show help only on request and reject false-valued help without running start",
    () => check(verifyHelp),
    15000,
  );

  test(
    "classify an oversized start payload as invalid input",
    () => check(verifyRequestLimit),
    15000,
  );

  test(
    "reject invalid local settings, unsafe arguments and stale credentials",
    () => check(verifySession),
    20000,
  );

  test(
    "recover a lost receipt and apply only authorized decisions and current cancellations",
    () => check(verifyCommands),
    30000,
  );

  test(
    "reject the frozen plan and return the terminal ticket to the operator",
    () => check(verifyRejection),
    15000,
  );

  test(
    "resume JSON Lines from the last written ID and stop on credential loss",
    () => check(verifyWatch),
    20000,
  );

  test(
    "reject foreign and future cursors and require permission even with a valid ID",
    () => check(verifyResumeGuards),
    15000,
  );

  test(
    "return binary evidence as JSON only to its authorized reader",
    () => check(verifyEvidence),
    15000,
  );
});
