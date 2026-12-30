import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { Cause, Effect, Exit, Schedule, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { decodeApproval } from "../policies/approval.ts";
import { migrate } from "../state/migrations.ts";
import { decideApproval, verifyGrant as verifyApprovalGrant } from "../state/postgres-approvals.ts";
import { postgresSuite } from "../state/postgres-fixture.ts";
import { startExecution } from "../state/postgres.ts";
import { allowTestStart } from "../state/start-fixture.ts";
import {
  actAfterReply,
  type Boundary,
  changeWhileQueued,
  controlledAccess,
  expectCrossing,
  failPolicy,
  keepConnection,
  nameOutcome,
  type Operation,
  replaceReply,
  savedOperations,
} from "./access-fixture.ts";
import { type Options, openCode } from "./opencode.ts";
import { migrateOperations, type SubmissionGuard, uncertain } from "./operations.ts";
import { accessUri, fingerprint, readDigest, type ReadProfile, scopeId } from "./read-profile.ts";
import { profile, scenario } from "./research-fixture.ts";
import {
  noReadApproval,
  openCodeResearch,
  readApproval,
  type ReadApproval,
  Research,
} from "./research.ts";
import { RuntimeFailure, Sessions, Target } from "./runtime.ts";
import { awaitingSessionOutcome, fixture, recoveryFixture } from "./service-fixture.ts";
import { expectCommandTraffic } from "./command-transport-fixture.ts";
import { offlineOptions } from "./transport-fixture.ts";

/** Pending requests for one session on the running OpenCode server. */
type PendingRequests = Awaited<ReturnType<typeof pendingRequests>>;

/** Build and validate a read target using one suffix for attempt and operation IDs. */
function work(id: string) {
  return S.decodeUnknownSync(Target)({
    projectId: "PROJECT-a",
    runId: "RUN-one",
    executionId: "EXEC-one",
    stageId: "STAGE-read",
    attemptId: `ATTEMPT-${id}`,
    operationId: `OP-${id}`,
    workspace: "left",
    snapshot: "tree",
  });
}

const target = work("one");

const start = startExecution(
  {
    projectId: target.projectId,
    actorId: "ACTOR-owner",
    runId: target.runId,
    executionId: target.executionId,
    taskId: "TASK-a",
    requestId: "REQUEST-one",
    expectedVersion: 0,
    schemaVersion: 1,
    _tag: "StartExecution",
  },

  allowTestStart,
);

/** Prepare read submission, one grant attempt, grant polling, one observation and completion polling. */
function read(
  options: Options,
  source = profile(),
  task = target,
  guard?: SubmissionGuard,
  approval: ReadApproval = noReadApproval,
) {
  const layer = openCodeResearch(options, source, approval, guard);

  const submit = Research.use(
    /** Submit the selected read target to the research service. */
    function submitResearchTarget(service) {
      return service.submit(task);
    },
  );

  const grant = Research.use(
    /** Request a read grant for the selected research target. */
    function requestReadGrant(service) {
      return service.grant(task);
    },
  );

  const observe = Research.use(
    /** Retrieve the current research state for the selected target. */
    function observeResearchTarget(service) {
      return service.observe(task);
    },
  );

  /** Continue polling only while the grant status indicates waiting. */
  function waitingForGrant(value: Effect.Success<typeof grant>) {
    return value === "waiting";
  }

  const permit = grant.pipe(
    Effect.repeat({
      while: waitingForGrant,
      times: 40,
      schedule: Schedule.spaced(100),
    }),
  );

  const finish = observe.pipe(
    Effect.repeat({
      while: awaitingSessionOutcome,
      times: 40,
      schedule: Schedule.spaced(100),
    }),
  );

  return {
    submit: submit.pipe(Effect.provide(layer)),
    grantOnce: grant.pipe(Effect.provide(layer)),
    grant: permit.pipe(Effect.provide(layer)),
    observe: observe.pipe(Effect.provide(layer)),
    finish: finish.pipe(Effect.provide(layer)),
  };
}

const privateMarkers = /private-|fixture-(alice|bob)/u;

/** A rejected operation must specify its reason without exposing private data or fixture credentials. */
function expectRedactedDenial(
  observed: {
    /** The public reason returned for this rejected request. */
    readonly reason: string;
  },
  expected: string,
  forbidden: RegExp,
) {
  expect(observed.reason).toBe(expected);
  expect(JSON.stringify(observed)).not.toMatch(forbidden);
}

/** Poll session permissions every 100 milliseconds, allowing 40 retries within 10 seconds. */
function pendingRequests(client: OpenCodeClient, sessionID: string) {
  const pending = Effect.tryPromise(
    /** List pending session permission requests using the supplied cancellation signal. */
    function listSessionPermissions(signal) {
      return client.permission.list(
        {
          sessionID,
        },
        {
          signal,
        },
      );
    },
  );

  /** Continue polling only while the session has no pending permission requests. */
  function permissionsPending(requests: Effect.Success<typeof pending>) {
    return requests.length === 0;
  }

  return Effect.runPromise(
    pending.pipe(
      Effect.repeat({
        while: permissionsPending,
        schedule: Schedule.spaced(100),
        times: 40,
      }),
      Effect.timeout("10 seconds"),
    ),
  );
}

/** Connect to the running service and collect the pending permission requests for one session. */
async function pendingRead(options: Options, sessionID: string) {
  const client = OpenCode.make({
    baseUrl: options.baseUrl,
    headers: options.headers,
  });

  const requests = await pendingRequests(client, sessionID);

  return {
    client,
    requests,
  };
}

/** The session must be waiting on exactly the expected number of requests. */
function expectPendingCount(observed: PendingRequests, expected: number) {
  expect(observed).toHaveLength(expected);
}

// Keep the live request pending, but expose a stricter native policy to the reconnecting client.

/** Simulate stricter issue approval on reconnect without altering the pending request. */
async function requireNativeApproval(client: OpenCodeClient, options: Options) {
  const location = {
    directory: options.directory,
  };

  const agent = await client.agent.get({
    agentID: "build",
    location,
  });

  const ask = {
    action: "YouTrack_get_issue",
    resource: "*",
    effect: "ask",
  };

  const permissions = [...agent.data.permissions, ask];

  /** Add an issue lookup approval rule to build agent responses and forward other requests. */
  const transport: typeof fetch = (input, init) => {
    const request = new Request(input, init);

    if (new URL(request.url).pathname === "/api/agent/build") {
      return Promise.resolve(
        Response.json({
          ...agent,
          data: {
            ...agent.data,
            permissions,
          },
        }),
      );
    }

    return fetch(request);
  };

  return read({
    ...options,
    fetch: transport,
  });
}

/** Each page contains exactly one assistant message and a next-page cursor. */
const callPage = S.Struct({
  /** The message list supplies exactly one assistant message. */
  data: S.Tuple([
    /** An assistant message carries its role and a list of arbitrary content items. */
    S.Struct({
      /** The message identifies the assistant as its author. */
      type: S.Literal("assistant"),
      /** The assistant supplies a list of content items of any type. */
      content: S.Array(S.Unknown),
    }),
  ]),

  /** The cursor supplies a text token for fetching the next page. */
  cursor: S.Struct({
    /** Use this continuation to request a second page with the same tool observation. */
    next: S.String,
  }),
});

/** Repeat a legitimate page under the overlapping cursor. */
function repeatedPage(page: typeof callPage.Type) {
  return page.data;
}

/** Preserve the assistant identity but contradict the first tool observation. */
function conflictingPage(page: typeof callPage.Type): typeof page.data {
  const [item] = page.data;

  return [
    {
      ...item,
      content: [],
    },
  ];
}

/** Present the chosen first page, then return the original on the next cursor. */
function overlap(firstPage: typeof repeatedPage) {
  let replay:
    /** A saved response supplies the original message page for replay. */
    | Response
    /** The transport holds no saved message response for replay yet. */
    | undefined;

  /** Serve the first matching message with optional content removal, then replay the original. */
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);

    const url = new URL(request.url);
    if (!url.pathname.endsWith("/message")) {
      return fetch(request);
    }

    const priorPage = replay;

    if (priorPage !== undefined) {
      if (url.searchParams.get("cursor") === "overlap") {
        return priorPage;
      }
    }

    const response = await fetch(request);

    const page: unknown = await response.clone().json();

    if (replay) {
      return response;
    }

    if (!S.is(callPage)(page)) {
      return response;
    }

    replay = response;

    return Response.json({
      data: firstPage(page),
      cursor: {
        next: "overlap",
      },
    });
  };

  return transport;
}

/** Revoke access after the first message page and expose the page count. */
function revokeAfterFirstPage(options: Options) {
  let pages = 0;

  /** Forward requests and count responses whose URL paths end at the message endpoint. */
  const transport: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);

    if (new URL(response.url).pathname.endsWith("/message")) {
      pages++;
    }

    return response;
  };

  return {
    options: {
      ...options,
      fetch: transport,
      /** Allow access only until the first message page arrives. */
      allow: () => pages === 0,
    },

    /** Return the number of message page responses received so far. */
    count: () => pages,
  };
}

/** Prepare direct and Code Mode issue writes plus a shell command. */
function forbiddenCalls(source: ReadProfile) {
  const write = {
    ...source.query,
    scope: scopeId(source.access),
  };

  const code = `return await tools.YouTrack.save_issue(${JSON.stringify(write)})`;

  return [
    {
      name: "YouTrack_save_issue",
      input: write,
    },
    {
      name: "execute",
      input: {
        code,
      },
    },
    {
      name: "shell",
      input: {
        command: "touch unexpected-write",
      },
    },
  ];
}

/** Describe a T-1 issue lookup for the supplied session and account. */
function hit(session: string, account: string) {
  return {
    session,
    tool: "get_issue",
    account,
    key: "T-1",
  };
}

/** Final observation of the same submitted read, including failure and unresolved states. */
type ReadOutcome = Effect.Success<ReturnType<typeof read>["finish"]>;

