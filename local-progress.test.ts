import { Effect, Schema as S, type Scope, Stream, Struct } from "effect";
import { Sse } from "effect/encoding";
import { SqlClient, type SqlConnection } from "effect/sql";
import { expect, test } from "vitest";
import { bearer, status } from "./api/local-fixture.ts";
import type { LocalServer } from "./api/local-server.ts";
import { Start } from "./api/operations.ts";
import {
  answer,
  control,
  listen,
  approverSession,
  setup,
  start,
  waitForQuery,
} from "./local-api-fixture.ts";
import type { ClientSession } from "./local-api.ts";
import { startExecution } from "./state/postgres.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";
import { progressHead } from "./state/postgres-progress.ts";
import { allowTestStart } from "./state/start-fixture.ts";

const target = Struct.pick(start, ["projectId", "runId"]);

const path = "/v1/projects/PROJECT-a/runs/RUN-guided";

const events = path + "/events";

const snapshot = path + "/snapshot";

const first = "PROJECT-a:RUN-guided:1";
const second = "PROJECT-a:RUN-guided:2";

/**
 * Read progress with the fixture credential and a five-second default deadline.
 * @param server - The running local fixture.
 * @param route - The route relative to the fixture origin.
 * @param cursor - The last delivered event, omitted for a fresh read.
 * @param signal - The cancellation scope used instead of the default deadline.
 * @returns The HTTP response, leaving its body available to the caller.
 */
function get(server: LocalServer, route: string, cursor?: string, signal?: AbortSignal) {
  const headers = new Headers({
    authorization: bearer(server),
  });

  if (cursor !== undefined) {
    headers.set("Last-Event-ID", cursor);
  }

  return fetch(server.origin + route, {
    headers,
    signal: signal ?? AbortSignal.timeout(5000),
  });
}

/**
 * Delay a progress request until its scenario step.
 * @param server - Running local fixture.
 * @param route - Events or snapshot path.
 * @param cursor - Optional cursor for the events path.
 * @returns An effect yielding the unconsumed HTTP response.
 */
function requestProgress(server: LocalServer, route: string, cursor?: string) {
  /** Fetch the route when the scenario reaches this request. */
  function request() {
    return get(server, route, cursor);
  }

  return Effect.promise(request);
}

/**
 * Check the HTTP status before opening a stream or consuming a rejected response.
 * @param observed - Status returned by the progress route.
 * @param expected - Status required by the scenario.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectProgressStatus(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

/**
 * Read the complete rejection only after checking that the route refused the request.
 * @param response - Unconsumed response from the progress route.
 * @param expectedStatus - Error code required by the scenario.
 * @returns An effect that reads the body once, including an empty body.
 */
function readRejection(response: Response, expectedStatus: number) {
  // A mistakenly accepted SSE stream may never finish, so check the status before draining it.
  expectProgressStatus(response.status, expectedStatus);

  /** Resolve the complete response text. */
  function readBody() {
    return response.text();
  }

  return Effect.promise(readBody);
}

/** Validate the event stream and return a closable reader, failing without a body. */
function connection(response: Response, controller: AbortController) {
  expectProgressStatus(response.status, 200);

  /** The response identifies its content as a server-sent event stream. */
  function expectEventStreamType(observed: ReturnType<Headers["get"]>, expected: string) {
    expect(observed).toContain(expected);
  }

  expectEventStreamType(response.headers.get("content-type"), "text/event-stream");

  if (!response.body) {
    throw Error("Missing progress stream");
  }

  const reader = response.body.getReader();

  const decoder = new TextDecoder();

  const pending: Sse.Event[] = [];

  /** Queue only parsed events for subsequent stream reads. */
  function queueProgressEvents(message: Sse.AnyEvent) {
    if (message._tag === "Event") {
      pending.push(message);
    }
  }

  const parser = Sse.makeParser(queueProgressEvents);

  /** Return the next decoded event or undefined at stream end, propagating parsing errors. */
  async function next() {
    while (pending.length === 0) {
      const chunk = await reader.read();
      if (chunk.done) {
        return undefined;
      }

      const failure = parser.feed(
        decoder.decode(chunk.value, {
          stream: true,
        }),
      );
      if (failure) {
        throw failure;
      }
    }

    const message = pending.shift();
    if (!message) {
      throw Error("Missing frame");
    }

    return {
      event: message.event,
      id: message.id,
      data: JSON.parse(message.data),
    };
  }

  return {
    next: Effect.promise(next),
    /** Abort the request to close the progress stream. */
    close: () => controller.abort(),
  };
}

