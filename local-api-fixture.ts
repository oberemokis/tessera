import { execFileSync } from "node:child_process";
import { Effect, Fiber, Schedule, Schema as S, Struct } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { SqlClient } from "effect/sql";
import { expect } from "vitest";
import { ClientApi } from "./api/contract.ts";
import { serveApi } from "./api/http.ts";
import { fixture } from "./api/local-fixture.ts";
import { Control, Decision, Start } from "./api/operations.ts";
import type { Ticket } from "./core/guided.ts";
import { approverClient, launch, operatorClient } from "./guided-fixture.ts";
import { type ClientSession, localOperations } from "./local-api.ts";
import { migrateOperations } from "./runtime/operations.ts";
import { migrate } from "./state/migrations.ts";
import { migrateGuided } from "./state/postgres-guided.ts";

export const initial = launch("a".repeat(40));

export const start = S.decodeUnknownSync(Start)(initial.command);

export const owner = Struct.pick(start, ["projectId", "actorId"]);

/** Bind the command to the exact cursor and digest shown to its caller. */
function change(ticket: Ticket, requestId: string) {
  const { cursor, ...input } = ticket;

  return {
    ...input,
    requestId,
    schemaVersion: 1,
    expectedVersion: cursor,
  };
}

/** Build the reviewer's decision under its own request key. */
export function answer(
  ticket: Ticket,
  action:
    /** Allow the gated operation to proceed. */
    | "approve"
    /** Reject this approval and prevent the operation. */
    | "reject",
) {
  return S.decodeUnknownSync(Decision)({
    ...change(ticket, "REQUEST-answer"),
    action,
    actorId: initial.approverId,
  });
}

/** Reuse the operator's per-action request key across retries. */
export function control(
  ticket: Ticket,
  action:
    /** Suspend the attempt at its current checkpoint. */
    | "pause"
    /** Continue a suspended attempt. */
    | "resume"
    /** Request termination of the execution. */
    | "cancel",
) {
  return S.decodeUnknownSync(Control)({
    ...change(ticket, "REQUEST-" + action),
    action,
    actorId: owner.actorId,
  });
}

/** Remove the fixture directory when its owning database scenario closes. */
function removeFixture(place: Awaited<ReturnType<typeof fixture>>) {
  return Effect.sync(place.remove);
}

const temporary = Effect.acquireRelease(Effect.promise(fixture), removeFixture);

/** Isolate Git metadata from the checkout that runs the test. */
function initializeRepository(directory: string) {
  execFileSync("git", ["init", "-q"], {
    cwd: directory,
    env: {
      PATH: process.env.PATH,
    },
  });
}

/** These scenarios may prepare and approve a run, but never dispatch model work. */
function denyDispatch() {
  return false;
}

/** Bind the host to the temporary repository only when the scenario acquires it. */
function localHost(directory: string, createHost: typeof operatorClient) {
  /** Use a loopback service with no credentials or external capabilities. */
  function connect() {
    return createHost({
      directory,
      workspace: "workspace",
      baseUrl: "http://127.0.0.1:1",
      headers: {},
      model: {
        id: "local",
        providerID: "test",
      },
      allow: denyDispatch,
    });
  }

  return Effect.promise(connect);
}

/** Grant the session baseline access until the scenario replaces this check. */
function allowRequest(): true {
  return true;
}

/** Resolve the fixture task only; a different task must behave like a missing selection. */
function prepare({ taskId }: Parameters<ClientSession["prepare"]>[0]) {
  const settings = taskId === start.taskId ? Struct.omit(initial, ["command"]) : undefined;

  return Effect.succeed(settings);
}

/** Read the owner's identity after its host has been registered. */
function operatorId() {
  return owner.actorId;
}

/** Read the reviewer named by the launch settings. */
function approverId() {
  return initial.approverId;
}

/** Pair a host factory with the authenticated identity it represents. */
function bindSession(createHost: typeof operatorClient, actor: () => ClientSession["actorId"]) {
  /** Acquire an independent repository and authenticated host for one principal. */
  return Effect.fn(function* () {
    const { directory } = yield* temporary;

    initializeRepository(directory);

    const guided = yield* localHost(directory, createHost);

    return {
      ...owner,
      actorId: actor(),
      guided,
      allow: allowRequest,
      prepare,
    } satisfies ClientSession;
  });
}

