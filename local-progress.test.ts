import { Effect, Schema as S, type Scope, Stream, Struct } from "effect";
import { Sse } from "effect/encoding";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { bearer, status } from "./api/local-fixture.ts";
import type { LocalServer } from "./api/local-server.ts";
import { Start } from "./api/operations.ts";
import {
  answer,
  control,
  listen,
  session,
  setup,
  start,
  waitForQuery,
} from "./local-api-fixture.ts";
import type { ClientSession } from "./local-api.ts";
import { startExecution } from "./state/postgres.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";

const target = Struct.pick(start, ["projectId", "runId"]);
const path = "/v1/projects/PROJECT-a/runs/RUN-guided";
const events = path + "/events";
const snapshot = path + "/snapshot";
const first = "PROJECT-a:RUN-guided:1";
const second = "PROJECT-a:RUN-guided:2";

function get(server: LocalServer, route: string, cursor?: string, signal?: AbortSignal) {
  const headers = new Headers({ authorization: bearer(server) });
  if (cursor !== undefined) headers.set("Last-Event-ID", cursor);

  return fetch(server.origin + route, { headers, signal: signal ?? AbortSignal.timeout(5000) });
}

const rejected = Effect.fn(function* (
  server: LocalServer,
  route: string,
  code: number,
  cursor?: string,
) {
  const response = yield* Effect.promise(() => get(server, route, cursor));

  expect(response.status).toBe(code);
  expect(yield* Effect.promise(() => response.text())).toBe("");
});

function connection(response: Response, controller: AbortController) {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  if (!response.body) throw Error("Missing progress stream");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const pending: Sse.Event[] = [];
  const parser = Sse.makeParser((message) => {
    if (message._tag === "Event") pending.push(message);
  });

  async function next() {
    while (pending.length === 0) {
      const chunk = await reader.read();
      if (chunk.done) return undefined;

      const failure = parser.feed(decoder.decode(chunk.value, { stream: true }));
      if (failure) throw failure;
    }

    const message = pending.shift();
    if (!message) throw Error("Missing frame");

    return { event: message.event, id: message.id, data: JSON.parse(message.data) };
  }

  return { next: Effect.promise(next), close: () => controller.abort() };
}

const subscribe = Effect.fn(function* (server: LocalServer, cursor?: string) {
  const controller = yield* Effect.acquireRelease(
    Effect.sync(() => new AbortController()),
    (abort) => Effect.sync(() => abort.abort()),
  );
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
  const response = yield* Effect.promise(() => get(server, events, cursor, signal));

  return connection(response, controller);
});

function progress(sequence: number, kind: string, executionId: string = start.executionId) {
  return {
    id: `PROJECT-a:RUN-guided:${sequence}`,
    event: "progress",
    data: { ...target, schemaVersion: 1, sequence, executionId, kind },
  };
}

function waiting() {
  return {
    ...target,
    schemaVersion: 1,
    sequence: 2,
    cursor: second,
    executions: [{ executionId: start.executionId, status: "waiting" }],
  };
}

const startRun = Effect.gen(function* () {
  const binding = yield* setup;
  const api = yield* listen(binding);
  const { ticket } = yield* api.start({ payload: start });

  return { binding, api, ticket, cancel: control(ticket, "cancel") };
});

const verifyAttachment = Effect.gen(function* () {
  const { api, binding, cancel } = yield* startRun;
  const view = yield* api.snapshot({ params: target });
  expect(view).toEqual(waiting());

  // Commit after reading the snapshot but before opening the HTTP stream.
  const result = yield* api.control({ payload: cancel });
  const replay = yield* subscribe(api.server, view.cursor);

  expect(yield* replay.next).toEqual(progress(3, "ExecutionCancelled"));
  replay.close();

  const resumed = yield* subscribe(api.server, "PROJECT-a:RUN-guided:3");
  expect(yield* resumed.next).toMatchObject({ event: "ready" });
  expect(yield* api.control({ payload: cancel })).toEqual(result);

  // A run has one guided workflow but can include other journal executions.
  yield* startExecution(anotherStart(3), binding.guided.authorize);
  yield* startExecution(anotherStart(4), binding.guided.authorize);

  expect(yield* resumed.next).toEqual(progress(4, "ExecutionStarted", "EXEC-3"));
  expect(yield* resumed.next).toEqual(progress(5, "ExecutionStarted", "EXEC-4"));
});

function anotherStart(expectedVersion: number) {
  return S.decodeUnknownSync(Start)({
    ...start,
    requestId: `REQUEST-${expectedVersion}`,
    executionId: `EXEC-${expectedVersion}`,
    expectedVersion,
  });
}