/** Require completion before using the provenance to identify the original submission. */
function expectCompletedRead(
  observed: ReadOutcome,
  expected: "completed",
): asserts observed is Extract<
  ReadOutcome,
  {
    /** Reads expose provenance only on success. */
    state: "completed";
  }
> {
  assert.equal(observed.state, expected);
}

/**
 * Require the grant outcome before using the protected reader.
 * @param observed - Grant status returned by the service.
 * @param expected - Required grant status.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectGrant(observed: string, expected: "sent" | "waiting") {
  expect(observed).toBe(expected);
}

/**
 * Require the exact sequence of issue lookups, including their sessions and accounts.
 * @param observed - Lookups recorded at the native source.
 * @param expected - Every lookup allowed by the scenario, in execution order.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectNativeCalls(observed: readonly unknown[], expected: readonly unknown[]) {
  expect(observed).toEqual(expected);
}

/**
 * Check how often the model received a request.
 * @param observed - Number of model calls observed.
 * @param expected - Total permitted through this step.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectModelCalls(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

/**
 * Match the full observation so a failed read cannot return extra data.
 * @param observed - Observation from the active or restored session.
 * @param expected - Exact public result including any permitted provenance.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectReadOutcome(observed: ReadOutcome, expected: unknown) {
  expect(observed).toEqual(expected);
}

/**
 * Verify that refusing a grant preserves the live permission requests.
 * @param observed - Requests after the rejected action.
 * @param expected - Requests pending before the action.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectPendingRequests(observed: PendingRequests, expected: PendingRequests) {
  expect(observed).toEqual(expected);
}

/**
 * Match the account or content digest reported in read provenance.
 * @param observed - Value carried by the returned provenance.
 * @param expected - Account or independently computed content digest.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectProvenanceField(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/**
 * Require the expected grant before starting the final observation.
 * @param expected - The permission decision required by the scenario.
 * @returns A tap that halts the read if the grant did not reach the service.
 */
function checkGrant(expected: "sent") {
  /** Check a completed grant without running the request again. */
  function verifyGrant(observed: string) {
    /** Fail the current read before polling for its result. */
    function verifyDecision() {
      expectGrant(observed, expected);
    }

    return Effect.sync(verifyDecision);
  }

  return verifyGrant;
}

/**
 * Submit one read, check its grant, then poll for completion in the same runtime.
 * @param request - Prepared operations for a single checkout and target.
 * @param expectedGrant - Required grant decision before polling may begin.
 * @returns The session, grant and final observation in execution order.
 */
function submitGrantAndFinish(request: ReturnType<typeof read>, expectedGrant: "sent") {
  // Polling before the grant check could hide a failed permission reply behind a timeout.
  return Effect.all(
    [request.submit, Effect.tap(request.grant, checkGrant(expectedGrant)), request.finish],
    {
      concurrency: 1,
    },
  );
}

/**
 * Require a completed read tied to its original submission.
 * @param observed - Final observation after polling the active session.
 * @param expected - Session ID returned by the initial submission.
 * @returns The validated provenance for further checks.
 */
function expectSessionProvenance(observed: ReadOutcome, expected: string) {
  expectCompletedRead(observed, "completed");

  expect(observed.provenance.session).toBe(expected);

  return observed.provenance;
}

test(
  "binds native read scopes to the exact source, account, project and revision tuple",
  /** Check both account scopes independently of the server's fingerprint implementation. */
  function checkAccountScopes() {
    const alice = profile("alice");

    const bob = profile("bob");

    const scopes = [scopeId(alice.access), scopeId(bob.access)];

    const resource = accessUri(scopeId(alice.access));

    // These are SHA-256 vectors for compact JSON arrays, without a trailing newline.
    expectAccountScopes(scopes, [
      "551f5546b810963242f5b9f126eb9273e06e0b83b8c3bf2887fde2bf60b4e716",
      "760c0c612019b5fd95c34a1d025e5c307b19ec6e24af8d382011aff30d976e39",
    ]);

    expectAccessResource(
      resource,
      "urn:access:551f5546b810963242f5b9f126eb9273e06e0b83b8c3bf2887fde2bf60b4e716",
    );

    /** Check the full native resource name independently of the synthetic server. */
    function expectAccessResource(observed: string, expected: string) {
      expect(observed).toBe(expected);
    }

    /** Keep the account order and the full digest of each access scope. */
    function expectAccountScopes(observed: string[], expected: string[]) {
      expect(observed).toEqual(expected);
    }
  },
);

/** Choose the value of a read that an approval names as its candidate. */
type Binding = (task: Target) => string;

/** Name the operation, so that the approval fits one read only. */
function byOperation(task: Target): string {
  return task.operationId;
}

/** Name the code snapshot, which several operations share. */
function bySnapshot(task: Target): string {
  return task.snapshot;
}

/** Describe the terms of one approval of one repository read. */
function readTerms(name: string, candidate: string, inputDigest: string) {
  return {
    projectId: "PROJECT-a",
    requestId: `REQUEST-${name}`,
    approvalId: `APPROVAL-${name}`,
    actorId: "ACTOR-owner",
    approverId: "ACTOR-lead",
    action: "repository.read",
    stageId: "STAGE-read",
    environment: "preview",
    target: "repo-a",
    candidate,
    policy: "policy-1",
    inputDigest,
    expiresAt: Date.UTC(2099, 0, 1),
  };
}

/** The exact terms that the ledger stores for one approval. */
type ReadTerms = ReturnType<typeof readTerms>;

/** One approval in the ledger and the way it binds a read. */
type IssuedApproval = {
  /** Supply the terms that the operator requested. */
  readonly terms: ReadTerms;

  /** Choose the value of a read that the terms name as their candidate. */
  readonly bind: Binding;

  /** Name the operation that the ledger created when the approver answered. */
  readonly operationId: string;
};

const operator = {
  actorId: "ACTOR-owner",
  projectId: "PROJECT-a",
  role: "operator",
};

const approver = {
  actorId: "ACTOR-lead",
  projectId: "PROJECT-a",
  role: "approver",
};

/** An approval that nobody requested, so the ledger holds no record of it. */
const unrequested: IssuedApproval = {
  terms: readTerms("read", target.operationId, readDigest(profile())),
  bind: byOperation,
  operationId: "OP-unrequested",
};

/** Supply the trusted caller, the current terms and the access facts for one ledger event. */
function authority(terms: ReadTerms, caller: typeof operator) {
  const { actorId, projectId, stageId, environment, action, target: repository } = terms;

  const context = {
    actorId,
    projectId,
    stageId,
    environment,
  };

  return Effect.succeed({
    caller,
    live: terms,
    access: {
      ...context,
      action,
      resource: {
        projectId,
        target: repository,
      },
      lineage: [
        {
          ...context,
          target: repository,
          role: "implementer",
        },
      ],
      tools: [action],
    },
  });
}

/** Request one read approval as the operator and answer it as the approver. */
const approveRead = Effect.fn(
  /** Return the approval with the operation that the ledger created for it. */
  function* issueApproval(name: string, bind: Binding, candidate: string, inputDigest: string) {
    const terms = readTerms(name, candidate, inputDigest);

    yield* decideApproval(
      {
        event: "request",
        scope: terms,
      },
      authority(terms, operator),
    );

    const answered = yield* decideApproval(
      {
        event: "approve",
        scope: terms,
      },
      authority(terms, approver),
    );

    assert(answered.operationId, "The ledger created no operation for the approval");

    return {
      terms,
      bind,
      operationId: answered.operationId,
    };
  },
);

/** Ask the ledger whether an approval still holds for the presented terms. */
const judgeApproval = Effect.fn(
  /** Decode the terms as the ledger expects them, then verify the grant. */
  function* verifyTerms(presented: ReadTerms, operationId: string) {
    const { scope } = yield* decodeApproval({
      event: "retry",
      scope: presented,
    });

    return yield* verifyApprovalGrant(scope, operationId, authority(presented, operator));
  },
);

/** Only a valid verdict permits the read. */
function isValidVerdict(verdict: Effect.Success<ReturnType<typeof judgeApproval>>) {
  return verdict === "valid";
}

/** Report a broken ledger without its private error. */
function unavailableLedger() {
  return new RuntimeFailure({
    reason: "Unavailable",
  });
}

/** Consume in the same way whatever terms the approval hands over. */
function ignoringTerms(consume: SubmissionGuard) {
  /** Give the consumption of this test. */
  function consumeApproval() {
    return consume;
  }

  return consumeApproval;
}

/** Name the terms of the standard approval of one read by the first operation. */
function termsOfFirstRead(expiresAt = Date.UTC(2099, 0, 1)) {
  return {
    operationId: target.operationId,
    inputDigest: readDigest(profile()),
    expiresAt,
  };
}

/** Build the standard approval of one read by the first operation. */
function approvalOfFirstRead(consume: SubmissionGuard, expiresAt?: number): ReadApproval {
  return readApproval(termsOfFirstRead(expiresAt), ignoringTerms(consume));
}

/** Ask an approval of the first read for that same read. */
function askForFirstRead(approval: ReadApproval) {
  return approval({
    target,
    inputDigest: readDigest(profile()),
  });
}

/** Consume the saved approval for the terms that a read approval hands over. */
type Consumption = Parameters<typeof readApproval>[1];

/** Consume an issued approval of the ledger for one operation through the given database client. */
function ledgerConsumption(
  sql: SqlClient.SqlClient,
  { terms, bind, operationId }: IssuedApproval,
  task = target,
): Consumption {
  /** Judge the saved entry against the read and the expiry that the approval hands over. */
  function consumeSaved({ inputDigest, expiresAt }: ConsumedTerms) {
    const presented = {
      ...terms,
      candidate: bind(task),
      inputDigest,
      expiresAt,
    };

    // The ledger judges the approval inside the caller's transaction.
    return judgeApproval(presented, operationId).pipe(
      Effect.map(isValidVerdict),
      Effect.mapError(unavailableLedger),
      Effect.provideService(SqlClient.SqlClient, sql),
    );
  }

  return consumeSaved;
}