/** A decoded event, or undefined when the progress stream has ended. */
type ProgressFrame = Effect.Success<ReturnType<typeof connection>["next"]>;

/** Open a progress stream with an optional cursor, eight-second timeout, and automatic cleanup. */
const subscribe = Effect.fn(function* (server: LocalServer, cursor?: string) {
  const controller = yield* Effect.acquireRelease(
    Effect.sync(
      /** Create a fresh cancellation controller for the progress subscription. */
      function createSubscriptionController() {
        return new AbortController();
      },
    ),

    /** Arrange to abort the subscription when its scope closes. */
    function prepareSubscriptionCleanup(abort) {
      return Effect.sync(
        /** Abort the subscription through its cancellation controller. */
        function abortSubscription() {
          return abort.abort();
        },
      );
    },
  );

  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);

  const response = yield* Effect.promise(
    /** Fetch run events using the optional cursor and the subscription's cancellation signal. */
    function requestProgressStream() {
      return get(server, events, cursor, signal);
    },
  );

  return connection(response, controller);
});

/** Build a sequenced progress event using the original execution by default. */
function progress(sequence: number, kind: string, executionId: string = start.executionId) {
  return {
    id: `PROJECT-a:RUN-guided:${sequence}`,
    event: "progress",
    data: {
      ...target,
      schemaVersion: 1,
      sequence,
      executionId,
      kind,
    },
  };
}

/**
 * Compare the complete progress envelope and its ordered position.
 * @param observed - The single event consumed by the scenario, or undefined after disconnect.
 * @param expected - The execution event with its complete payload and cursor.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectProgress(observed: ProgressFrame, expected: ReturnType<typeof progress>) {
  expect(observed).toEqual(expected);
}

/**
 * Compare a replacement snapshot rather than just its latest sequence.
 * @param observed - The single event consumed by the scenario, or undefined after disconnect.
 * @param expected - The snapshot envelope, cursor and visible executions.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectSnapshotFrame(observed: ProgressFrame, expected: object) {
  expect(observed).toEqual(expected);
}

/**
 * Match stream readiness independently of optional metadata.
 * @param observed - The single event consumed by the scenario, or undefined after disconnect.
 * @param expected - The required readiness fields.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectReady(observed: ProgressFrame, expected: object) {
  expect(observed).toMatchObject(expected);
}

/**
 * Check that a revoked subscriber receives no further events.
 * @param observed - The single event consumed by the scenario, or undefined after disconnect.
 * @param expected - The end marker instead of protected data.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectStreamEnd(observed: ProgressFrame, expected: undefined) {
  expect(observed).toBe(expected);
}

/** Build the sequence 2 snapshot showing the original execution waiting. */
function waiting() {
  return {
    ...target,
    schemaVersion: 1,
    sequence: 2,
    cursor: second,
    executions: [
      {
        executionId: start.executionId,
        status: "waiting",
      },
    ],
  };
}

/** Start a guided run and return its session, API, ticket, and cancellation request. */
const startRun = Effect.gen(function* () {
  const binding = yield* setup;

  const api = yield* listen(binding);

  const { ticket } = yield* api.start({
    payload: start,
  });

  return {
    binding,
    api,
    ticket,
    cancel: control(ticket, "cancel"),
  };
});