const verifyIsolation = Effect.gen(function* () {
  const { api } = yield* startRun;
  const other = S.decodeUnknownSync(Start)({
    ...start,
    runId: "RUN-other",
    requestId: "REQUEST-other",
  });
  yield* api.start({ payload: other });
  const elsewhere = yield* api.snapshot({ params: Struct.pick(other, ["projectId", "runId"]) });

  expect(elsewhere.sequence).toBe(2);
  for (const cursor of [
    elsewhere.cursor,
    "PROJECT-b:RUN-guided:2",
    first + "x",
    "2",
    second + "0",
  ]) {
    yield* rejected(api.server, events, 400, cursor);
  }

  yield* rejected(api.server, events.replace("PROJECT-a", "PROJECT-b"), 403);
  yield* rejected(api.server, snapshot.replace("RUN-guided", "RUN-missing"), 404);

  const sql = yield* SqlClient.SqlClient;
  const reads = yield* sql`select result from tessera_audit
    where action='read.progress' and target='RUN-missing'`;
  expect(reads).toEqual([{ result: "allowed" }]);
  expect(yield* status(api.server, { target: events, authorization: "" })).toBe(401);
  expect(yield* status(api.server, { target: snapshot, transport: "ipc" })).toBe(200);
});

const disconnectDuringRead = Effect.fn(function* (close: () => void) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`lock table tessera_runs in access exclusive mode`;
      yield* waitForQuery("blocked");

      close();
      yield* waitForQuery("released");
    }),
  );
});

const verifyDisconnect = Effect.gen(function* () {
  const { api, ticket } = yield* startRun;
  const stream = yield* subscribe(api.server);

  expect(yield* stream.next).toEqual({ event: "snapshot", id: second, data: waiting() });
  yield* disconnectDuringRead(stream.close);

  const lead = yield* listen(yield* session(true));
  yield* lead.decide({ payload: answer(ticket, "approve") });

  const resumed = yield* subscribe(api.server, first);
  expect(yield* resumed.next).toEqual(progress(2, "ApprovalRequested"));
  expect(yield* resumed.next).toEqual(progress(3, "ApprovalGranted"));

  const view = yield* api.snapshot({ params: target });
  expect(view.sequence).toBe(3);
  expect(view.executions).toEqual([{ executionId: start.executionId, status: "approved" }]);
});

const blockSecondRelease = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`create function hold_release() returns trigger language plpgsql as $$
    begin
      if new.action='read.progress' and new.actor_id='ACTOR-lead' and new.target='RUN-guided:2' then
        perform pg_advisory_xact_lock(3838);
      end if;
      return new;
    end $$`;

  yield* sql`create trigger delay_release before insert on tessera_audit
    for each row execute function hold_release()`;
});

const verifyRevocation = Effect.gen(function* () {
  const { api, cancel } = yield* startRun;
  const lead = yield* session(true);
  let granted = true;
  const observer = yield* listen({
    ...lead,
    guided: { ...lead.guided, allow: () => granted },
  });
  const healthy = yield* subscribe(api.server, second);
  expect(yield* healthy.next).toMatchObject({ event: "ready" });

  yield* blockSecondRelease;
  const sql = yield* SqlClient.SqlClient;
  const interrupted = yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`select pg_advisory_xact_lock(3838)`;
      const stream = yield* subscribe(observer.server, "PROJECT-a:RUN-guided:0");
      expect(yield* stream.next).toEqual(progress(1, "ExecutionStarted"));

      // The next event has been read and its grant audit is waiting to commit.
      yield* waitForQuery("blocked");
      granted = false;
      yield* api.control({ payload: cancel });

      return stream;
    }),
  );

  expect(yield* interrupted.next).toBeUndefined();
  expect(yield* healthy.next).toEqual(progress(3, "ExecutionCancelled"));

  yield* rejected(observer.server, events, 403, first);
  yield* rejected(observer.server, snapshot, 403);

  const denials = yield* sql`select target,reason from tessera_audit
    where actor_id='ACTOR-lead' and action='read.progress' and result='denied'`;
  expect(denials).toEqual(Array(3).fill({ target: "redacted", reason: "forbidden" }));

  granted = true;
  const resumed = yield* subscribe(observer.server, first);
  expect(yield* resumed.next).toEqual(progress(2, "ApprovalRequested"));
  expect(yield* resumed.next).toEqual(progress(3, "ExecutionCancelled"));
});

const verifyMembership = Effect.gen(function* () {
  const { api, binding } = yield* startRun;
  const observer = yield* listen({
    ...binding,
    allow: (resource) =>
      resource.operation !== "status" || resource.input.executionId === start.executionId,
  });
  const stream = yield* subscribe(observer.server, second);
  expect(yield* stream.next).toMatchObject({ event: "ready" });

  yield* startExecution(anotherStart(2), binding.guided.authorize);

  expect(yield* stream.next).toBeUndefined();
  yield* rejected(observer.server, events, 403, first);
  yield* rejected(observer.server, snapshot, 403);

  const authorized = yield* api.events({ params: target, headers: { "last-event-id": second } });
  const [change] = yield* Stream.runCollect(Stream.take(authorized, 1));
  expect(change).toEqual(progress(3, "ExecutionStarted", "EXEC-2"));
});