/** Open a session for the operator who launched the run. */
export const operatorSession = bindSession(operatorClient, operatorId);

/** Open a session for the reviewer assigned to the plan. */
export const approverSession = bindSession(approverClient, approverId);

/** Keep the original role selection available to existing fixture consumers. */
export const session = Effect.fn(function* (approver = false) {
  const openSession = approver ? approverSession : operatorSession;

  return yield* openSession();
});

/** Keep the listener, bearer token and HTTP client inside the caller's scope. */
export const listen = Effect.fn(function* (binding: ClientSession) {
  const { settings } = yield* temporary;

  const server = yield* serveApi(settings).pipe(Effect.provide(localOperations(binding)));

  const api = yield* HttpApiClient.make(ClientApi, {
    baseUrl: server.origin,
    transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(server.token)),
  }).pipe(Effect.provide(FetchHttpClient.layer));

  return {
    server,
    ...api.operations,
  };
});

/** Install the command, operation and guided journals before opening an operator session. */
export const setup = Effect.gen(function* () {
  yield* migrate;

  // A launch is refused when its executor's store is missing.
  yield* migrateOperations;

  yield* migrateGuided;

  return yield* operatorSession();
});

/** State reported by PostgreSQL for writers blocked by this backend. */
type LockState = {
  /** True while an ungranted lock lists this transaction as a blocker. */
  waiting: boolean;
};

/** Require a row even when the expected state is an empty wait queue. */
function expectLockState(
  row:
    /** The current lock wait state returned by the query. */
    | LockState
    /** The lock query returned no result. */
    | undefined,
  waiting: boolean,
) {
  expect(row?.waiting).toBe(waiting);
}

/**
 * Hold the lock until a competing statement reaches the requested phase.
 * @param phase - Whether a writer should be waiting on this transaction or has left the queue.
 * @returns An effect that verifies the lock state after a bounded wait.
 */
export const waitForQuery = Effect.fn(function* (
  phase:
    /** Wait for contention with a concurrent writer. */
    | "blocked"
    /** Wait for the competing writer to leave the queue. */
    | "released",
) {
  const sql = yield* SqlClient.SqlClient;

  const blocked = phase === "blocked";

  /** Retry a missing observation instead of silently treating it as a release. */
  function waitingForChange([state]: readonly LockState[]) {
    return state?.waiting !== blocked;
  }

  // Releasing this transaction before observing the wait would mask interruption failures.
  const [row] = yield* sql<LockState>`select exists (
    select 1 from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))
  ) as waiting`.pipe(
    Effect.repeat({
      while: waitingForChange,
      schedule: Schedule.spaced(10),
      times: 200,
    }),
  );

  expectLockState(row, blocked);
});

/** Table whose insert the scenario holds open while access ends. */
export type HeldTable =
  /** Written before a release or a decision. */
  | "tessera_audit"
  /** Written last, after every grant check inside the transaction. */
  | "tessera_client_commands";

/**
 * Change state while one insert waits for this transaction, then commit and let it finish.
 * @param request - Request whose insert must reach the lock.
 * @param change - Change applied in this transaction only after the insert is waiting.
 * @param table - Table that receives the insert.
 * @returns An effect yielding the reply sent after the lock is released.
 */
export const changeDuringInsert = Effect.fn(function* <A, E, R, F, Q>(
  request: Effect.Effect<A, E, R>,
  change: Effect.Effect<unknown, F, Q>,
  table: HeldTable,
) {
  const sql = yield* SqlClient.SqlClient;

  /** Block inserts but keep reads available to the request. */
  function* holdInsert() {
    yield* sql`lock table ${sql(table)} in share mode`;

    const pending = yield* Effect.forkScoped(request);

    yield* waitForQuery("blocked");

    yield* change;

    return pending;
  }

  // Joining inside the transaction would wait on the lock held by this very client.
  const pending = yield* sql.withTransaction(Effect.gen(holdInsert));

  return yield* Fiber.join(pending);
});

/** Report the current grant and withdraw it permanently for just one client. */
export function sessionGrant() {
  let granted = true;

  /** Resolve the current session grant on every call. */
  function allow() {
    return granted;
  }

  /** Withdraw the grant without replacing the listener or its credential. */
  function revoke() {
    granted = false;
  }

  return {
    allow,
    revoke,
  };
}