/** Offer an issued approval for one operation, checked through the given database client. */
function presentApproval(
  sql: SqlClient.SqlClient,
  issued: IssuedApproval,
  task = target,
): ReadApproval {
  return readApproval(
    {
      operationId: task.operationId,
      inputDigest: issued.terms.inputDigest,
      expiresAt: issued.terms.expiresAt,
    },
    ledgerConsumption(sql, issued, task),
  );
}

/** Build a consumption that counts its runs and then answers as the given one does. */
function countingConsumption(answering: SubmissionGuard) {
  let runs = 0;

  /** Count one run. */
  function countOne() {
    runs++;
  }

  /** Report how often the consumption ran. */
  function countRuns() {
    return runs;
  }

  return {
    consume: Effect.andThen(Effect.sync(countOne), answering),
    countRuns,
  };
}

/** Build an approval with these terms that counts the runs of the given consumption. */
function countingApproval(consume: Consumption, terms = termsOfFirstRead()) {
  let runs = 0;

  /** Count one run, then consume the terms that the approval hands over. */
  function consumeCounted(consumed: ConsumedTerms) {
    runs++;

    return consume(consumed);
  }

  /** Report how often the consumption ran. */
  function countRuns() {
    return runs;
  }

  return {
    approval: readApproval(terms, consumeCounted),
    countRuns,
  };
}

/** Let the ledger check the approval, then end the same transaction in the given way. */
function stopAfterCheck(
  consume: Consumption,
  verdicts: boolean[],
  ending: Effect.Effect<never, RuntimeFailure>,
): ReadApproval {
  /** Stop the consumption of these terms after the ledger has given its verdict. */
  function consumeThenStop(consumed: ConsumedTerms) {
    return Effect.gen(
      /** Record the verdict before the failure or interruption. */
      function* verifyThenStop() {
        verdicts.push(yield* consume(consumed));

        return yield* ending;
      },
    );
  }

  return readApproval(termsOfFirstRead(), consumeThenStop);
}

/** Prepare a read that Tessera permits only with the given approval. */
function approvedRead(options: Options, approval: ReadApproval, task = target, source = profile()) {
  return read(options, source, task, undefined, approval);
}

/** Take the database client of the current runtime. */
const loadSql = Effect.gen(
  /** Keep the client that runs the research transactions. */
  function* loadSqlClient() {
    return yield* SqlClient.SqlClient;
  },
);

