import { execFileSync } from "node:child_process";
import { Effect, Schedule, Schema as S, Struct } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { ClientApi } from "./api/contract.ts";
import { serveApi } from "./api/http.ts";
import { fixture } from "./api/local-fixture.ts";
import { Control, Decision, Start } from "./api/operations.ts";
import type { Ticket } from "./core/guided.ts";
import { client, launch } from "./guided-fixture.ts";
import { type ClientSession, localOperations } from "./local-api.ts";
import { migrate } from "./state/migrations.ts";
import { migrateGuided } from "./state/postgres-guided.ts";

export const initial = launch("a".repeat(40));
export const start = S.decodeUnknownSync(Start)(initial.command);
export const owner = Struct.pick(start, ["projectId", "actorId"]);

function change(ticket: Ticket, requestId: string) {
  const { cursor, ...input } = ticket;

  return { ...input, requestId, schemaVersion: 1, expectedVersion: cursor };
}

export function answer(ticket: Ticket, action: "approve" | "reject") {
  return S.decodeUnknownSync(Decision)({
    ...change(ticket, "REQUEST-answer"),
    action,
    actorId: initial.approverId,
  });
}

export function control(ticket: Ticket, action: "pause" | "resume" | "cancel") {
  return S.decodeUnknownSync(Control)({
    ...change(ticket, "REQUEST-" + action),
    action,
    actorId: owner.actorId,
  });
}

const temporary = Effect.acquireRelease(Effect.promise(fixture), (place) =>
  Effect.sync(place.remove),
);

export const session = Effect.fn(function* (approver = false) {
  const { directory } = yield* temporary;
  execFileSync("git", ["init", "-q"], { cwd: directory, env: { PATH: process.env.PATH } });

  const guided = yield* Effect.promise(() =>
    client(
      {
        directory,
        workspace: "workspace",
        baseUrl: "http://127.0.0.1:1",
        headers: {},
        model: { id: "local", providerID: "test" },
        allow: () => false,
      },
      approver,
    ),
  );

  return {
    ...owner,
    actorId: approver ? initial.approverId : owner.actorId,
    guided,
    allow: () => true,
    prepare: ({ taskId }) =>
      Effect.succeed(taskId === start.taskId ? Struct.omit(initial, ["command"]) : undefined),
  } satisfies ClientSession;
});

export const listen = Effect.fn(function* (binding: ClientSession) {
  const { settings } = yield* temporary;
  const server = yield* serveApi(settings).pipe(Effect.provide(localOperations(binding)));

  const api = yield* HttpApiClient.make(ClientApi, {
    baseUrl: server.origin,
    transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(server.token)),
  }).pipe(Effect.provide(FetchHttpClient.layer));

  return { server, ...api.operations };
});

export const setup = Effect.gen(function* () {
  yield* migrate;
  yield* migrateGuided;

  return yield* session();
});

export const waitForQuery = Effect.fn(function* (phase: "blocked" | "released") {
  const sql = yield* SqlClient.SqlClient;
  const blocked = phase === "blocked";

  // The current transaction holds the lock, so it can observe interruption before unlocking.
  const [row] = yield* sql<{ waiting: boolean }>`select exists (
    select 1 from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))
  ) as waiting`.pipe(
    Effect.repeat({
      while: ([state]) => state?.waiting !== blocked,
      schedule: Schedule.spaced(10),
      times: 200,
    }),
  );

  expect(row?.waiting).toBe(blocked);
});