/** Verify cancellation replay across subscription setup and ordered execution starts after a cancellation retry. */
const verifyAttachment = Effect.gen(function* () {
  const { api, binding, cancel } = yield* startRun;

  const view = yield* api.snapshot({
    params: target,
  });

  /** The initial snapshot shows only the original execution waiting at sequence 2. */
  function expectWaitingSnapshot(observed: typeof view, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectWaitingSnapshot(view, waiting());

  // Commit after reading the snapshot but before opening the HTTP stream.
  const result = yield* api.control({
    payload: cancel,
  });

  const replay = yield* subscribe(api.server, view.cursor);

  expectProgress(yield* replay.next, progress(3, "ExecutionCancelled"));

  replay.close();

  const resumed = yield* subscribe(api.server, "PROJECT-a:RUN-guided:3");

  expectReady(yield* resumed.next, {
    event: "ready",
  });

  /** Retrying cancellation returns the original command's response. */
  function expectSameCancellationReply(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectSameCancellationReply(
    yield* api.control({
      payload: cancel,
    }),
    result,
  );

  // A run has one guided workflow but can include other journal executions.
  yield* startExecution(anotherStart(3), binding.guided.authorize);

  yield* startExecution(anotherStart(4), binding.guided.authorize);

  expectProgress(yield* resumed.next, progress(4, "ExecutionStarted", "EXEC-3"));

  expectProgress(yield* resumed.next, progress(5, "ExecutionStarted", "EXEC-4"));
});

/** Derive request and execution identifiers from the expected version, rejecting invalid start requests. */
function anotherStart(expectedVersion: number) {
  return S.decodeUnknownSync(Start)({
    ...start,
    requestId: `REQUEST-${expectedVersion}`,
    executionId: `EXEC-${expectedVersion}`,
    expectedVersion,
  });
}

/** Check event replay before asking for the same run's snapshot without a cursor. */
function restrictedProgress(cursor: string) {
  return [
    [events, cursor],
    [snapshot, undefined],
  ] as const;
}

/** A failed progress request must not disclose events or a snapshot. */
type ProgressRejection = {
  /** HTTP error code before the body is consumed. */
  status: number;
  /** Complete response text visible to the caller. */
  body: string;
};

const forbiddenProgress = {
  status: 403,
  body: "",
};

/**
 * Detect disclosure through the body of a rejected request.
 * @param observed - The entire response body.
 * @param expected - The public text, normally empty.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectRejectionBody(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/**
 * Try to replay progress and then fetch the current snapshot with the same credentials.
 * @param server - Local session whose access is under test.
 * @param cursor - Last event seen by the caller.
 * @param expected - Rejection required on both routes.
 * @returns A generator that checks each response before making the next request.
 */
function* readRestrictedProgress(server: LocalServer, cursor: string, expected: ProgressRejection) {
  for (const [route, lastEvent] of restrictedProgress(cursor)) {
    const response = yield* requestProgress(server, route, lastEvent);

    const body = yield* readRejection(response, expected.status);

    expectRejectionBody(body, expected.body);
  }
}

/** Verify cursor isolation, project restrictions, missing run audits, authentication, and local snapshot access. */
const verifyIsolation = Effect.gen(function* () {
  const { api } = yield* startRun;

  const other = S.decodeUnknownSync(Start)({
    ...start,
    runId: "RUN-other",
    requestId: "REQUEST-other",
  });

  yield* api.start({
    payload: other,
  });

  const elsewhere = yield* api.snapshot({
    params: Struct.pick(other, ["projectId", "runId"]),
  });

  /** The other run also reaches sequence 2. */
  function expectMatchingRunSequence(observed: number, expected: number) {
    expect(observed).toBe(expected);
  }

  expectMatchingRunSequence(elsewhere.sequence, 2);

  for (const cursor of [
    elsewhere.cursor,
    "PROJECT-b:RUN-guided:2",
    first + "x",
    "2",
    second + "0",
  ]) {
    const rejected = yield* requestProgress(api.server, events, cursor);

    const rejectedBody = yield* readRejection(rejected, 400);

    expectRejectionBody(rejectedBody, "");
  }

  const foreign = yield* requestProgress(api.server, events.replace("PROJECT-a", "PROJECT-b"));

  const foreignBody = yield* readRejection(foreign, 403);

  expectRejectionBody(foreignBody, "");

  const missing = yield* requestProgress(api.server, snapshot.replace("RUN-guided", "RUN-missing"));

  const missingBody = yield* readRejection(missing, 404);

  expectRejectionBody(missingBody, "");

  const sql = yield* SqlClient.SqlClient;

  const reads = yield* sql`select result from tessera_audit
    where action='read.progress' and target='RUN-missing'`;

  /** The audit records exactly one allowed progress read for the missing run. */
  function expectAllowedMissingRunRead(observed: readonly SqlConnection.Row[], expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectAllowedMissingRunRead(reads, [
    {
      result: "allowed",
    },
  ]);

  /** The events endpoint returns HTTP 401 without authorization. */
  function expectUnauthenticatedStreamRejection(observed: number, expected: number) {
    expect(observed).toBe(expected);
  }

  expectUnauthenticatedStreamRejection(
    yield* status(api.server, {
      target: events,
      authorization: "",
    }),
    401,
  );

  /** The snapshot endpoint returns HTTP 200 over interprocess communication. */
  function expectLocalSnapshotAccess(observed: number, expected: number) {
    expect(observed).toBe(expected);
  }

  expectLocalSnapshotAccess(
    yield* status(api.server, {
      target: snapshot,
      transport: "ipc",
    }),
    200,
  );
});

/** Disconnect during a blocked progress read and wait for the query to clear. */
const disconnectDuringRead = Effect.fn(function* (close: () => void) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql.withTransaction(
    Effect.gen(
      /** Lock the runs table, disconnect during a blocked read, and await the query's release. */
      function* blockRunRead() {
        yield* sql`lock table tessera_runs in access exclusive mode`;

        yield* waitForQuery("blocked");

        close();

        yield* waitForQuery("released");
      },
    ),
  );
});

/** Verify that disconnecting preserves the execution and reconnecting replays approval events in order. */
const verifyDisconnect = Effect.gen(function* () {
  const { api, ticket } = yield* startRun;

  const stream = yield* subscribe(api.server);

  expectSnapshotFrame(yield* stream.next, {
    event: "snapshot",
    id: second,
    data: waiting(),
  });

  yield* disconnectDuringRead(stream.close);

  const lead = yield* listen(yield* approverSession());

  yield* lead.decide({
    payload: answer(ticket, "approve"),
  });

  const resumed = yield* subscribe(api.server, first);

  expectProgress(yield* resumed.next, progress(2, "ApprovalRequested"));

  expectProgress(yield* resumed.next, progress(3, "ApprovalGranted"));

  const view = yield* api.snapshot({
    params: target,
  });

  /** The snapshot reaches sequence 3 after approval. */
  function expectApprovedSequence(observed: number, expected: number) {
    expect(observed).toBe(expected);
  }

  expectApprovedSequence(view.sequence, 3);

  /** The snapshot lists only the original execution and marks it approved. */
  function expectOnlyOriginalApproved(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectOnlyOriginalApproved(view.executions, [
    {
      executionId: start.executionId,
      status: "approved",
    },
  ]);
});

/** Make the lead's progress audit at sequence 2 acquire an advisory lock. */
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

/** Verify that revocation blocks queued and live events until the observer regains access. */
const verifyRevocation = Effect.gen(function* () {
  const { api, cancel } = yield* startRun;

  const lead = yield* approverSession();

  let granted = true;

  const observer = yield* listen({
    ...lead,
    guided: {
      ...lead.guided,
      /** Return the lead's current permission to read progress. */
      allow: () => granted,
    },
  });

  const healthy = yield* subscribe(api.server, second);

  expectReady(yield* healthy.next, {
    event: "ready",
  });

  yield* blockSecondRelease;

  const sql = yield* SqlClient.SqlClient;

  const interrupted = yield* sql.withTransaction(
    Effect.gen(
      /** Revoke access and cancel execution while the second event's audit waits for a lock. */
      function* revokeDuringAudit() {
        yield* sql`select pg_advisory_xact_lock(3838)`;

        const stream = yield* subscribe(observer.server, "PROJECT-a:RUN-guided:0");

        expectProgress(yield* stream.next, progress(1, "ExecutionStarted"));

        // The next event has been read and its grant audit is waiting to commit.
        yield* waitForQuery("blocked");

        granted = false;

        yield* api.control({
          payload: cancel,
        });

        return stream;
      },
    ),
  );

  expectStreamEnd(yield* interrupted.next, undefined);

  expectProgress(yield* healthy.next, progress(3, "ExecutionCancelled"));

  yield* readRestrictedProgress(observer.server, first, forbiddenProgress);

  const denials = yield* sql`select target,reason from tessera_audit
    where actor_id='ACTOR-lead' and action='read.progress' and result='denied'`;

  /** The audit records three forbidden reads for the lead and redacts all targets. */
  function expectRedactedDenials(observed: readonly SqlConnection.Row[], expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectRedactedDenials(
    denials,
    Array(3).fill({
      target: "redacted",
      reason: "forbidden",
    }),
  );

  granted = true;

  const resumed = yield* subscribe(observer.server, first);

  expectProgress(yield* resumed.next, progress(2, "ApprovalRequested"));

  expectProgress(yield* resumed.next, progress(3, "ExecutionCancelled"));
});

/** Verify that one hidden execution blocks the observer's access to all run progress. */
const verifyMembership = Effect.gen(function* () {
  const { api, binding } = yield* startRun;

  /** A status check may disclose only the execution that started the run. */
  function visibleToObserver(resource: Parameters<ClientSession["allow"]>[0]) {
    return resource.operation !== "status" || resource.input.executionId === start.executionId;
  }

  const observer = yield* listen({
    ...binding,
    allow: visibleToObserver,
  });

  const stream = yield* subscribe(observer.server, second);

  expectReady(yield* stream.next, {
    event: "ready",
  });

  yield* startExecution(anotherStart(2), binding.guided.authorize);

  expectStreamEnd(yield* stream.next, undefined);

  yield* readRestrictedProgress(observer.server, first, forbiddenProgress);

  const authorized = yield* api.events({
    params: target,
    headers: {
      "last-event-id": second,
    },
  });

  const [change] = yield* Stream.runCollect(Stream.take(authorized, 1));

  /** The authorized subscriber receives the start of EXEC-2 at sequence 3. */
  function expectAuthorizedExecutionStart(
    observed: unknown,
    expected: ReturnType<typeof progress>,
  ) {
    expect(observed).toEqual(expected);
  }

  expectAuthorizedExecutionStart(change, progress(3, "ExecutionStarted", "EXEC-2"));
});

/** Verify idle stream closure and HTTP 503 on reconnect when policy verification fails. */
const verifyIdleRevocation = Effect.gen(function* () {
  const { api, binding } = yield* startRun;

  let valid = true;

  const observer = yield* listen({
    ...binding,

    /** Grant access while verification succeeds and throw an error otherwise. */
    allow: () => {
      if (!valid) {
        throw Error("unverified");
      }

      return true;
    },
  });

  const stream = yield* subscribe(observer.server, second);

  expectReady(yield* stream.next, {
    event: "ready",
  });

  valid = false;

  expectStreamEnd(yield* stream.next, undefined);

  const unverified = yield* requestProgress(observer.server, events, first);

  const unverifiedBody = yield* readRejection(unverified, 503);

  expectRejectionBody(unverifiedBody, "");

  /** The original caller still receives the waiting snapshot at sequence 2. */
  function expectUnaffectedWaitingSnapshot(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectUnaffectedWaitingSnapshot(
    yield* api.snapshot({
      params: target,
    }),
    waiting(),
  );
});

/** Verify that a snapshot replaces missing replay data and live delivery resumes. */
const verifyGap = Effect.gen(function* () {
  const { api, cancel } = yield* startRun;

  const sql = yield* SqlClient.SqlClient;

  // A journal entry without its publication record cannot be replayed.
  yield* sql`delete from tessera_outbox where event_id in
    (select event_id from tessera_journal where sequence=2)`;

  const stream = yield* subscribe(api.server, first);

  expectSnapshotFrame(yield* stream.next, {
    event: "snapshot",
    id: second,
    data: waiting(),
  });

  yield* api.control({
    payload: cancel,
  });

  expectProgress(yield* stream.next, progress(3, "ExecutionCancelled"));
});

/** Commit 33 execution starts in one transaction so readers see them together. */
const publishBurst = Effect.fn(function* (authorize: ClientSession["guided"]["authorize"]) {
  const sql = yield* SqlClient.SqlClient;

  // Make all 33 facts visible at once, regardless of the reader's polling interval.
  yield* sql.withTransaction(
    Effect.gen(
      /** Start 33 executions using expected versions 2 through 34 and the supplied authorization. */
      function* startConsecutiveExecutions() {
        for (let i = 2; i < 35; i++) {
          yield* startExecution(anotherStart(i), authorize);
        }
      },
    ),
  );
});

/** Pair each burst sequence with the execution started from its preceding version. */
function burstStart(sequence: number) {
  return progress(sequence, "ExecutionStarted", `EXEC-${sequence - 1}`);
}

/** Verify live delivery of all 33 execution starts from a single transaction. */
const verifyLiveBurst = Effect.gen(function* () {
  const { api, binding } = yield* startRun;

  const stream = yield* subscribe(api.server, second);

  expectReady(yield* stream.next, {
    event: "ready",
  });

  yield* publishBurst(binding.guided.authorize);

  for (let sequence = 3; sequence <= 35; sequence++) {
    const frame = yield* stream.next;

    expectProgress(frame, burstStart(sequence));
  }
});

/** Verify expired cursor recovery, access restrictions, and ordered replay of 32 retained events. */
const verifyWindow = Effect.gen(function* () {
  const { api, binding } = yield* startRun;

  yield* publishBurst(binding.guided.authorize);

  const expired = yield* subscribe(api.server, second);

  const fresh = yield* api.snapshot({
    params: target,
  });

  /** The fresh snapshot reaches sequence 35 after the batch. */
  function expectPostBurstSequence(observed: number, expected: number) {
    expect(observed).toBe(expected);
  }

  expectPostBurstSequence(fresh.sequence, 35);

  /** The fresh snapshot lists exactly 34 executions. */
  function expectPostBurstExecutionCount(observed: unknown, expected: number) {
    expect(observed).toHaveLength(expected);
  }

  expectPostBurstExecutionCount(fresh.executions, 34);

  expectSnapshotFrame(yield* expired.next, {
    event: "snapshot",
    id: "PROJECT-a:RUN-guided:35",
    data: fresh,
  });

  expired.close();

  const denied = yield* listen({
    ...binding,
    /** Deny every access request regardless of the resource. */
    allow: () => false,
  });

  yield* readRestrictedProgress(denied.server, second, forbiddenProgress);

  const replay = yield* subscribe(api.server, "PROJECT-a:RUN-guided:3");

  for (let sequence = 4; sequence <= 35; sequence++) {
    const frame = yield* replay.next;

    expectProgress(frame, burstStart(sequence));
  }
});

/** Address a run by its decoded identity, keeping the fixture's value for each omitted part. */
function addressRun(identity: Partial<Record<keyof typeof target, string>>) {
  const command = S.decodeUnknownSync(Start)({
    ...start,
    ...identity,
  });

  return Struct.pick(command, ["projectId", "runId"]);
}

const foreignRuns = [
  {
    name: "another run in the project",
    elsewhere: addressRun({
      runId: "RUN-elsewhere",
    }),
  },
  {
    name: "the same run ID in another project",
    elsewhere: addressRun({
      projectId: "PROJECT-elsewhere",
    }),
  },
];

const absentRun = addressRun({
  runId: "RUN-absent",
});

/** Commit the first execution of a run without opening a guided session. */
function startFirst(run: typeof target, requestId = start.requestId) {
  const command = {
    ...anotherStart(0),
    ...run,
    requestId,
  };

  return startExecution(command, allowTestStart);
}

/** One actor's request keys are shared by all runs of a project. */
const foreignRequest = anotherStart(1).requestId;

/** Offer a foreign snapshot at the selected run's sequence and require the selected run's own view. */
const verifyHeadIdentity = Effect.fn(function* (elsewhere: typeof target) {
  yield* setup;

  yield* startFirst(target);

  yield* startFirst(elsewhere, foreignRequest);

  const foreign = yield* progressHead(elsewhere);

  const uncached = yield* progressHead(target);

  expectSharedSequence(foreign, uncached);

  const observed = yield* progressHead(target, foreign);

  expectSelectedRun(observed, uncached);

  const missing = yield* progressHead(absentRun, foreign);

  expectNoSnapshot(missing);
});

/** Snapshot returned by storage, or undefined when the run does not exist. */
type Head = Effect.Success<ReturnType<typeof progressHead>>;

/** Without equal sequences the foreign snapshot could never be mistaken for this run. */
function expectSharedSequence(foreign: Head, selected: Head) {
  expect([foreign?.sequence, selected?.sequence]).toEqual([1, 1]);

  expect(foreign?.cursor).not.toBe(selected?.cursor);
}

/** Compare the whole view, including its cursor and executions. */
function expectSelectedRun(observed: Head, uncached: Head) {
  expect(observed).toEqual(uncached);
}

/** An absent run must not borrow the snapshot supplied by its caller. */
function expectNoSnapshot(observed: Head) {
  expect(observed).toBeUndefined();
}

/** Reuse one run's snapshot until another execution advances its sequence. */
const verifyHeadReuse = Effect.gen(function* () {
  yield* setup;

  yield* startFirst(target);

  const initial = yield* progressHead(target);

  const unchanged = yield* progressHead(target, initial);

  expectReusedSnapshot(unchanged, initial);

  yield* startExecution(anotherStart(1), allowTestStart);

  const advanced = yield* progressHead(target, initial);

  const uncached = yield* progressHead(target);

  expectSelectedRun(advanced, uncached);

  expectAdvancedExecutions(advanced);
});

/** Require the same object, so an unchanged run costs no new projection. */
function expectReusedSnapshot(observed: Head, previous: Head) {
  expect(previous).toBeDefined();

  expect(observed).toBe(previous);
}

/** The new view lists both executions at the second sequence. */
function expectAdvancedExecutions(observed: Head) {
  expect(observed).toMatchObject({
    sequence: 2,
    executions: [
      {
        executionId: "EXEC-0",
      },
      {
        executionId: "EXEC-1",
      },
    ],
  });
}

postgresSuite(
  "Stored progress snapshots",
  /** Storage reuses a snapshot only for the run and sequence that produced it. */
  function selectStoredProgress({ database }) {
    test.each(foreignRuns)(
      "ignore a snapshot from $name at the same sequence",
      /** Bind the foreign run to this test's database. */
      function selectOwnSnapshot({ elsewhere }) {
        return database().runPromise(Effect.scoped(verifyHeadIdentity(elsewhere)));
      },
    );

    test(
      "reuse an unchanged snapshot and project the run again after it advances",
      /** Reuse ends as soon as the run commits another execution. */
      function refreshAdvancedSnapshot() {
        return database().runPromise(Effect.scoped(verifyHeadReuse));
      },
    );
  },
);

postgresSuite(
  "Run progress over SSE",
  /** Run progress streams enforce access, replay retained events, and replace gaps with snapshots. */
  function streamRunProgress({ database }) {
    /** Run the test against PostgreSQL and release scoped resources when it finishes. */
    function run<E>(
      program: Effect.Effect<
        void,
        E,
        /** The database supplies a SQL client for the test program. */
        | SqlClient.SqlClient
        /** The test runner supplies a scope for automatic resource cleanup. */
        | Scope.Scope
      >,
    ) {
      return database().runPromise(Effect.scoped(program));
    }

    test(
      "catch a commit between snapshot and attachment and ignore a retried command on reconnect",
      /** The stream replays the cancellation between snapshot and subscription exactly once despite a retry. */
      function replayInterveningCancellation() {
        return run(verifyAttachment);
      },
    );

    test(
      "reject a different run at the same sequence, foreign projects and invalid cursors",
      /** The server rejects foreign projects, invalid cursors, and other runs' cursors at matching sequences. */
      function rejectForeignProgressCursors() {
        return run(verifyIsolation);
      },
    );

    test(
      "disconnect without cancelling the execution and recover in journal order",
      /** Disconnecting preserves the execution, and reconnecting replays approval events in journal order. */
      function resumeAfterDisconnect() {
        return run(verifyDisconnect);
      },
    );

    test(
      "discard a queued event and live arrivals when access expires during its audit",
      /** Revocation during auditing blocks both the queued event and subsequent live updates. */
      function revokeDuringProgressAudit() {
        return run(verifyRevocation);
      },
    );

    test(
      "withhold the run when a newly committed execution is hidden",
      /** A hidden new execution blocks access to the entire run's progress. */
      function withholdPartiallyVisibleRun() {
        return run(verifyMembership);
      },
    );

    test(
      "close an idle subscription if the policy cannot be verified",
      /** An idle subscription closes when the server cannot verify access. */
      function closeUnverifiedIdleStream() {
        return run(verifyIdleRevocation);
      },
    );

    test(
      "replace a gap with an authorized snapshot and continue after its cursor",
      /** The stream replaces missing history with an authorized snapshot and resumes after its cursor. */
      function bridgeReplayGap() {
        return run(verifyGap);
      },
    );

    // Each burst writes 33 executions and audits each released position against real PostgreSQL.
    test(
      "deliver every live event in a single commit larger than the replay window",
      {
        timeout: 15000,
      },

      /** Live subscribers receive all 33 starts even though the replay window holds 32. */
      function deliverOversizedLiveBatch() {
        return run(verifyLiveBurst);
      },
    );

    test(
      "refresh an expired cursor and replay the full retained window in order",
      {
        timeout: 15000,
      },

      /** An expired cursor triggers a snapshot; the boundary cursor replays 32 events in order. */
      function refreshExpiredCursor() {
        return run(verifyWindow);
      },
    );
  },
);