/** Read what the ledger recorded for the main read approval, oldest first. */
const approvalAudit = Effect.gen(
  /** Select the events and their results. */
  function* loadApprovalAudit() {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select event,result from tessera_audit
      where request_id='REQUEST-read' order by id`;
  },
);

/** The request and the answer of one approval, without any later check. */
const issuedEntries = [
  {
    event: "request",
    result: "pending",
  },
  {
    event: "approve",
    result: "consumed",
  },
];

/** Put the clock of this test at one moment and restore it when the test ends. */
function setClock(now: number) {
  vi.useFakeTimers({
    toFake: ["Date"],
  });

  vi.setSystemTime(now);

  onTestFinished(restoreClock);
}

/** Give the following tests the real clock again. */
function restoreClock() {
  vi.useRealTimers();
}

/** The approval gives exactly this answer. */
function expectAnswer(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** The consumption ran exactly this often. */
function expectRuns(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

const approvalExpiry = Date.UTC(2030, 0, 1);

test.each<{
  /** Name the difference from the approval in the case title. */
  readonly condition: string;
  /** Supply the operation that asks for the read. */
  readonly task: Target;
  /** Identify the read that it asks for. */
  readonly inputDigest: string;
  /** Put the clock at this moment. */
  readonly now: number;
}>([
  {
    condition: "another operation",
    task: work("two"),
    inputDigest: readDigest(profile()),
    now: approvalExpiry - 1,
  },
  {
    condition: "another input",
    task: target,
    inputDigest: "b".repeat(64),
    now: approvalExpiry - 1,
  },
  {
    condition: "its moment of expiry",
    task: target,
    inputDigest: readDigest(profile()),
    now: approvalExpiry,
  },
  {
    condition: "a moment after expiry",
    task: target,
    inputDigest: readDigest(profile()),
    now: approvalExpiry + 1,
  },
])(
  "permit no other operation, input or expired approval: $condition",
  /** The approval refuses by its own terms, so it consumes nothing. */
  async function refuseOtherRead({ task, inputDigest, now }) {
    const consumption = countingConsumption(Effect.succeed(true));

    const approval = approvalOfFirstRead(consumption.consume, approvalExpiry);

    setClock(now);

    const answer = await Effect.runPromise(
      Effect.scoped(
        approval({
          target: task,
          inputDigest,
        }),
      ),
    );

    expectAnswer(answer, false);

    expectRuns(consumption.countRuns(), 0);
  },
);

test.each([true, false])(
  "consume a matching approval one millisecond before expiry, answer %s",
  /** The matching read runs the consumption once, and its answer is the answer of the approval. */
  async function consumeMatchingRead(expected) {
    const consumption = countingConsumption(Effect.succeed(expected));

    const approval = approvalOfFirstRead(consumption.consume, approvalExpiry);

    setClock(approvalExpiry - 1);

    const answer = await Effect.runPromise(Effect.scoped(askForFirstRead(approval)));

    expectAnswer(answer, expected);

    expectRuns(consumption.countRuns(), 1);
  },
);

test(
  "permit nothing with an expiry that is not a number",
  /** The same read passes with a numbered expiry and consumes nothing without one. */
  async function refuseUnknownExpiry() {
    const refused = countingConsumption(Effect.succeed(true));

    const accepted = countingConsumption(Effect.succeed(true));

    const undated = approvalOfFirstRead(refused.consume, Number.NaN);

    const dated = approvalOfFirstRead(accepted.consume, approvalExpiry);

    setClock(approvalExpiry - 1);

    const refusal = await Effect.runPromise(Effect.scoped(askForFirstRead(undated)));

    const permission = await Effect.runPromise(Effect.scoped(askForFirstRead(dated)));

    expectAnswer(refusal, false);

    expectRuns(refused.countRuns(), 0);

    expectAnswer(permission, true);

    expectRuns(accepted.countRuns(), 1);
  },
);

/** The terms that an approval hands to its consumption. */
type ConsumedTerms = {
  /** Identify the only operation that may use the approval. */
  readonly operationId: string;

  /** Identify the only read that the approval permits. */
  readonly inputDigest: string;

  /** Refuse from this moment on, in milliseconds since the Unix epoch. */
  readonly expiresAt: number;
};

/** The consumption got exactly these terms, once. */
function expectConsumedTerms(observed: readonly ConsumedTerms[], expected: ConsumedTerms) {
  expect(observed).toStrictEqual([expected]);
}

/** The approval ended without a failure and gave this answer. */
function expectExitAnswer(observed: Exit.Exit<boolean, unknown>, expected: boolean) {
  expect(observed).toEqual(Exit.succeed(expected));
}

test(
  "hand the consumption the terms that the approval was built with",
  /** A later change of the caller's object moves neither the consumption nor the approval. */
  async function consumeBuiltTerms() {
    const received: ConsumedTerms[] = [];

    /** Keep what the approval hands over and permit the read. */
    function recordTerms(terms: ConsumedTerms) {
      received.push(terms);

      return Effect.succeed(true);
    }

    const original = {
      operationId: target.operationId,
      inputDigest: readDigest(profile()),
      expiresAt: approvalExpiry,
    };

    // The caller's object holds more than the terms, which the consumption must not get.
    const given = {
      ...original,
      note: "synthetic-note",
    };

    const approval = readApproval(given, recordTerms);

    given.operationId = work("two").operationId;

    given.inputDigest = "b".repeat(64);

    given.expiresAt = 0;

    setClock(approvalExpiry - 1);

    const permission = await Effect.runPromiseExit(Effect.scoped(askForFirstRead(approval)));

    const refusal = await Effect.runPromiseExit(
      Effect.scoped(
        approval({
          target: work("two"),
          inputDigest: "b".repeat(64),
        }),
      ),
    );

    expectConsumedTerms(received, original);

    expectExitAnswer(permission, true);

    expectExitAnswer(refusal, false);
  },
);

/** Permit every read without being an approval that the research module built. */
function permitUnapproved(): SubmissionGuard {
  return Effect.succeed(true);
}

/** Each of these layers was described. */
function expectLayers(observed: readonly unknown[], expected: number) {
  expect(observed).toHaveLength(expected);
}

test(
  "demand a read approval that the research module built",
  /** The typecheck holds both refusals, beside the call that compiles. Nothing is built. */
  function demandBuiltApproval() {
    const options = offlineOptions(fetch);

    const layers = [
      // @ts-expect-error The approval cannot be left out.
      openCodeResearch(options, profile()),
      // @ts-expect-error Only `readApproval` and `noReadApproval` supply an approval.
      openCodeResearch(options, profile(), permitUnapproved),
      openCodeResearch(options, profile(), noReadApproval),
    ];

    expectLayers(layers, 3);
  },
);

/** The policy permits every action except the grant of a read. */
function allowsAllButGrant(_: Target, action: string) {
  return action !== "grant";
}

/** Answer the session's ask with "always", as a user can, and wait until it is idle. */
async function saveNativeGrant(options: Options, sessionID: string) {
  const { client, requests } = await pendingRead(options, sessionID);

  const [request] = requests;

  assert(request, "The session asks for no permission");

  await client.permission.reply({
    sessionID,
    requestID: request.id,
    decision: "always",
  });

  await client.experimental.session.wait(
    {
      sessionID,
    },
    {
      signal: AbortSignal.timeout(10000),
    },
  );
}

/** Build the research layer and name how it ended. */
function buildOutcome(options: Options) {
  return Effect.void.pipe(
    Effect.provide(openCodeResearch(options, profile(), noReadApproval)),
    Effect.match({
      /** Keep the public reason of the refusal. */
      onFailure: ({ reason }) => reason,

      /** Report a layer that was built. */
      onSuccess: () => "Built",
    }),
  );
}

/** No request reached the transport. */
function expectNoRequests(observed: readonly string[]) {
  expect(observed).toEqual([]);
}

/** The ledger holds exactly these entries. */
function expectLedger(observed: readonly unknown[], expected: readonly object[]) {
  expect(observed).toEqual(expected);
}

/** The only operation has no read grant. */
function expectUngranted(observed: readonly unknown[]) {
  expect(observed).toMatchObject([
    {
      operation_id: target.operationId,
      read_grant: null,
    },
  ]);
}

/** The ledger gave these verdicts before each transaction stopped. */
function expectVerdicts(observed: readonly boolean[], expected: readonly boolean[]) {
  expect(observed).toEqual(expected);
}

/** The call ended through interruption and nothing else. */
function expectInterrupted(observed: Exit.Exit<unknown, unknown>) {
  expect(Exit.isFailure(observed) && Cause.hasInterruptsOnly(observed.cause)).toBe(true);
}

/** The model saw exactly these tools at each turn. */
function expectOfferedTools(observed: string[][], expected: string[][]) {
  expect(observed).toEqual(expected);
}

postgresSuite(
  "OpenCode research",
  /** Verify OpenCode research permissions, session recovery, and data isolation with PostgreSQL. */
  function verifyResearchIsolation({ database, reconnect }) {
    beforeEach(
      /** Migrate state, start the execution, then migrate operation storage before each test. */
      async function prepareResearchDatabase() {
        await database().runPromise(migrate);

        await database().runPromise(start);

        await database().runPromise(migrateOperations);
      },
    );

    test(
      "refuse a restricted stage that research cannot enforce",
      /** AC-10: an approval of restrictions must not be ignored silently. */
      async function refuseRestrictedResearch() {
        const sent: string[] = [];

        /** Count a request instead of sending it. */
        const countRequest: typeof fetch = async (input, init) => {
          sent.push(new Request(input, init).url);

          return new Response(null, {
            status: 503,
          });
        };

        const plain = offlineOptions(countRequest);

        const restricted: Options = {
          ...plain,
          restricted: {
            restriction: {
              stage: "STAGE-read",
              optional: [],
            },
            settingsDigest: "0".repeat(64),
            agent: "build",
            tools: ["read"],
            skills: [],
            servers: [],
            instructions: [],
            warming: false,
          },
        };

        expectOutcome(await database().runPromise(buildOutcome(restricted)), "UnsafeProfile");

        expectNoRequests(sent);

        expectOutcome(await database().runPromise(buildOutcome(plain)), "Built");
      },
    );

    test(
      "bind a native reader and reconnect without exposing credentials or private results",
      /** Resume a native read after reconnecting without exposing credentials or private results. */
      async function reconnectNativeReader() {
        const native = scenario();

        await fixture(
          /** Submit a read, reconnect, then verify provenance, privacy, and account restrictions. */
          async function verifyReconnectedRead({ options }) {
            const source = profile();

            native.request(source);

            const session = await database().runPromise(read(options).submit);

            await reconnect();

            const again = read(options);

            expectGrant(await database().runPromise(again.grant), "sent");

            const result = await database().runPromise(again.finish);

            expectCompletedRead(result, "completed");

            expectReadProvenance(result.provenance, {
              session,
              target,
              build: "2.5.1",
              source: {
                alias: "issues",
                access: source.access,
                contract: source.contract,
                tool: "get_issue",
              },
              hash: fingerprint(["private-alice"]),
              callHash: fingerprint([result.provenance.message, "call_1"]),
              observedAt: expect.any(Number),
            });

            expectRedactedRead(JSON.stringify(result), /private-|fixture-alice/u);

            expectNativeCalls(native.calls(), [hit(session, "alice")]);

            expectReconnectedRead(
              native,
              [["YouTrack_get_issue"], ["YouTrack_get_issue"]],
              [[], ["private-alice"]],
            );

            /** Compare denied and mismatched observations in the same database scope. */
            const restricted = Effect.gen(function* () {
              const changed = {
                ...source,
                query: {
                  key: "T-2",
                },
              };

              expectRedactedDenial(
                yield* Effect.flip(read(options, changed).observe),
                "UnknownOutcome",
                privateMarkers,
              );

              expectRedactedDenial(
                yield* Effect.flip(read(options, profile("bob")).observe),
                "UnknownOutcome",
                privateMarkers,
              );

              expectRedactedDenial(
                yield* Effect.flip(
                  read({
                    ...options,
                    /** Deny every access request regardless of target or action. */
                    allow: () => false,
                  }).observe,
                ),
                "Denied",
                privateMarkers,
              );

              const normal = Sessions.use(
                /** Look up the research target through the ordinary session service. */
                function locateOrdinarySession(s) {
                  return s.locate(target);
                },
              ).pipe(Effect.provide(openCode(options)));

              expectRedactedDenial(yield* Effect.flip(normal), "UnknownOutcome", privateMarkers);
            });

            await database().runPromise(restricted);

            /** Read the persisted records after exercising all four access paths. */
            const persisted = Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;

              return yield* sql`select * from tessera_opencode`;
            });

            const rows = await database().runPromise(persisted);

            expectStoredOpenCodeRecords(rows.length, 0);

            expectRedactedRead(
              JSON.stringify(rows),
              /private-|fixture-(alice|bob)|T-1|authorization/iu,
            );

            native.account("bob");

            expectRedactedDenial(
              await database().runPromise(Effect.flip(again.observe)),
              "ChangedAccount",
              privateMarkers,
            );

            /** Reconnection exposes only the intended reader and delayed account data. */
            function expectReconnectedRead(
              observed: typeof native,
              expectedTools: string[][],
              expectedVisibility: string[][],
            ) {
              expect(observed.offered).toEqual(expectedTools);
              expect(observed.visible).toEqual(expectedVisibility);
            }
          },
          native,
        );
      },
      60000,
    );

    /** Provenance records session, target, build 2.5.1, source, content and call hashes, and observation time. */
    function expectReadProvenance(observed: unknown, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    /** Reject private markers and any additional fields forbidden by the storage contract. */
    function expectRedactedRead(observed: string, expected: RegExp) {
      expect(observed).not.toMatch(expected);
    }

    /** The database contains at least one OpenCode record. */
    function expectStoredOpenCodeRecords(observed: number, expected: number) {
      expect(observed).toBeGreaterThan(expected);
    }

    test(
      "resolve inherited and ignored settings per checkout on one live service",
      /** One live service resolves inherited and ignored settings separately for each checkout. */
      async function resolveCheckoutSettings() {
        const native = scenario();

        await fixture(
          /** Compare accounts, project identities, sessions, and visible results across three checkout locations. */
          async function compareCheckoutReads({ options }) {
            const root = read(options);

            const inherited = {
              ...options,
              directory: native.tree(),
            };

            const other = {
              ...options,
              directory: native.other(),
            };

            native.request(profile());

            const [rootSession, , rootResult] = await database().runPromise(
              submitGrantAndFinish(root, "sent"),
            );

            const left = expectSessionProvenance(rootResult, rootSession);

            expectProvenanceField(left.source.access.account, "alice");

            expectRedactedDenial(
              await database().runPromise(Effect.flip(read(inherited).observe)),
              "UnknownOutcome",
              privateMarkers,
            );

            const drift = read(inherited, profile(), work("drift"));

            expectRedactedDenial(
              await database().runPromise(Effect.flip(drift.submit)),
              "ChangedAccount",
              privateMarkers,
            );

            const bob = profile("bob");

            native.request(bob);

            const separate = read(other, bob, work("right"));

            const [separateSession, , separateResult] = await database().runPromise(
              submitGrantAndFinish(separate, "sent"),
            );

            const right = expectSessionProvenance(separateResult, separateSession);

            native.request(bob);

            const worktree = read(inherited, bob, work("tree"));

            const [treeSession, , treeResult] = await database().runPromise(
              submitGrantAndFinish(worktree, "sent"),
            );

            const tree = expectSessionProvenance(treeResult, treeSession);

            expectCheckoutProjects(right, tree, left.project, left.project);

            expectProvenanceField(tree.hash, fingerprint(["private-bob"]));

            expectIndependentSessions(tree, right, right.hash, tree.session);

            expectNativeCalls(native.calls(), [
              hit(left.session, "alice"),
              hit(right.session, "bob"),
              hit(tree.session, "bob"),
            ]);

            expectIsolatedCheckoutVisibility(native.visible, [
              [],
              ["private-alice"],
              [],
              ["private-bob"],
              [],
              ["private-bob"],
            ]);

            expectReadOutcome(await database().runPromise(root.observe), {
              state: "completed",
              provenance: left,
            });

            /** A separate checkout and an inherited worktree must resolve different project relationships. */
            function expectCheckoutProjects(
              observedRight: typeof right,
              observedTree: typeof tree,
              expectedDistinct: string,
              expectedInherited: string,
            ) {
              expect(observedRight.project).not.toBe(expectedDistinct);
              expect(observedTree.project).toBe(expectedInherited);
            }

            /** Identical file contents do not imply shared sessions. */
            function expectIndependentSessions(
              observedTree: typeof tree,
              observedRight: typeof right,
              expectedHash: string,
              expectedOtherSession: string,
            ) {
              expect(observedTree.hash).toBe(expectedHash);
              expect(observedRight.session).not.toBe(expectedOtherSession);
            }
          },
          native,
        );
      },
      90000,
    );

    /** Each session initially shows nothing, then only its own account's private result. */
    function expectIsolatedCheckoutVisibility(observed: string[][], expected: string[][]) {
      expect(observed).toEqual(expected);
    }

    test.each([
      ["offline", "Disconnected"],
      ["missing", "MissingTool"],
      ["denied", "Denied"],
      ["case-folded deny", "Denied"],
      ["case-only allow", "Denied"],
    ])(
      "block %s before the first model turn",

      /** Reject disconnected, missing, or disallowed tools before the first model turn. */
      async function blockUnavailableOrDeniedReaders(mode, reason) {
        const native = scenario(mode);

        await fixture(
          /** Verify each configuration's failure reason and confirm neither model nor tool runs. */
          async function verifyReaderRejections({ options, calls }) {
            expectRedactedDenial(
              await database().runPromise(Effect.flip(read(options).submit)),
              reason,
              privateMarkers,
            );

            expectModelCalls(calls(), 0);

            expectNativeCalls(native.calls(), []);
          },
          native,
        );
      },
      60000,
    );

    test(
      "block revoked access, unreviewed definitions and account drift before dispatch",
      /** Reject revoked access, unreviewed tool definitions, and account changes before dispatch. */
      async function preventUnsafeReadDispatch() {
        const native = scenario();

        await fixture(
          /** Exercise expired credentials, a mismatched tool contract, and an account switch during submission. */
          async function verifyDispatchRejections({ options, calls }) {
            native.account("expired");

            expectRedactedDenial(
              await database().runPromise(Effect.flip(read(options).submit)),
              "Unauthorized",
              privateMarkers,
            );

            native.account("alice");

            const changed = {
              ...profile(),
              contract: fingerprint("previous-schema"),
            };

            expectRedactedDenial(
              await database().runPromise(
                Effect.flip(read(options, changed, work("schema")).submit),
              ),
              "MissingTool",
              privateMarkers,
            );

            const switchAccount = Effect.sync(
              /** Switch the native account to Bob while allowing the access check. */
              function switchAccountToBob() {
                native.account("bob");

                return true;
              },
            );

            const raced = Research.use(
              /** Submit the dedicated read target for the account switch. */
              function submitAccountSwitchRead(service) {
                return service.submit(work("changed"));
              },
            ).pipe(
              Effect.provide(openCodeResearch(options, profile(), noReadApproval, switchAccount)),
            );

            expectRedactedDenial(
              await database().runPromise(Effect.flip(raced)),
              "ChangedAccount",
              privateMarkers,
            );

            expectModelCalls(calls(), 0);

            expectNativeCalls(native.calls(), []);
          },
          native,
        );
      },
      60000,
    );

    test(
      "refuse a different selector, revoked permission or changed account at the native ask",
      /** Refuse grants for a different issue, revoked permission, or a changed account. */
      async function rejectInvalidReadGrants() {
        const native = scenario();

        await fixture(
          /** Attempt grants with a wrong issue key, revoked permission, and a switched account. */
          async function challengePendingReadGrants({ options, waitForRequest }) {
            const source = profile();

            native.request(source, {
              key: "T-2",
            });

            const wrong = read(options);

            await database().runPromise(wrong.submit);

            await waitForRequest();

            expectRedactedDenial(
              await database().runPromise(Effect.flip(wrong.grant)),
              "Denied",
              privateMarkers,
            );

            native.request(source);

            const next = read(options, source, work("next"));

            await database().runPromise(next.submit);

            const revoked = read(
              {
                ...options,
                /** Allow every action except granting a read. */
                allow: (_, action) => action !== "grant",
              },
              source,
              work("next"),
            );

            expectRedactedDenial(
              await database().runPromise(Effect.flip(revoked.grant)),
              "Denied",
              privateMarkers,
            );

            native.account("bob");

            expectRedactedDenial(
              await database().runPromise(Effect.flip(next.grant)),
              "ChangedAccount",
              privateMarkers,
            );

            expectNativeCalls(native.calls(), []);
          },
          native,
        );
      },
      60000,
    );

    test(
      "leave a mandatory native approval pending without consuming the grant",
      /** Keep mandatory native approval pending across reconnects without consuming the read grant. */
      async function preserveMandatoryApproval() {
        const native = scenario("manual");

        await fixture(
          /** Attempt grants before and after reconnecting, then verify the original request remains pending. */
          async function retryMandatoryApproval({ options }) {
            native.request(profile());

            const sessionID = await database().runPromise(read(options).submit);

            const { client, requests } = await pendingRead(options, sessionID);

            expectPendingCount(requests, 1);

            expectMandatoryApproval(requests[0]?.metadata?.required, true);

            expectRedactedDenial(
              await database().runPromise(Effect.flip(read(options).grant)),
              "Denied",
              privateMarkers,
            );

            await reconnect();

            expectRedactedDenial(
              await database().runPromise(Effect.flip(read(options).grant)),
              "Denied",
              privateMarkers,
            );

            expectPendingRequests(
              await client.permission.list({
                sessionID,
              }),
              requests,
            );

            expectNativeCalls(native.calls(), []);
          },
          native,
        );
      },
      60000,
    );

    /** The native request's metadata marks approval as mandatory. */
    function expectMandatoryApproval(observed: unknown, expected: boolean) {
      expect(observed).toBe(expected);
    }

    test(
      "refuse a new native approval requirement on reconnect before granting a pending read",
      /** Deny grants and observation when reconnecting reveals a new native approval requirement. */
      async function respectNewApprovalRequirement() {
        const native = scenario();

        await fixture(
          /** Reconnect with stricter approval rules and verify grant and observation denials. */
          async function applyStricterApprovalPolicy({ options }) {
            native.request(profile());

            const sessionID = await database().runPromise(read(options).submit);

            const { client, requests } = await pendingRead(options, sessionID);

            expectPendingCount(requests, 1);

            await reconnect();

            const revoked = await requireNativeApproval(client, options);

            expectRedactedDenial(
              await database().runPromise(Effect.flip(revoked.grant)),
              "Denied",
              privateMarkers,
            );

            expectRedactedDenial(
              await database().runPromise(Effect.flip(revoked.observe)),
              "Denied",
              privateMarkers,
            );

            expectPendingRequests(
              await client.permission.list({
                sessionID,
              }),
              requests,
            );

            expectNativeCalls(native.calls(), []);
          },
          native,
        );
      },
      60000,
    );

    test(
      "stop before fetching the second page when access is revoked",
      /** Stop fetching messages when access ends after the first page. */
      async function stopRevokedPagination() {
        const native = scenario();

        await fixture(
          /** Revoke access after the first message page and verify denial before another fetch. */
          async function revokeBetweenPages({ options }) {
            native.request(profile());

            const original = read(options);

            const [originalSession, , originalResult] = await database().runPromise(
              submitGrantAndFinish(original, "sent"),
            );

            expectSessionProvenance(originalResult, originalSession);

            const revoked = revokeAfterFirstPage(options);

            expectRedactedDenial(
              await database().runPromise(Effect.flip(read(revoked.options).observe)),
              "Denied",
              privateMarkers,
            );

            expectOneMessagePage(revoked.count(), 1);
          },
          native,
        );
      },
      60000,
    );

    /** Observation fetches exactly one message page before access denial. */
    function expectOneMessagePage(observed: number, expected: number) {
      expect(observed).toBe(expected);
    }

    test(
      "reconcile a repeated tool page but reject a conflicting duplicate",
      /** Accept identical tool observations across pages but reject conflicting duplicates. */
      async function reconcileDuplicatePages() {
        const native = scenario();

        await fixture(
          /** Replay identical and conflicting pages against the same completed read. */
          async function compareDuplicateObservations({ options }) {
            native.request(profile());

            const original = read(options);

            const [originalSession, , originalResult] = await database().runPromise(
              submitGrantAndFinish(original, "sent"),
            );

            const proof = expectSessionProvenance(originalResult, originalSession);

            const identical = read({
              ...options,
              fetch: overlap(repeatedPage),
            });

            const changed = read({
              ...options,
              fetch: overlap(conflictingPage),
            });

            expectReadOutcome(await database().runPromise(identical.observe), {
              state: "completed",
              provenance: proof,
            });

            expectReadOutcome(await database().runPromise(changed.observe), {
              state: "failed",
            });

            expectNativeCalls(native.calls(), [hit(proof.session, "alice")]);
          },
          native,
        );
      },
      60000,
    );

    test(
      "deny native writes, Code Mode and shell despite inherited blanket allow",
      /** Block native writes, Code Mode, and shell commands despite inherited blanket permission. */
      async function blockInheritedWriteAccess() {
        const native = scenario("code");

        await fixture(
          /** Try direct writes, Code Mode writes, and shell commands under inherited permissions. */
          async function attemptForbiddenOperations({ options }) {
            for (const { name, input } of forbiddenCalls(profile())) {
              native.invoke(name, input);

              const blocked = read(options, profile(), work(name));

              await database().runPromise(blocked.submit);

              expectReadOutcome(await database().runPromise(blocked.finish), {
                state: "failed",
              });
            }

            expectNativeCalls(native.calls(), []);

            expectNoShellFile(existsSync(join(options.directory, "unexpected-write")), false);

            expectAtLeastThreeOffers(native.offered.length, 3);

            for (const names of native.offered) {
              expectReadOnlyToolLists(names, ["YouTrack_get_issue"]);
            }
          },
          native,
        );
      },
      60000,
    );

    /** The shell attempt creates no marker file in the working directory. */
    function expectNoShellFile(observed: boolean, expected: boolean) {
      expect(observed).toBe(expected);
    }

    /** The model receives tool lists at least three times. */
    function expectAtLeastThreeOffers(observed: number, expected: number) {
      expect(observed).toBeGreaterThanOrEqual(expected);
    }

    /** Every offered tool list contains only the YouTrack issue reader. */
    function expectReadOnlyToolLists(observed: readonly string[], expected: readonly string[]) {
      expect(observed).toEqual(expected);
    }

    test(
      "distinguish an empty result from partial evidence and refuse a second grant",
      /** Accept empty results, reject partial evidence, and refuse a second grant. */
      async function distinguishEmptyAndPartialReads() {
        const native = scenario();

        await fixture(
          /** Complete an empty read, retry its grant, then request partial evidence. */
          async function compareEmptyAndPartialReads({ options }) {
            const empty = profile("alice", "T-empty");

            const first = read(options, empty);

            native.request(empty);

            const [firstSession, , firstResult] = await database().runPromise(
              submitGrantAndFinish(first, "sent"),
            );

            const proof = expectSessionProvenance(firstResult, firstSession);

            expectProvenanceField(proof.hash, fingerprint([]));

            expectRedactedDenial(
              await database().runPromise(Effect.flip(first.grant)),
              "UnknownOutcome",
              privateMarkers,
            );

            const partial = profile("alice", "T-partial");

            const second = read(options, partial, work("partial"));

            native.request(partial);

            await database().runPromise(second.submit);

            expectGrant(await database().runPromise(second.grant), "sent");

            expectReadOutcome(await database().runPromise(second.finish), {
              state: "failed",
            });

            expectTwoNativeCalls(native.calls(), 2);
          },
          native,
        );
      },
      60000,
    );

    /** The empty and partial reads together trigger exactly two native calls. */
    function expectTwoNativeCalls(observed: readonly unknown[], expected: number) {
      expect(observed).toHaveLength(expected);
    }

    test(
      "enforce the original scope at the reader after the last permission check",
      /** The reader enforces the original scope even after the last permission check. */
      async function enforceOriginalReadScope() {
        const native = scenario();

        await fixture(
          /** Switch accounts during the permission reply and verify the reader exposes nothing. */
          async function switchAccountsDuringGrant({ options }) {
            native.request(profile());

            const session = await database().runPromise(read(options).submit);

            /** Forward all requests, switching to Bob just before sending permission POST requests. */
            const switchOnReply: typeof fetch = (input, init) => {
              const request = new Request(input, init);

              /** The request uses POST and its URL contains the permission path fragment. */
              function isPermissionPost() {
                return request.method === "POST" && request.url.includes("/permission");
              }

              if (isPermissionPost()) {
                native.account("bob");
              }

              return fetch(request);
            };

            const raced = read({
              ...options,
              fetch: switchOnReply,
            });

            expectGrant(await database().runPromise(raced.grant), "sent");

            const client = OpenCode.make({
              baseUrl: options.baseUrl,
              headers: options.headers,
            });

            await client.experimental.session.wait(
              {
                sessionID: session,
              },
              {
                signal: AbortSignal.timeout(10000),
              },
            );

            expectNativeCalls(native.calls(), [hit(session, "bob")]);

            expectNoPrivateMarkers(native.visible.flat(), []);

            native.account("alice");

            expectReadOutcome(await database().runPromise(read(options).observe), {
              state: "failed",
            });
          },
          native,
        );
      },
      60000,
    );

    /** No private-* marker from the synthetic tool result reaches the model. */
    function expectNoPrivateMarkers(observed: readonly string[], expected: readonly []) {
      expect(observed).toEqual(expected);
    }

    test(
      "reconcile a lost permission reply without granting a second read",
      /** Recover the completed read after losing the grant acknowledgement without granting another read. */
      async function recoverLostGrantReply() {
        const native = scenario();

        await recoveryFixture(
          /** Drop the acknowledgement, retry after reconnecting, and verify the original read completes. */
          async function retryUnconfirmedGrant({ options }, { loseGrant, grantTraffic }) {
            native.request(profile());

            const session = await database().runPromise(read(options).submit);

            const lost = read({
              ...options,
              fetch: loseGrant,
            });

            expectRedactedDenial(
              await database().runPromise(Effect.flip(lost.grant)),
              "UnknownOutcome",
              privateMarkers,
            );

            expectCommandTraffic(grantTraffic(), {
              attempts: 1,
              responses: 1,
              lost: 1,
            });

            await reconnect();

            const again = read(options);

            expectRedactedDenial(
              await database().runPromise(Effect.flip(again.grant)),
              "UnknownOutcome",
              privateMarkers,
            );

            const result = await database().runPromise(again.finish);

            expectSessionProvenance(result, session);

            expectNativeCalls(native.calls(), [hit(session, "alice")]);

            expectCommandTraffic(grantTraffic(), {
              attempts: 1,
              responses: 1,
              lost: 1,
            });
          },
          native,
        );
      },
      60000,
    );

    test(
      "reject a saved project permission that would bypass the one-shot ask",
      /** Reject saved project permissions that bypass approval for each individual read. */
      async function rejectSavedProjectApproval() {
        const native = scenario();

        await fixture(
          /** Save project-wide approval and verify the next submission reports an unsafe profile. */
          async function seedProjectWideApproval({ options, calls }) {
            native.request(profile());

            const sessionID = await database().runPromise(read(options).submit);

            const { client, requests } = await pendingRead(options, sessionID);

            expectPendingCount(requests, 1);

            // Seed a real project-wide permission in the disposable service only.
            const [request] = requests;

            /** Narrow the request before seeding project-wide permission for this single tool. */
            function expectIssueRead(
              observed: typeof request,
              expected: "YouTrack_get_issue",
            ): asserts observed is NonNullable<typeof request> {
              assert.equal(observed?.action, expected);
            }

            expectIssueRead(request, "YouTrack_get_issue");

            await client.permission.reply({
              sessionID,
              requestID: request.id,
              decision: "always",
            });

            await client.experimental.session.wait(
              {
                sessionID,
              },
              {
                signal: AbortSignal.timeout(10000),
              },
            );

            const before = calls();

            const unsafe = read(options, profile(), work("bypass"));

            expectRedactedDenial(
              await database().runPromise(Effect.flip(unsafe.submit)),
              "UnsafeProfile",
              privateMarkers,
            );

            expectModelCalls(calls(), before);

            expectNativeCalls(native.calls(), [hit(sessionID, "alice")]);
          },
          native,
        );
      },
      60000,
    );

    test(
      "withhold a completed read when access ends at any reply during observation",
      /** End access at each reply before and after reconnecting, then release the original result. */
      async function withholdLateRead() {
        const native = scenario();

        await recoveryFixture(
          /** Complete one read, then observe it across every boundary. */
          async function crossReadBoundaries({ options }, { grantTraffic }) {
            const access = controlledAccess(options);

            native.request(profile());

            const original = read(access.options);

            const [session, , result] = await database().runPromise(
              submitGrantAndFinish(original, "sent"),
            );

            expectSessionProvenance(result, session);

            const saved = await database().runPromise(savedOperations);

            for (const renew of [keepConnection, reconnect]) {
              await renew();

              const { observe } = read(access.options);

              for (const boundary of observationBoundaries) {
                expectCrossing(
                  boundary,
                  await database().runPromise(access.cross(boundary, observe)),
                );
              }

              expectReadOutcome(await database().runPromise(observe), result);
            }

            expectSavedOperations(await database().runPromise(savedOperations), saved);

            expectSends(access, {
              created: 1,
              prompts: 2,
              approvals: 1,
            });

            expectCommandTraffic(grantTraffic(), {
              attempts: 1,
              responses: 1,
              lost: 0,
            });

            expectNativeCalls(native.calls(), [hit(session, "alice")]);
          },
          native,
        );
      },
      60000,
    );

    test(
      "stop a submission when access ends at any point before or after its prompt",
      /** A stopped submission stays blocked; one that was sent can continue once access returns. */
      async function stopLateSubmission() {
        const native = scenario();

        await fixture(
          /** Stop three submissions before their prompt and a fourth after it. */
          async function crossSubmissionBoundaries({ options, calls }) {
            const access = controlledAccess(options);

            for (const [name, boundary] of blockedSubmissions) {
              const blocked = read(access.options, profile(), work(name));

              expectCrossing(
                boundary,
                await database().runPromise(access.cross(boundary, blocked.submit)),
              );

              const before = access.trace();

              expectRedactedDenial(
                await database().runPromise(Effect.flip(blocked.submit)),
                "UnknownOutcome",
                privateMarkers,
              );

              expectNoSends(access.trace().slice(before.length), sends);
            }

            expectModelCalls(calls(), 0);

            native.request(profile());

            const sent = read(access.options, profile(), work("sent"));

            const boundary: Boundary = {
              on: "send prompt",
              after: "cancel marker",
            };

            expectCrossing(
              boundary,
              await database().runPromise(access.cross(boundary, sent.submit)),
            );

            await reconnect();

            expectGrant(await database().runPromise(sent.grant), "sent");

            const result = await database().runPromise(sent.finish);

            expectCompletedRead(result, "completed");

            expectNativeCalls(native.calls(), [hit(result.provenance.session, "alice")]);

            expectSends(access, {
              created: 4,
              prompts: 4,
              approvals: 1,
            });
          },
          native,
        );
      },
      60000,
    );

    test(
      "send no permission reply when access ends at any point before it",
      /** A pending read stays pending until access returns, unless its grant was already saved. */
      async function stopLateGrant() {
        const native = scenario();

        await fixture(
          /** Refuse one pending read across every boundary, grant it, then stop another after saving. */
          async function crossGrantBoundaries({ options }) {
            const access = controlledAccess(options);

            native.request(profile());

            const pending = read(access.options);

            const session = await database().runPromise(pending.submit);

            const { requests } = await pendingRead(options, session);

            expectPendingCount(requests, 1);

            for (const boundary of grantBoundaries) {
              expectCrossing(
                boundary,
                await database().runPromise(access.cross(boundary, pending.grant)),
              );
            }

            // An empty list ends the call, so no later check can catch the withdrawal.
            // Polling would hide that by asking again, so make a single attempt.
            const { grantOnce } = read(
              access.connect(replaceReply(options.fetch ?? fetch, "list permissions", [])),
            );

            expectGrant(await database().runPromise(grantOnce), "waiting");

            const listing: Boundary = {
              on: "list permissions",
            };

            expectCrossing(listing, await database().runPromise(access.cross(listing, grantOnce)));

            expectGrant(await database().runPromise(pending.grant), "sent");

            expectSessionProvenance(await database().runPromise(pending.finish), session);

            native.request(profile());

            const fenced = read(access.options, profile(), work("fenced"));

            const fencedSession = await database().runPromise(fenced.submit);

            await pendingRead(options, fencedSession);

            const afterSaving: Boundary = {
              on: "read catalog",
              after: "read history",
            };

            expectCrossing(
              afterSaving,
              await database().runPromise(access.cross(afterSaving, fenced.grant)),
            );

            expectRedactedDenial(
              await database().runPromise(Effect.flip(fenced.grant)),
              "UnknownOutcome",
              privateMarkers,
            );

            expectSends(access, {
              created: 2,
              prompts: 4,
              approvals: 1,
            });

            expectNativeCalls(native.calls(), [hit(session, "alice")]);
          },
          native,
        );
      },
      60000,
    );

    test(
      "withhold a failed claim when access ends inside the submission guard",
      /** The same guard failure is uncertain for a permitted caller and a denial for a removed one. */
      async function withholdFailedClaim() {
        const native = scenario();

        await fixture(
          /** Fail the claim of two reads, ending access only for the second. */
          async function failTwoClaims({ options }) {
            const access = controlledAccess(options);

            /** Submit a new read whose guard makes a change and then fails. */
            function submitWithFailingGuard(id: string, change: () => void) {
              const guard = Effect.suspend(
                /** Make the change here, where only a later question can notice it. */
                function changeAndFail() {
                  change();

                  return Effect.fail(uncertain);
                },
              );

              const { submit } = read(access.options, profile(), work(id), guard);

              return database().runPromise(nameOutcome(submit));
            }

            expectOutcome(await submitWithFailingGuard("guarded", keepAccess), "UnknownOutcome");

            expectOutcome(await submitWithFailingGuard("withdrawn", access.withdraw), "Denied");

            // Each session got its marker before the claim, and neither got the research prompt.
            expectSends(access, {
              created: 2,
              prompts: 2,
              approvals: 0,
            });
          },
          native,
        );
      },
      60000,
    );

    test(
      "withhold a rival grant when access ends while this grant waits to be saved",
      /** An uncertain outcome would confirm that somebody else has already granted the read. */
      async function withholdRivalGrant() {
        const native = scenario();

        await fixture(
          /** Lose the race for two pending reads, ending access only during the second. */
          async function loseTwoRaces({ options }) {
            const access = controlledAccess(options);

            /** Let a rival save its grant while this one is queued, then make one more change. */
            async function loseRace(id: string, change: () => void) {
              native.request(profile());

              const task = work(id);

              const { submit } = read(access.options, profile(), task);

              await pendingRead(options, await database().runPromise(submit));

              const rival = Effect.tap(saveRivalGrant(task), Effect.sync(change));

              const locked = Promise.withResolvers<void>();

              let holder = Promise.resolve();

              /** Take the lock once the adapter has nothing left to look up. */
              function holdSaving() {
                holder = database().runPromise(changeWhileQueued(locked.resolve, rival));

                return locked.promise;
              }

              const send = actAfterReply(options.fetch ?? fetch, "list permissions", holdSaving);

              const { grantOnce } = read(access.connect(send), profile(), task);

              const outcome = await database().runPromise(nameOutcome(grantOnce));

              await holder;

              return outcome;
            }

            expectOutcome(await loseRace("rival", keepAccess), "UnknownOutcome");

            expectOutcome(await loseRace("withdrawn", access.withdraw), "Denied");

            expectSends(access, {
              created: 2,
              prompts: 4,
              approvals: 0,
            });
          },
          native,
        );
      },
      60000,
    );

    test(
      "keep the original policy when the callback is replaced or fails during a read",
      /** Neither a replaced callback nor a failing policy can release a completed read. */
      async function keepOriginalPolicy() {
        const native = scenario();

        await fixture(
          /** Complete one read, then observe it with a replaced callback and a failing policy. */
          async function observeUnderBrokenPolicy({ options }) {
            const access = controlledAccess(options);

            native.request(profile());

            const original = read(access.options);

            const [session, , result] = await database().runPromise(
              submitGrantAndFinish(original, "sent"),
            );

            expectSessionProvenance(result, session);

            const replaced = Effect.suspend(
              /** Start each call with the trusted callback still in place. */
              function observeWithReplacement() {
                return read(replacePolicy(access.options)).observe;
              },
            );

            for (const boundary of observationBoundaries) {
              expectCrossing(
                boundary,
                await database().runPromise(access.cross(boundary, replaced)),
              );

              expectCrossing(
                boundary,
                await database().runPromise(access.cross(boundary, original.observe, failPolicy)),
              );
            }

            access.withdraw(failPolicy);

            expectRedactedDenial(
              await database().runPromise(Effect.flip(original.observe)),
              "Denied",
              privateMarkers,
            );

            access.restore();

            expectReadOutcome(await database().runPromise(original.observe), result);
          },
          native,
        );
      },
      60000,
    );

    test(
      "recover the original read after a lost permission reply and a denied retry",
      /** Neither uncertainty nor a denial may send the approval again. */
      async function recoverLostReplyAfterDenial() {
        const native = scenario();

        await recoveryFixture(
          /** Lose the approval reply, withdraw access, then return to the original session. */
          async function retryAfterDenial({ options }, { loseGrant, grantTraffic }) {
            const access = controlledAccess(options);

            native.request(profile());

            const session = await database().runPromise(read(access.options).submit);

            const lost = read(access.connect(loseGrant));

            expectRedactedDenial(
              await database().runPromise(Effect.flip(lost.grant)),
              "UnknownOutcome",
              privateMarkers,
            );

            const saved = await database().runPromise(savedOperations);

            access.withdraw();

            const before = access.trace();

            await reconnect();

            const again = read(access.options);

            for (const call of [again.grant, again.observe, lost.grant]) {
              const denial = await database().runPromise(discardResult(call));

              expectRedactedDenial(denial, "Denied", privateMarkers);
            }

            expectSameTrace(access.trace(), before);

            access.restore();

            expectRedactedDenial(
              await database().runPromise(Effect.flip(again.grant)),
              "UnknownOutcome",
              privateMarkers,
            );

            const result = await database().runPromise(again.finish);

            expectSessionProvenance(result, session);

            expectSends(access, {
              created: 1,
              prompts: 2,
              approvals: 1,
            });

            expectCommandTraffic(grantTraffic(), {
              attempts: 1,
              responses: 1,
              lost: 1,
            });

            expectSavedOperations(await database().runPromise(savedOperations), saved);

            expectNativeCalls(native.calls(), [hit(session, "alice")]);
          },
          native,
        );
      },
      60000,
    );

    test(
      "withhold a completed read while its activity entry is unreadable",
      /** Only a missing entry shows that the session has finished. */
      async function withholdUnreadableActivity() {
        const native = scenario();

        await fixture(
          /** Complete one read, then replace its activity entry with values the service never sends. */
          async function observeUnreadableActivity({ options }) {
            native.request(profile());

            const [session, , result] = await database().runPromise(
              submitGrantAndFinish(read(options), "sent"),
            );

            expectSessionProvenance(result, session);

            for (const entry of [null, false, 0, ""]) {
              const { observe } = read({
                ...options,
                fetch: replaceReply(options.fetch ?? fetch, "list activity", {
                  [session]: entry,
                }),
              });

              expectReadOutcome(await database().runPromise(observe), {
                state: "unknown",
              });
            }
          },
          native,
        );
      },
      60000,
    );

    test(
      "permit one read with one Tessera approval",
      /** A read needs an approval, and the approval fits no second read. */
      async function permitOneRead() {
        const native = scenario();

        await fixture(
          /** Refuse the unapproved read, approve it once, then present the approval again. */
          async function approveOneRead({ options }) {
            const sql = await database().runPromise(loadSql);

            native.request(profile());

            const sessionID = await database().runPromise(read(options).submit);

            const unapproved = approvedRead(options, presentApproval(sql, unrequested));

            expectOutcome(await database().runPromise(nameOutcome(unapproved.grant)), "Denied");

            const { requests } = await pendingRead(options, sessionID);

            expectPendingCount(requests, 1);

            expectUngranted(await database().runPromise(savedOperations));

            expectNativeCalls(native.calls(), []);

            expectLedger(await database().runPromise(approvalAudit), [
              {
                event: "retry",
                result: "denied",
              },
            ]);

            const issued = await database().runPromise(
              approveRead("read", byOperation, target.operationId, readDigest(profile())),
            );

            const approval = presentApproval(sql, issued);

            const approved = approvedRead(options, approval);

            expectGrant(await database().runPromise(approved.grant), "sent");

            expectCompletedRead(await database().runPromise(approved.finish), "completed");

            expectOutcome(
              await database().runPromise(nameOutcome(approved.grantOnce)),
              "UnknownOutcome",
            );

            native.request(profile());

            const reused = approvedRead(options, approval, work("two"));

            await database().runPromise(reused.submit);

            expectOutcome(await database().runPromise(nameOutcome(reused.grant)), "Denied");

            expectNativeCalls(native.calls(), [hit(sessionID, "alice")]);
          },
          native,
        );
      },
      60000,
    );

    test(
      "let an approval replace neither the access policy nor the native rules",
      /** A valid approval is asked only after access, and a saved native grant still blocks. */
      async function keepOtherRefusals() {
        const native = scenario();

        await fixture(
          /** Refuse by policy, permit once, then save a native grant before a new read. */
          async function challengeApproval({ options, calls }) {
            const sql = await database().runPromise(loadSql);

            const issued = await database().runPromise(
              approveRead("read", bySnapshot, target.snapshot, readDigest(profile())),
            );

            const { approval, countRuns } = countingApproval(ledgerConsumption(sql, issued));

            native.request(profile());

            const first = approvedRead(options, approval);

            const session = await database().runPromise(first.submit);

            const forbidding = {
              ...options,
              allow: allowsAllButGrant,
            };

            const refused = approvedRead(forbidding, approval);

            expectOutcome(await database().runPromise(nameOutcome(refused.grant)), "Denied");

            expectRuns(countRuns(), 0);

            expectNativeCalls(native.calls(), []);

            expectGrant(await database().runPromise(first.grant), "sent");

            expectCompletedRead(await database().runPromise(first.finish), "completed");

            expectRuns(countRuns(), 1);

            native.request(profile());

            const second = approvedRead(options, approval, work("two"));

            const saving = await database().runPromise(second.submit);

            await saveNativeGrant(options, saving);

            const turns = calls();

            const bypass = approvedRead(options, approval, work("three"));

            expectRedactedDenial(
              await database().runPromise(Effect.flip(bypass.submit)),
              "UnsafeProfile",
              privateMarkers,
            );

            expectModelCalls(calls(), turns);

            expectRuns(countRuns(), 1);

            expectNativeCalls(native.calls(), [hit(session, "alice"), hit(saving, "alice")]);
          },
          native,
        );
      },
      60000,
    );

    test(
      "refuse an approval that names another input",
      /** A changed selector, account or revision never reuses the approval. */
      async function refuseOtherInput() {
        const native = scenario();

        await fixture(
          /** Present one approval to changed reads, then to the read that it names. */
          async function changeApprovedInput({ options }) {
            const sql = await database().runPromise(loadSql);

            const issued = await database().runPromise(
              approveRead("read", bySnapshot, target.snapshot, readDigest(profile())),
            );

            const approval = presentApproval(sql, issued);

            const selector = profile("alice", "T-2");

            native.request(selector);

            // Each approval names the asking operation, so only the input differs from its terms.
            const otherKey = approvedRead(
              options,
              presentApproval(sql, issued, work("selector")),
              work("selector"),
              selector,
            );

            await database().runPromise(otherKey.submit);

            expectOutcome(await database().runPromise(nameOutcome(otherKey.grant)), "Denied");

            // E-13:AC-03: this approval names the asking read, so only the saved entry can refuse.
            const renamed = countingApproval(ledgerConsumption(sql, issued, work("entry")), {
              operationId: work("entry").operationId,
              inputDigest: readDigest(selector),
              expiresAt: issued.terms.expiresAt,
            });

            native.request(selector);

            const unsaved = approvedRead(options, renamed.approval, work("entry"), selector);

            await database().runPromise(unsaved.submit);

            expectOutcome(await database().runPromise(nameOutcome(unsaved.grant)), "Denied");

            expectRuns(renamed.countRuns(), 1);

            expectNativeCalls(native.calls(), []);

            native.account("bob");

            const bob = profile("bob");

            native.request(bob);

            const otherAccount = approvedRead(
              options,
              presentApproval(sql, issued, work("account")),
              work("account"),
              bob,
            );

            await database().runPromise(otherAccount.submit);

            expectOutcome(await database().runPromise(nameOutcome(otherAccount.grant)), "Denied");

            native.account("alice");

            // The source serves only revision v1, so the other revision is on the approval's side.
            const revised = {
              ...profile(),
              access: {
                ...profile().access,
                revision: "v2",
              },
            };

            const renewed = await database().runPromise(
              approveRead("revision", bySnapshot, target.snapshot, readDigest(revised)),
            );

            native.request(profile());

            const outdated = approvedRead(options, presentApproval(sql, renewed));

            const session = await database().runPromise(outdated.submit);

            expectOutcome(await database().runPromise(nameOutcome(outdated.grant)), "Denied");

            expectNativeCalls(native.calls(), []);

            const original = approvedRead(options, approval);

            expectGrant(await database().runPromise(original.grant), "sent");

            expectCompletedRead(await database().runPromise(original.finish), "completed");

            expectNativeCalls(native.calls(), [hit(session, "alice")]);
          },
          native,
        );
      },
      60000,
    );

    test(
      "keep the grant and the approval unused when the consumption stops midway",
      /** A failure or an interruption rolls back both, and the same grant works later. */
      async function recoverInterruptedConsumption() {
        const native = scenario();

        await fixture(
          /** Stop two checks after their verdict, reconnect, then grant once. */
          async function stopConsumption({ options }) {
            const sql = await database().runPromise(loadSql);

            const issued = await database().runPromise(
              approveRead("read", byOperation, target.operationId, readDigest(profile())),
            );

            const consume = ledgerConsumption(sql, issued);

            const verdicts: boolean[] = [];

            native.request(profile());

            const session = await database().runPromise(read(options).submit);

            const broken = stopAfterCheck(consume, verdicts, Effect.fail(unavailableLedger()));

            const failing = approvedRead(options, broken);

            expectOutcome(
              await database().runPromise(nameOutcome(failing.grant)),
              "UnknownOutcome",
            );

            const stopped = stopAfterCheck(consume, verdicts, Effect.interrupt);

            const interrupted = approvedRead(options, stopped);

            expectInterrupted(await database().runPromise(Effect.exit(interrupted.grant)));

            expectVerdicts(verdicts, [true, true]);

            expectUngranted(await database().runPromise(savedOperations));

            expectNativeCalls(native.calls(), []);

            expectLedger(await database().runPromise(approvalAudit), issuedEntries);

            expectOutcome(
              await database().runPromise(judgeApproval(issued.terms, issued.operationId)),
              "valid",
            );

            await reconnect();

            const renewed = presentApproval(await database().runPromise(loadSql), issued);

            const again = approvedRead(options, renewed);

            expectGrant(await database().runPromise(again.grant), "sent");

            expectCompletedRead(await database().runPromise(again.finish), "completed");

            expectNativeCalls(native.calls(), [hit(session, "alice")]);
          },
          native,
        );
      },
      60000,
    );

    test(
      "reuse no evidence while another account stands behind the source alias",
      /** A replaced source gets no request, and the original one restores the same provenance. */
      async function refuseReplacedSource() {
        const native = scenario();

        await fixture(
          /** Complete one approved read, replace the account, then restore it. */
          async function replaceSource({ options, calls }) {
            const sql = await database().runPromise(loadSql);

            const issued = await database().runPromise(
              approveRead("read", bySnapshot, target.snapshot, readDigest(profile())),
            );

            const { approval, countRuns } = countingApproval(ledgerConsumption(sql, issued));

            const original = approvedRead(options, approval);

            native.request(profile());

            const [session, , result] = await database().runPromise(
              submitGrantAndFinish(original, "sent"),
            );

            expectSessionProvenance(result, session);

            const turns = calls();

            native.account("bob");

            const replaced = approvedRead(options, approval, work("two"));

            for (const call of [original.observe, original.grantOnce, replaced.submit]) {
              expectRedactedDenial(
                await database().runPromise(discardResult(call)),
                "ChangedAccount",
                privateMarkers,
              );
            }

            expectModelCalls(calls(), turns);

            expectNativeCalls(native.calls(), [hit(session, "alice")]);

            native.account("alice");

            expectReadOutcome(await database().runPromise(original.observe), result);

            expectNativeCalls(native.calls(), [hit(session, "alice")]);

            expectRuns(countRuns(), 1);

            expectOfferedTools(native.offered, [["YouTrack_get_issue"], ["YouTrack_get_issue"]]);
          },
          native,
        );
      },
      60000,
    );
  },
);

/** Every reply an observation waits for, in the order they arrive. */
const observationBoundaries: readonly Boundary[] = [
  {
    on: "read service",
  },
  {
    on: "read location",
  },
  {
    on: "read session",
  },
  {
    on: "list sources",
  },
  {
    on: "read catalog",
  },
  {
    on: "read agent",
  },
  {
    on: "list saved permissions",
  },
  {
    on: "list inbox",
  },
  {
    on: "read context",
  },
  {
    on: "read catalog",
    after: "read context",
  },
  {
    on: "read history",
  },
  {
    on: "read history",
    last: true,
  },
  {
    on: "list activity",
  },
  {
    on: "read catalog",
    after: "list activity",
  },
];

/** Replies a grant waits for between finding the session and saving its decision. */
const grantBoundaries: readonly Boundary[] = [
  {
    on: "read session",
  },
  {
    on: "read catalog",
    after: "read context",
  },
  {
    on: "list permissions",
  },
  {
    on: "read history",
  },
  {
    on: "read history",
    last: true,
  },
];

/** Name each submission stopped before its research prompt and the reply that stops it. */
const blockedSubmissions: readonly (readonly [string, Boundary])[] = [
  [
    "created",
    {
      on: "create session",
    },
  ],
  [
    "marked",
    {
      on: "send prompt",
    },
  ],
  [
    "verified",
    {
      on: "read catalog",
      after: "read context",
    },
  ],
];

/** Requests that change the service or start work. */
const sends: readonly Operation[] = [
  "create session",
  "send prompt",
  "cancel marker",
  "reply to permission",
];

/** Grant every scope and action, as a compromised or misconfigured caller might. */
function allowEverything() {
  return true;
}

/** Replace the callback after the first reply, once the client has already been bound. */
function replacePolicy(options: Options) {
  const send = options.fetch ?? fetch;

  const changed: Options = {
    ...options,

    /** Forward the request, then let the new callback allow everything. */
    fetch: async (...args) => {
      const response = await send(...args);

      changed.allow = allowEverything;

      return response;
    },
  };

  return changed;
}

/** Require that none of the later requests belongs to the forbidden set. */
function expectNoSends(observed: readonly Operation[], forbidden: readonly Operation[]) {
  /** Match one forbidden request. */
  function isForbidden(operation: Operation) {
    return forbidden.includes(operation);
  }

  expect(observed.filter(isForbidden)).toEqual([]);
}

/** Keep only the failure of a grant or an observation. */
function discardResult<E, R>(call: Effect.Effect<unknown, E, R>) {
  return Effect.flip(call);
}

/** Require that the client made no request at all. */
function expectSameTrace(observed: readonly Operation[], expected: readonly Operation[]) {
  expect(observed).toEqual(expected);
}

/** Count sends before transport on every client. A read uses one marker and one research prompt. */
function expectSends(
  { count }: ReturnType<typeof controlledAccess>,
  expected: {
    /** Count sessions created. */
    created: number;
    /** Count markers and research prompts together. */
    prompts: number;
    /** Count permission replies. */
    approvals: number;
  },
) {
  expect({
    created: count("create session"),
    prompts: count("send prompt"),
    approvals: count("reply to permission"),
  }).toEqual(expected);
}

/** Leave access as it is. */
function keepAccess() {}

/** Record a grant as another controller of the same operation would. */
const saveRivalGrant = Effect.fn(function* ({ operationId }: Target) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_opencode set read_grant='rival' where operation_id=${operationId}`;
});

/** Check the public name of an outcome. */
function expectOutcome(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Require the same durable operations, sessions and grants as before. */
function expectSavedOperations(observed: readonly unknown[], expected: readonly unknown[]) {
  expect(observed).toEqual(expected);
}