const verifyIdleRevocation = Effect.gen(function* () {
  const { api, binding } = yield* startRun;
  let valid = true;
  const observer = yield* listen({
    ...binding,
    allow: () => {
      if (!valid) throw Error("unverified");
      return true;
    },
  });
  const stream = yield* subscribe(observer.server, second);

  expect(yield* stream.next).toMatchObject({ event: "ready" });
  valid = false;
  expect(yield* stream.next).toBeUndefined();

  yield* rejected(observer.server, events, 503, first);
  expect(yield* api.snapshot({ params: target })).toEqual(waiting());
});

const verifyGap = Effect.gen(function* () {
  const { api, cancel } = yield* startRun;
  const sql = yield* SqlClient.SqlClient;

  // A journal entry without its publication record cannot be replayed.
  yield* sql`delete from tessera_outbox where event_id in
    (select event_id from tessera_journal where sequence=2)`;

  const stream = yield* subscribe(api.server, first);
  expect(yield* stream.next).toEqual({ event: "snapshot", id: second, data: waiting() });

  yield* api.control({ payload: cancel });
  expect(yield* stream.next).toEqual(progress(3, "ExecutionCancelled"));
});

const publishBurst = Effect.fn(function* (authorize: ClientSession["guided"]["authorize"]) {
  const sql = yield* SqlClient.SqlClient;

  // Make all 33 facts visible at once, regardless of the reader's polling interval.
  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (let i = 2; i < 35; i++) {
        yield* startExecution(anotherStart(i), authorize);
      }
    }),
  );
});

const expectBurst = Effect.fn(function* (
  stream: ReturnType<typeof connection>,
  firstSequence: number,
) {
  for (let sequence = firstSequence; sequence <= 35; sequence++) {
    expect(yield* stream.next).toEqual(
      progress(sequence, "ExecutionStarted", `EXEC-${sequence - 1}`),
    );
  }
});

const verifyLiveBurst = Effect.gen(function* () {
  const { api, binding } = yield* startRun;
  const stream = yield* subscribe(api.server, second);
  expect(yield* stream.next).toMatchObject({ event: "ready" });

  yield* publishBurst(binding.guided.authorize);

  yield* expectBurst(stream, 3);
});

const verifyWindow = Effect.gen(function* () {
  const { api, binding } = yield* startRun;
  yield* publishBurst(binding.guided.authorize);

  const expired = yield* subscribe(api.server, second);
  const fresh = yield* api.snapshot({ params: target });
  expect(fresh.sequence).toBe(35);
  expect(fresh.executions).toHaveLength(34);
  expect(yield* expired.next).toEqual({
    event: "snapshot",
    id: "PROJECT-a:RUN-guided:35",
    data: fresh,
  });
  expired.close();

  const denied = yield* listen({ ...binding, allow: () => false });
  yield* rejected(denied.server, events, 403, second);
  yield* rejected(denied.server, snapshot, 403);

  const replay = yield* subscribe(api.server, "PROJECT-a:RUN-guided:3");
  yield* expectBurst(replay, 4);
});

postgresSuite("Run progress over SSE", ({ database }) => {
  function run<E>(program: Effect.Effect<void, E, SqlClient.SqlClient | Scope.Scope>) {
    return database().runPromise(Effect.scoped(program));
  }

  test("catch a commit between snapshot and attachment and ignore a retried command on reconnect", () =>
    run(verifyAttachment));

  test("reject a different run at the same sequence, foreign projects and invalid cursors", () =>
    run(verifyIsolation));

  test("disconnect without cancelling the execution and recover in journal order", () =>
    run(verifyDisconnect));

  test("discard a queued event and live arrivals when access expires during its audit", () =>
    run(verifyRevocation));

  test("withhold the run when a newly committed execution is hidden", () => run(verifyMembership));

  test("close an idle subscription if the policy cannot be verified", () =>
    run(verifyIdleRevocation));

  test("replace a gap with an authorized snapshot and continue after its cursor", () =>
    run(verifyGap));

  // Each burst writes 33 executions and audits each released position against real PostgreSQL.
  test(
    "deliver every live event in a single commit larger than the replay window",
    { timeout: 15000 },
    () => run(verifyLiveBurst),
  );

  test(
    "refresh an expired cursor and replay the full retained window in order",
    { timeout: 15000 },
    () => run(verifyWindow),
  );
});
