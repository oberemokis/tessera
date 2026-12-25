import { Effect, Fiber, Schema as S, type Scope, Struct } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { bearer, status } from "./api/local-fixture.ts";
import type { LocalServer } from "./api/local-server.ts";
import {
  Configuration,
  Decision,
  Operations,
  Plan,
  type Receipt as ReceiptSchema,
  Start,
  type Status,
} from "./api/operations.ts";
import { agentContract } from "./core/binding.ts";
import { Launch, type Run, type Ticket } from "./core/guided.ts";
import { DomainEvent } from "./core/vocabulary.ts";
import {
  answer,
  changeDuringInsert,
  control,
  type HeldTable,
  initial,
  listen,
  owner,
  approverSession,
  operatorSession,
  sessionGrant,
  setup,
  start,
  waitForQuery,
} from "./local-api-fixture.ts";
import { type ClientSession, localOperations } from "./local-api.ts";
import { plan as planView } from "./local-views.ts";
import { decodeAuthority, type Facts } from "./policies/approval.ts";
import { startExecution } from "./state/postgres.ts";
import { auditHistory } from "./state/postgres-approvals.ts";
import { collectArtifacts, setReader, storeArtifact } from "./state/postgres-artifacts.ts";
import { type DatabaseFixture, postgresSuite } from "./state/postgres-fixture.ts";
import { allowTestStart } from "./state/start-fixture.ts";

const key = Struct.pick(start, ["projectId", "runId", "executionId"]);

const selection = Struct.pick(start, ["projectId", "taskId"]);

const path = "/v1/projects/PROJECT-a/runs/RUN-guided/executions/EXEC-one";
const config = "/v1/projects/PROJECT-a/tasks/TASK-a/configuration";

/** Construct a request that leaves the method at the transport's GET default. */
function readRequest(headers: Record<string, string>) {
  return {
    headers,
  };
}

/** Preserve the supplied raw body, including deliberately invalid JSON. */
function writeRequest(headers: Record<string, string>, body: string) {
  return {
    headers,
    method: "POST",
    body,
  };
}

/**
 * Capture the exact HTTP status and body, including empty error responses.
 * @param server - Running fixture and its bearer credential.
 * @param target - Route relative to the fixture origin.
 * @param body - Raw POST body; omit for GET.
 * @param type - Media type supplied to the decoder.
 * @returns An effect reading the unparsed reply exactly once.
 */
function raw(server: LocalServer, target: string, body?: string, type = "application/json") {
  /** Authenticate the request against the live listener when the effect runs. */
  async function send() {
    const headers = {
      authorization: bearer(server),
      "content-type": type,
    };

    const options = body === undefined ? readRequest(headers) : writeRequest(headers, body);

    const response = await fetch(server.origin + target, options);

    return {
      status: response.status,
      text: await response.text(),
    };
  }

  return Effect.promise(send);
}

/**
 * Send unvalidated JSON to exercise decoding and authorization on the server.
 * @param server - Running fixture.
 * @param target - Route relative to the fixture origin.
 * @param input - Value to serialize as the request body.
 * @returns An effect capturing the command's status and raw body.
 */
function post(server: LocalServer, target: string, input: unknown) {
  return raw(server, target, JSON.stringify(input));
}

/** The unparsed reply, including the body of rejected requests. */
type Reply = Effect.Success<ReturnType<typeof raw>>;

/** A public command result bound to its original execution version. */
type Receipt = typeof ReceiptSchema.Type;

/** Side effects committed by a sequence of public commands. */
type PersistedCounts = {
  /** Executions started across all operators in this database. */
  executions: number;
  /** Client request keys with an issued receipt, including committed denials. */
  receipts: number;
  /** Durable Guided state transitions, independent of how often the request was retried. */
  steps: number;
  /** Work intents created by accepted plans. */
  intents: number;
};

/**
 * Read all four counters from one database snapshot.
 * @returns An effect yielding the aggregate row, or undefined if the query returned no row.
 */
const counts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<PersistedCounts>`select
    (select count(*)::int from tessera_executions) executions,
    (select count(*)::int from tessera_client_commands) receipts,
    (select count(*)::int from tessera_guided_steps) steps,
    (select count(*)::int from tessera_intents) intents`;

  return row;
});

/** Change one fact while retaining the rest of the live authority response. */
type AuthorityChange =
  /** Replace the caller's role with a read-only role. */
  | "role"
  /** Withdraw the current grant. */
  | "access"
  /** Reassign the plan to a different reviewer. */
  | {
      /** Actor now responsible for the decision. */
      approverId: string;
    }
  /** Replace the approval while preserving the original request key. */
  | {
      /** Current approval returned by the authority resolver. */
      approvalId: string;
    }
  /** Associate the live approval with another request. */
  | {
      /** Request reported by the resolver instead of the launch key. */
      requestId: string;
    };

/** Override only the live scope, leaving the frozen plan intact. */
function replaceScope(facts: Facts, change: Exclude<AuthorityChange, string>) {
  return {
    ...facts,
    live: {
      ...facts.live,
      ...change,
    },
  };
}

/** Keep the same caller but remove the operator or approver role. */
function removeRole(facts: Facts) {
  return {
    ...facts,
    caller: {
      ...facts.caller,
      role: "auditor",
    },
  };
}

/** Make the resolver return no usable access grant. */
function removeGrant(facts: Facts) {
  return {
    ...facts,
    access: {},
  };
}

/** Choose the changed authority facts without changing the authenticated session. */
function changedFacts(facts: Facts, change: AuthorityChange) {
  if (typeof change !== "string") {
    return replaceScope(facts, change);
  }

  return change === "role" ? removeRole(facts) : removeGrant(facts);
}

/** Refresh and decode the authority response on every lookup before applying a scenario override. */
function transformAuthority(
  binding: ClientSession,
  transform: (facts: Facts) => unknown,
): ClientSession {
  const { guided } = binding;

  /** Preserve resolver failures and reject malformed fixture data before changing any facts. */
  const authority: ClientSession["guided"]["authority"] = Effect.fn(function* (scope, event) {
    const current = yield* guided.authority(scope, event);

    const facts = yield* decodeAuthority(current).pipe(Effect.orDie);

    return transform(facts);
  });

  return {
    ...binding,
    guided: {
      ...guided,
      authority,
    },
  };
}

/** Bind an override without caching the first authorization result. */
function changeAuthority(binding: ClientSession, change: AuthorityChange): ClientSession {
  /** Apply only the selected drift to live approval facts. */
  function override(facts: Facts) {
    return changedFacts(facts, change);
  }

  return transformAuthority(binding, override);
}

const forbidden = {
  status: 403,
  text: "",
};

const unavailable = {
  status: 503,
  text: "",
};

const noWrites = {
  executions: 0,
  receipts: 0,
  steps: 0,
  intents: 0,
};

const launchOnly = {
  executions: 1,
  receipts: 1,
  steps: 1,
  intents: 0,
};

const deniedDecision = {
  executions: 1,
  receipts: 2,
  steps: 2,
  intents: 0,
};

const approvedPlan = {
  executions: 1,
  receipts: 2,
  steps: 2,
  intents: 1,
};

const pausedRun = {
  executions: 1,
  receipts: 3,
  steps: 3,
  intents: 1,
};

const revokedPause = {
  executions: 1,
  receipts: 3,
  steps: 2,
  intents: 1,
};

const cancelledRun = {
  executions: 1,
  receipts: 5,
  steps: 5,
  intents: 1,
};

/** A client and its authenticated server share the scenario scope. */
type Api = Effect.Success<ReturnType<typeof listen>>;

/** Issue new authority facts as a second actor without changing the shared project. */
function asActor(binding: ClientSession, actorId: string): ClientSession {
  /** Keep the caller returned by the host consistent with this credential. */
  function replaceActor(facts: Facts) {
    return {
      ...facts,
      caller: {
        ...facts.caller,
        actorId,
      },
    };
  }

  return transformAuthority(
    {
      ...binding,
      actorId,
    },
    replaceActor,
  );
}

/** Omitted overrides retain the launch fixture's original settings. */
type LaunchChanges = {
  /** Actor assigned to review the plan. */
  approverId?: string;
  /** Expiration time in Unix milliseconds. */
  expiresAt?: number;
  /** Digest of the operator-owned review input. */
  inputEvidence?: string;
};

/** Resolve the same launch settings on every attempt with these explicit overrides. */
function withSettings(binding: ClientSession, changes: LaunchChanges): ClientSession {
  const settings = {
    ...Struct.omit(initial, ["command"]),
    ...changes,
  };

  /** Return host-owned values independently of the submitted command. */
  function prepare() {
    return Effect.succeed(settings);
  }

  return {
    ...binding,
    prepare,
  };
}

/** Entries for one authenticated request, in durable order. */
type History = Effect.Success<ReturnType<typeof auditHistory>>;

/** One persisted authorization decision. */
type Entry = History[number];

/** Keep denials separate from grants recorded for the same key. */
function wasDenied(entry: Entry) {
  return entry.result === "denied";
}

/** Select rejected attempts in their original audit order. */
function deniedEntries(rows: History) {
  return rows.filter(wasDenied);
}

/**
 * Read one request as an auditor scoped to the specified project.
 * @param requestId - Key of the command whose denials are under review.
 * @param projectId - Audit scope; defaults to the owner's project.
 * @returns An effect returning only the denied entries in journal order.
 */
const denialHistory = Effect.fn(function* (requestId: string, projectId: string = owner.projectId) {
  const identity = {
    actorId: "ACTOR-audit",
    projectId,
    role: "auditor",
  };

  const rows = yield* auditHistory(requestId, Effect.succeed(identity));

  return deniedEntries(rows);
});

/** Require these JSON fields without excluding other response metadata. */
function jsonResponse(required: string[]) {
  return {
    content: {
      "application/json": {
        schema: {
          required: expect.arrayContaining(required),
        },
      },
    },
  };
}

/** Require the exact parameter location as well as its name. */
function requiredSegment(name: string) {
  return {
    name,
    in: "path",
    required: true,
  };
}

/** Include required path segments in declaration order. */
function pathParameters(...names: string[]) {
  return names.map(requiredSegment);
}

/** Accept additional OpenAPI metadata on a required parameter. */
function matchParameter(parameter: ReturnType<typeof requiredSegment>) {
  return expect.objectContaining(parameter);
}

/** Match parameters independently, including optional header and query values. */
function parameterMatchers(parameters: ReturnType<typeof pathParameters>) {
  return parameters.map(matchParameter);
}

/** Ignore parameter order and unrelated transport metadata. */
function expectedParameters(parameters: ReturnType<typeof pathParameters>) {
  return expect.arrayContaining(parameterMatchers(parameters));
}

/** Describe a protected query and its public failure statuses. */
function queryContract(parameters: ReturnType<typeof pathParameters>, required: string[]) {
  return {
    security: [
      {
        localBearer: [],
      },
    ],
    parameters: expectedParameters(parameters),
    responses: {
      200: jsonResponse(required),
      403: {},
      404: {},
    },
  };
}

/** Require versioned, closed command bodies and a recoverable receipt or conflict. */
function commandContract(fields: string[], properties: Record<string, unknown>) {
  const required = [
    "requestId",
    "actorId",
    "projectId",
    "runId",
    "executionId",
    "schemaVersion",
    "expectedVersion",
    ...fields,
  ];

  const schema = {
    required: expect.arrayContaining(required),
    properties: {
      schemaVersion: {
        enum: [1],
      },
      executionId: {
        maxLength: 128,
      },
      ...properties,
    },
    additionalProperties: false,
  };

  return {
    security: [
      {
        localBearer: [],
      },
    ],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema,
        },
      },
    },
    responses: {
      200: jsonResponse(["requestId", "ticket"]),
      401: {},
      403: {},
      409: jsonResponse(["reason"]),
      413: {},
      415: {},
    },
  };
}

/** Bind each decision or control to the approval digest and permitted actions. */
function actionContract(actions: string[]) {
  return commandContract(["digest", "action"], {
    action: {
      enum: actions,
    },
  });
}

/** Verify binary transport and explicit ownership in the artifact route. */
function artifactContract() {
  const schema = {
    type: "string",
    format: "binary",
  };

  const bytes = {
    content: {
      "application/octet-stream": {
        schema,
      },
    },
  };

  return {
    security: [
      {
        localBearer: [],
      },
    ],
    parameters: expectedParameters(pathParameters("projectId", "ownerId", "digest")),
    responses: {
      200: bytes,
      403: {},
      404: {},
    },
  };
}

/** Require a resumable event stream with a separate cursor error. */
function streamContract() {
  const parameters = [
    ...pathParameters("projectId", "runId"),
    {
      name: "last-event-id",
      in: "header",
      required: false,
    },
  ];

  return {
    security: [
      {
        localBearer: [],
      },
    ],
    parameters: expectedParameters(parameters),
    responses: {
      200: {
        content: {
          "text/event-stream": {
            schema: {},
          },
        },
      },
      400: {},
      403: {},
      404: {},
      503: {},
    },
  };
}

/** Cover public routes independently of the generated server description. */
function apiPaths() {
  const project = "/v1/projects/{projectId}";

  const execution = `${project}/runs/{runId}/executions/{executionId}`;

  const target = pathParameters("projectId", "runId", "executionId");

  const selection = [
    ...pathParameters("projectId", "taskId"),
    {
      name: "profile",
      in: "query",
      required: false,
    },
  ];

  const submit = commandContract(["_tag", "taskId"], {
    _tag: {
      enum: ["StartExecution"],
    },
  });

  const configuration = queryContract(selection, [
    "profile",
    "orchestrator",
    "checks",
    "responseLength",
  ]);

  const plan = queryContract(target, [
    "ticket",
    "taskId",
    "plan",
    "base",
    "approverId",
    "expiresAt",
    "profile",
    "checks",
  ]);

  return {
    "/v1/start": {
      post: submit,
    },
    "/v1/control": {
      post: actionContract(["cancel", "pause", "resume"]),
    },
    "/v1/decisions": {
      post: actionContract(["approve", "reject"]),
    },
    [`${project}/tasks/{taskId}/configuration`]: {
      get: configuration,
    },
    [`${project}/runs/{runId}/snapshot`]: {
      get: queryContract(pathParameters("projectId", "runId"), [
        "cursor",
        "sequence",
        "executions",
      ]),
    },
    [`${project}/runs/{runId}/events`]: {
      get: streamContract(),
    },
    [`${execution}/plan`]: {
      get: plan,
    },
    [`${execution}/status`]: {
      get: queryContract(target, ["ticket", "phase", "evidence"]),
    },
    [`${project}/artifacts/{ownerId}/{digest}`]: {
      get: artifactContract(),
    },
  };
}

/** Submit both copies against the same key before either receives a response. */
function startConcurrently(api: Api) {
  return Effect.all(
    [
      api.start({
        payload: start,
      }),
      api.start({
        payload: start,
      }),
    ],
    {
      concurrency: 2,
    },
  );
}

/**
 * Compare an entire replay response with the committed command receipt.
 * @param observed - The retry result.
 * @param expected - The first receipt under the same scoped request key.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectReceipt(observed: Receipt, expected: Receipt) {
  expect(observed).toEqual(expected);
}

/**
 * Check the execution version returned by a command.
 * @param observed - The command receipt.
 * @param expected - The cursor after the committed transitions.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectReceiptCursor(observed: Receipt, expected: number) {
  expect(observed.ticket.cursor).toBe(expected);
}

/** Capture both commands and their original receipts for later retries. */
const approveAndPause = Effect.fn(function* (api: Api, lead: Api, ticket: Ticket) {
  const decision = answer(ticket, "approve");

  const approved = yield* lead.decide({
    payload: decision,
  });

  expectReceiptCursor(approved, 2);

  const pause = control(approved.ticket, "pause");

  const paused = yield* api.control({
    payload: pause,
  });

  return {
    decision,
    approved,
    pause,
    paused,
  };
});

/** Check that cancellation and the public status agree on the final version. */
function expectCancellation(current: typeof Status.Type, cancelled: Ticket, cursor: number) {
  expect(cancelled.cursor).toBe(cursor);
  expect(current).toMatchObject({
    phase: "cancelled",
    ticket: cancelled,
  });
}

/** Advance beyond the original receipts so a retry cannot pass by returning the latest state. */
const runToCancellation = Effect.gen(function* () {
  const api = yield* listen(yield* setup);

  const lead = yield* listen(yield* approverSession());

  const [first, second] = yield* startConcurrently(api);

  expectReceipt(second, first);

  expectReceiptCursor(first, 1);

  const receipts = yield* approveAndPause(api, lead, first.ticket);

  const resume = control(receipts.paused.ticket, "resume");

  const resumed = yield* api.control({
    payload: resume,
  });

  const cancel = control(resumed.ticket, "cancel");

  const cancelled = yield* api.control({
    payload: cancel,
  });

  const current = yield* api.status({
    params: key,
  });

  expectCancellation(current, cancelled.ticket, 5);

  return {
    first,
    ...receipts,
    resume,
    cancel,
  };
});

/** Commands and receipts captured before disconnecting the original clients. */
type PriorRun = Effect.Success<typeof runToCancellation>;

/** Simulate a host that can no longer resolve the original launch settings. */
function missingSettings() {
  return Effect.succeed(undefined);
}

/** Exercise command identity independently of JSON property order. */
function reorderedStart() {
  return Object.fromEntries(Object.entries(start).reverse());
}

/** Bypass HTTP to check the same stored receipt through the local service. */
const replayDirectly = Effect.gen(function* () {
  const operations = yield* Operations;

  return yield* operations.start(start);
});

/** Collect both transport and service replies before counting durable effects. */
const replayAfterRestart = Effect.fn(function* (prior: PriorRun) {
  // A retry must recover the receipt even when preparing another launch would fail.
  const binding = {
    ...(yield* operatorSession()),
    prepare: missingSettings,
  };

  const api = yield* listen(binding);

  const lead = yield* listen(yield* approverSession());

  const launch = yield* post(api.server, "/v1/start", reorderedStart());

  const approval = yield* lead.decide({
    payload: prior.decision,
  });

  const pause = yield* api.control({
    payload: prior.pause,
  });

  const direct = yield* replayDirectly.pipe(Effect.provide(localOperations(binding)));

  const persisted = yield* counts;

  return {
    launch,
    approval,
    pause,
    direct,
    persisted,
  };
});

/** Lose session access during launch or configuration resolution. */
function revokeDuringPreparation(binding: ClientSession): ClientSession {
  const grant = sessionGrant();

  /** Resolve real settings only after withdrawing the session grant. */
  const prepare: ClientSession["prepare"] = (input) => {
    grant.revoke();

    return binding.prepare(input);
  };

  return {
    ...binding,
    allow: grant.allow,
    prepare,
  };
}

/** Withdraw access while the server is resolving a decision's authority. */
function revokeDuringDecision(approver: ClientSession): ClientSession {
  const grant = sessionGrant();

  /** Invalidate this credential before authority facts return to the server. */
  const authority: ClientSession["guided"]["authority"] = (scope, event) => {
    grant.revoke();

    return approver.guided.authority(scope, event);
  };

  return {
    ...approver,
    allow: grant.allow,
    guided: {
      ...approver.guided,
      authority,
    },
  };
}

/** Only this target loses its grant; unrelated tasks still use the real host. */
function losesTaskAccess(revoked: () => boolean, target: string, taskId: string) {
  return revoked() && target === taskId;
}

/** Bind an explicit withdrawal to the task being authorized. */
function revokedTaskGrant(taskId: string) {
  return Effect.succeed({
    ...owner,
    target: taskId,
    policy: "v2",
    reason: "grant",
  });
}

/** Reevaluate the live task permission on each authorization attempt. */
function taskGrant(
  guided: ClientSession["guided"],
  taskId: string,
  revoked: () => boolean,
): ClientSession["guided"]["authorize"] {
  /** Delegate to the host until the targeted grant expires. */
  const authorize: ClientSession["guided"]["authorize"] = (command) => {
    if (losesTaskAccess(revoked, command.taskId, taskId)) {
      return revokedTaskGrant(taskId);
    }

    return guided.authorize(command);
  };

  return authorize;
}

/** Give one operation control over the current grant for the selected task. */
function expiringGrant(binding: ClientSession, taskId: string) {
  let revoked = false;

  /** Withdraw access before the host begins the lookup. */
  function revoke() {
    revoked = true;
  }

  /** Reevaluate the grant each time the host authorizes this task. */
  function isRevoked() {
    return revoked;
  }

  return {
    revoke,
    authorize: taskGrant(binding.guided, taskId, isRevoked),
  };
}

/** Lose only the selected task's grant as soon as settings resolution starts. */
function revokeTaskDuringPreparation(binding: ClientSession, taskId: string): ClientSession {
  const { revoke, authorize } = expiringGrant(binding, taskId);

  /** Revoke before delegating even when the profile will be missing. */
  function prepare(input: Parameters<ClientSession["prepare"]>[0]) {
    revoke();

    return binding.prepare(input);
  }

  return {
    ...binding,
    prepare,
    guided: {
      ...binding.guided,
      authorize,
    },
  };
}

/** Withdraw the selected task's grant only when approval resolution begins. */
function revokeDuringLookup(binding: ClientSession, taskId: string): ClientSession {
  const { guided } = binding;

  const { revoke, authorize } = expiringGrant(binding, taskId);

  /** Let the underlying resolver finish with the grant already withdrawn. */
  const authority: ClientSession["guided"]["authority"] = (scope, event) => {
    revoke();

    return guided.authority(scope, event);
  };

  return {
    ...binding,
    guided: {
      ...guided,
      authority,
      authorize,
    },
  };
}

/** Remove write capability while retaining the host's other live policy fields. */
function withoutCapabilities(policy: ReturnType<ClientSession["guided"]["policy"]>) {
  return {
    ...policy,
    capabilities: [],
  };
}

/** Apply a withdrawal from the first lookup unless the scenario delays it. */
function atOnce() {
  return true;
}

/**
 * Have the host withdraw write capability only once it starts loading approval facts.
 * @param binding - Session whose policy loses the capability.
 * @param isDue - Asked on every lookup until it reports the loss.
 */
function changeProfileDuringLookup(
  binding: ClientSession,
  isDue: () => boolean = atOnce,
): ClientSession {
  const { guided } = binding;
  let changed = false;

  /** Always resolve the underlying policy before applying capability loss. */
  function policy() {
    const current = guided.policy();

    return changed ? withoutCapabilities(current) : current;
  }

  /** Mark the transition before the host returns the authority facts. */
  const authority: ClientSession["guided"]["authority"] = (scope, event) => {
    changed ||= isDue();

    return guided.authority(scope, event);
  };

  return {
    ...binding,
    guided: {
      ...guided,
      policy,
      authority,
    },
  };
}

/** Detect an audit record that would disclose a previous request. */
function disclosesPriorRequest(row: Entry) {
  return row.event === "replay" || row.event === "conflict";
}

/** Retain all disclosures, including a conflict recorded before a denial. */
function disclosures(rows: History) {
  return rows.filter(disclosesPriorRequest);
}

const isolatedDenial = {
  count: 1,
  disclosures: [],
};

/** Record both the journal and client counters before retrying with restored access. */
const recoverLaunch = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [stored] = yield* sql`select
    (select count(*)::int from tessera_receipts) journal,
    (select count(*)::int from tessera_approvals) approvals`;

  const persisted = yield* counts;

  const api = yield* listen(yield* operatorSession());

  const retry = yield* api.start({
    payload: start,
  });

  return {
    stored,
    persisted,
    retry,
  };
});

const emptyJournal = {
  journal: 0,
  approvals: 0,
};

/** Read the persisted plan and counts through a new operator session after reconnect. */
const pendingPlan = Effect.gen(function* () {
  const api = yield* listen(yield* operatorSession());

  const current = yield* api.status({
    params: key,
  });

  const persisted = yield* counts;

  return {
    current,
    persisted,
  };
});

const otherTask = S.decodeUnknownSync(Start)({
  ...start,
  taskId: "TASK-other",
});

const auditor = Effect.succeed({
  ...owner,
  actorId: "ACTOR-audit",
  role: "auditor",
});

/** Connect as the previous assignee after the plan has moved. */
const formerApprover = Effect.gen(function* () {
  const lead = yield* approverSession();

  return yield* listen(
    changeAuthority(lead, {
      approverId: "ACTOR-replacement",
    }),
  );
});

/** Look up the approval actually associated with the work intent. */
const consumedIntents = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`select approval_id,operation_id,status from tessera_approvals
    join tessera_intents using(project_id,approval_id)`;

  return rows;
});

/** The approval and operation identifiers shared by intent and command audits. */
type ConsumedIntent = Effect.Success<typeof consumedIntents>[number];

const staleStart = {
  ...start,
  requestId: "REQUEST-stale-start",
};

const secondExecution = {
  ...start,
  requestId: "REQUEST-second",
  executionId: "EXEC-second",
  expectedVersion: 2,
};

/** Phase exposed to callers by the versioned status endpoint. */
type Phase = (typeof Status.Type)["phase"];

/** Refuse every read or command for this credential. */
function denyAccess() {
  return false;
}

/** Reconnect the former approver and revoked operator under their new permissions. */
const revokedSessions = Effect.fn(function* (operator: ClientSession, lead: ClientSession) {
  const former = yield* listen(changeAuthority(lead, "role"));

  const revoked = yield* listen(changeAuthority(operator, "access"));

  return {
    former,
    revoked,
  };
});

/**
 * Retry the committed decision and pause after both callers lose their permissions.
 * @param sessions - Former approver and operator with revoked access.
 * @param commands - Original decision and pause, before any retries.
 * @param expected - Status and body expected for each refusal.
 * @returns A scenario that stops at the first unexpected reply.
 */
function* retryRevokedCommands(
  sessions: Effect.Success<ReturnType<typeof revokedSessions>>,
  commands: Effect.Success<ReturnType<typeof approveAndPause>>,
  expected: Reply,
) {
  const decision = yield* post(sessions.former.server, "/v1/decisions", commands.decision);

  expectDenialReply(decision, expected);

  const pause = yield* post(sessions.revoked.server, "/v1/control", commands.pause);

  expectDenialReply(pause, expected);
}

/** Run all client requests in the database and scope owned by the current test. */
function scenarioContext({ database, reconnect }: DatabaseFixture) {
  /** Close listeners and temporary workspaces before releasing or replacing the pool. */
  function run<A, E>(
    program: Effect.Effect<
      A,
      E,
      /** Access to the active test database. */
      | SqlClient.SqlClient
      /** Lifetime of the client and its outstanding requests. */
      | Scope.Scope
    >,
  ) {
    return database().runPromise(Effect.scoped(program));
  }

  /** Defer the scenario until Vitest has connected this test's fresh database. */
  function inDatabase<E>(
    program: Effect.Effect<
      void,
      E,
      /** Access to the active test database. */
      | SqlClient.SqlClient
      /** Lifetime of the client and its outstanding requests. */
      | Scope.Scope
    >,
  ) {
    /** Execute with the pool installed by this test's setup hook. */
    function execute() {
      return run(program);
    }

    return execute;
  }

  return {
    run,
    inDatabase,
    reconnect,
  };
}

/** A scenario shares only the database binding, not a connection or client scope. */
type ScenarioContext = ReturnType<typeof scenarioContext>;

/** Exercise schema discovery and validation before any execution side effect. */
function publicContract({ inDatabase }: ScenarioContext) {
  test(
    "serve the versioned schema on both transports and consume it with the Effect client",
    inDatabase(Effect.gen(inspectPublicApi)),
  );

  test(
    "reject malformed or incompatible requests before changing any execution",
    inDatabase(Effect.gen(rejectIncompatibleRequests)),
  );
}

/** Authenticate on both transports, launch the configured profile and read its frozen plan. */
function* inspectPublicApi() {
  const api = yield* listen(yield* setup);

  const target = "/openapi.json";

  const anonymous = yield* status(api.server, {
    target,
    authorization: "",
  });

  const ipc = yield* status(api.server, {
    target,
    transport: "ipc",
  });

  const document = yield* raw(api.server, target);

  expectProtectedContract(anonymous, ipc, document, apiPaths(), transportAccess);

  const resolved = yield* api.configuration({
    params: selection,
    query: {
      profile: "guided",
    },
  });

  expectConfiguration(resolved, {
    profile: "guided",
    orchestrator: {
      use: "standard:orchestrator/sequential",
      maxAttempts: 2,
    },
    checks: ["tracked"],
    responseLength: S.decodeUnknownSync(Configuration.fields.responseLength)(
      initial.snapshot.values["output.responseLength"],
    ),
  });

  const { ticket } = yield* api.start({
    payload: {
      ...start,
      profile: "guided",
    },
  });

  const current = yield* api.status({
    params: key,
  });

  const plan = yield* api.plan({
    params: key,
  });

  expectPublicPlan(current, plan, ticket, {
    ticket,
    taskId: start.taskId,
    ...resolved,
    contextVersion: ticket.digest,
    workspace: {
      ownership: "managed",
      id: expect.stringMatching(/^[0-9a-f]{64}$/u),
    },
    inputEvidence: null,
    pendingDecision: "accept-plan",
    base: initial.base,
    plan: initial.plan,
    approverId: initial.approverId,
    expiresAt: initial.expiresAt,
    bindings: [
      {
        stage: "implement",
        contract: agentContract,
        adapter: "opencode",
        origin: {
          _tag: "legacy",
        },
        required: ["loadSession", "dispatch", "observe", "requestCancellation"],
        gaps: [],
      },
    ],
  });
}

const transportAccess = {
  anonymous: 401,
  ipc: 200,
  schema: 200,
};

/** Expose the versioned schema on both authenticated transports only. */
function expectProtectedContract(
  anonymous: number,
  ipc: number,
  document: Reply,
  paths: ReturnType<typeof apiPaths>,
  access: typeof transportAccess,
) {
  expect(anonymous).toBe(access.anonymous);
  expect(ipc).toBe(access.ipc);

  expectResponseStatus(document, access.schema);

  expect(JSON.parse(document.text)).toMatchObject({
    openapi: "3.1.0",
    info: {
      version: "1.0.0",
    },
    components: {
      securitySchemes: {
        localBearer: {
          type: "http",
          scheme: "Bearer",
        },
      },
    },
    paths,
  });
}

/** Require only the public settings resolved for this selection. */
function expectConfiguration(
  resolved: typeof Configuration.Type,
  expected: typeof Configuration.Type,
) {
  expect(resolved).toEqual(expected);
}

/** Require status and plan to refer to the identical pending review. */
function expectPublicPlan(
  current: typeof Status.Type,
  plan: typeof Plan.Type,
  ticket: Ticket,
  expectedPlan: object,
) {
  expect(current).toEqual({
    phase: "waiting",
    ticket,
    evidence: null,
  });

  expect(plan).toEqual(expectedPlan);
}

/** A saved choice of the settings' default, with one requirement and one recorded gap. */
const defaultBinding = {
  stage: "implement",
  contract: agentContract,
  adapter: "claude",
  origin: {
    _tag: "default",
    from: ["developer.jsonc"],
  },
  required: ["dispatch"],
  optional: ["claude/usage-report"],
  gaps: ["claude/usage-report"],
  settings: "b".repeat(64),
};

/** What a plan shows of that choice: neither the optional names nor the fingerprint. */
const shownBinding = {
  stage: "implement",
  contract: agentContract,
  adapter: "claude",
  origin: {
    _tag: "default",
    from: ["developer.jsonc"],
  },
  required: ["dispatch"],
  gaps: ["claude/usage-report"],
};

/** The saved choices of a run, which a run recorded before bindings lacks. */
type SavedChoices = {
  /** List the choices fixed at launch. */
  readonly bindings?: readonly (typeof defaultBinding)[];
};

/** Build a committed run that waits for its approval, with the choices saved at launch. */
function waitingRun(saved: SavedChoices): Run {
  const definition = S.decodeUnknownSync(Launch)({
    ...initial,
    registration: "d".repeat(64),
    ...saved,
  });

  const started = S.decodeUnknownSync(DomainEvent.members[0])({
    _tag: "ExecutionStarted",
    schemaVersion: 1,
    runId: start.runId,
    executionId: start.executionId,
    eventId: "EVENT-one",
    sequence: 1,
    actorId: start.actorId,
    taskId: start.taskId,
    stageId: "STAGE-plan",
    attemptId: "ATTEMPT-one",
    operationId: "OP-one",
  });

  return {
    ticket: {
      ...key,
      digest: "c".repeat(64),
      cursor: 1,
    },
    definition,
    start: started,
    progress: {
      _tag: "waiting",
    },
  };
}

test(
  "show the saved executor choice without its optional names and fingerprint",
  /** The approver sees which executor each stage uses and where the choice came from. */
  function showSavedChoice() {
    const run = waitingRun({
      bindings: [defaultBinding],
    });

    const view = planView(run);

    expect(view).toHaveProperty("bindings", [shownBinding]);
  },
);

test(
  "leave the bindings out of the plan of a run that was saved without any",
  /** Old runs keep their form, and the twin with one saved choice has the key. */
  function omitAbsentBindings() {
    const unboundRun = waitingRun({});
    const boundRun = waitingRun({
      bindings: [defaultBinding],
    });

    const unbound = planView(unboundRun);
    const bound = planView(boundRun);

    expect({
      unbound: Object.hasOwn(unbound, "bindings"),
      bound: Object.hasOwn(bound, "bindings"),
    }).toEqual({
      unbound: false,
      bound: true,
    });
  },
);

test(
  "decode a plan with and without bindings by its schema",
  /** A client that refuses unknown keys reads both forms. */
  function decodeBothForms() {
    const decode = S.decodeUnknownSync(Plan, {
      onExcessProperty: "error",
    });
    const unboundView = planView(waitingRun({}));
    const boundView = planView(
      waitingRun({
        bindings: [defaultBinding],
      }),
    );

    const unbound = decode(unboundView);
    const bound = decode(boundView);

    expect(unbound).not.toHaveProperty("bindings");
    expect(bound).toHaveProperty("bindings", [shownBinding]);
  },
);

/** Exercise transport, schema and lookup failures on the same empty database. */
function* rejectIncompatibleRequests() {
  const { server } = yield* listen(yield* setup);

  const malformed = yield* raw(server, "/v1/start", "{");

  expectEmptyResponse(malformed, 400);

  const wrongMedia = yield* raw(server, "/v1/start", "text", "text/plain");

  expectResponseStatus(wrongMedia, 415);

  for (const invalid of invalidStarts()) {
    const response = yield* post(server, "/v1/start", invalid);

    expectEmptyResponse(response, 400);
  }

  const large = {
    ...start,
    profile: "x".repeat(65536),
  };

  const oversized = yield* post(server, "/v1/start", large);

  expectResponseStatus(oversized, 413);

  const role = yield* raw(server, config + "?role=operator");

  const profile = yield* raw(server, config + "?profile=unknown");

  const absent = yield* raw(server, path + "/status");

  expectRejectedQueries(role, profile, absent, 400, 404);

  const persisted = yield* counts;

  expectPersistedCounts(persisted, noWrites);
}

/**
 * Check all durable write counts after the request.
 * @param observed - Counts queried from storage.
 * @param expected - Required counts for every record type.
 * @returns Nothing; a mismatch fails the test.
 */
function expectPersistedCounts(observed: Effect.Success<typeof counts>, expected: PersistedCounts) {
  expect(observed).toEqual(expected);
}

/**
 * Check the response status independently of the payload.
 * @param observed - HTTP response.
 * @param expected - Required status code.
 * @returns Nothing; a mismatch fails the test.
 */
function expectResponseStatus(observed: Reply, expected: number) {
  expect(observed.status).toBe(expected);
}

/**
 * Check both the status and the absence of an error payload.
 * @param observed - HTTP response.
 * @param expected - Required status code.
 * @returns Nothing; a mismatch fails the test.
 */
function expectEmptyResponse(observed: Reply, expected: number) {
  expect(observed).toEqual({
    status: expected,
    text: "",
  });
}

/** Distinguish invalid query input from an absent profile or execution. */
function expectRejectedQueries(
  role: Reply,
  profile: Reply,
  absent: Reply,
  invalid: number,
  missing: number,
) {
  expectResponseStatus(role, invalid);

  expectResponseStatus(profile, missing);

  expectResponseStatus(absent, missing);
}

/** Change exactly one field of a valid launch per request. */
function invalidStarts() {
  return [
    {
      ...start,
      schemaVersion: 2,
    },
    {
      ...start,
      requestId: undefined,
    },
    {
      ...start,
      runId: start.taskId,
    },
    {
      ...start,
      executionId: "EXEC-" + "x".repeat(124),
    },
    {
      ...start,
      expectedVersion: "0",
    },
    {
      ...start,
      policy: "client override",
    },
    {
      ...start,
      profile: " ",
    },
  ];
}

/** Check independent operators, path identifiers and reviewer reachability. */
function launchIdentity({ inDatabase }: ScenarioContext) {
  test(
    "scope approval requests and receipts to the operator sharing a project",
    inDatabase(Effect.gen(startAsTwoOperators)),
  );

  test(
    "route all admitted execution identifiers through the public queries",
    inDatabase(Effect.gen(queryLongIdentifiers)),
  );

  test(
    "require a reachable approver before committing a launch",
    inDatabase(Effect.gen(approveAtIdentifierLimit)),
  );
}

/** Reuse the request key under two operators and replay each launch in its own session. */
function* startAsTwoOperators() {
  const first = yield* listen(yield* setup);

  const second = yield* listen(asActor(yield* operatorSession(), "ACTOR-second"));

  const payload = S.decodeUnknownSync(Start)({
    ...start,
    actorId: "ACTOR-second",
    runId: "RUN-second",
    executionId: "EXEC-second",
  });

  const original = yield* first.start({
    payload: start,
  });

  const other = yield* second.start({
    payload,
  });

  expectIndependentKeys(other, original.requestId, "RUN-second");

  const firstReplay = yield* first.start({
    payload: start,
  });

  const secondReplay = yield* second.start({
    payload,
  });

  expectReceipt(firstReplay, original);

  expectReceipt(secondReplay, other);

  const persisted = yield* counts;

  expectPersistedCounts(persisted, {
    executions: 2,
    receipts: 2,
    steps: 2,
    intents: 0,
  });
}

/** Verify that an identical key can address another run under the second actor. */
function expectIndependentKeys(other: Receipt, requestId: string, runId: string) {
  expect(other.requestId).toBe(requestId);
  expect(other.ticket.runId).toBe(runId);
}

/** Exercise both reads at the old boundary, just beyond it and at the public maximum. */
function* queryLongIdentifiers() {
  const api = yield* listen(yield* setup);

  for (const length of [100, 101, 128]) {
    const payload = launchAtLength(length);

    const params = Struct.pick(payload, ["projectId", "runId", "executionId"]);

    const { ticket } = yield* api.start({
      payload,
    });

    const current = yield* api.status({
      params,
    });

    const plan = yield* api.plan({
      params,
    });

    expectRoutableTicket(current, plan.ticket, ticket);
  }

  const oversized = {
    ...start,
    runId: "RUN-".padEnd(129, "a"),
  };

  const reply = yield* post(api.server, "/v1/start", oversized);

  expectResponseStatus(reply, 400);

  const persisted = yield* counts;

  expectPersistedCounts(persisted, {
    executions: 3,
    receipts: 3,
    steps: 3,
    intents: 0,
  });
}

/** Route both execution queries to the exact ticket returned at launch. */
function expectRoutableTicket(current: typeof Status.Type, planTicket: Ticket, ticket: Ticket) {
  expect(current).toMatchObject({
    ticket,
    phase: "waiting",
  });
  expect(planTicket).toEqual(ticket);
}

/** Give both path identifiers the requested length without changing their prefixes. */
function launchAtLength(length: number) {
  return S.decodeUnknownSync(Start)({
    ...start,
    requestId: "REQUEST-" + length,
    runId: "RUN-".padEnd(length, "a"),
    executionId: "EXEC-".padEnd(length, "a"),
  });
}

/** Reject an unreachable assignee, then approve with a maximum-length actor ID. */
function* approveAtIdentifierLimit() {
  const operator = yield* setup;

  const approverId = "ACTOR-".padEnd(128, "a");

  const invalid = yield* listen(
    withSettings(operator, {
      approverId: approverId + "a",
    }),
  );

  const denied = yield* post(invalid.server, "/v1/start", start);

  const persisted = yield* counts;

  expectFailedLaunch(denied, persisted, unavailable, noWrites);

  const api = yield* listen(
    withSettings(operator, {
      approverId,
    }),
  );

  const lead = yield* listen(asActor(yield* approverSession(), approverId));

  const { ticket } = yield* api.start({
    payload: start,
  });

  const plan = yield* lead.plan({
    params: key,
  });

  expectReviewer(plan.approverId, approverId);

  const payload = S.decodeUnknownSync(Decision)({
    ...answer(ticket, "approve"),
    actorId: approverId,
  });

  const approved = yield* lead.decide({
    payload,
  });

  expectReceiptCursor(approved, 2);
}

/** Check the committed assignment rather than the actor that happened to fetch it. */
function expectReviewer(assigned: string, actorId: string) {
  expect(assigned).toBe(actorId);
}

/** Reject a launch without committing even a denial receipt. */
function expectFailedLaunch(
  reply: Reply,
  persisted:
    /** Counts after the command transaction has completed. */
    | PersistedCounts
    /** The aggregate query did not return a row. */
    | undefined,
  failure: Reply,
  expected: PersistedCounts,
) {
  expect(reply).toEqual(failure);
  expect(persisted).toEqual(expected);
}

/** Distinguish a committed denial from a refusal that leaves the request key free. */
function denialReceipts({ run, reconnect, inDatabase }: ScenarioContext) {
  test(
    "repeat a denied start after reconnect without reopening its failed execution",
    repeatExpiredStart,
  );

  /** Reconnect with valid settings after the first launch has already failed. */
  async function repeatExpiredStart() {
    await run(Effect.gen(startExpiredPlan));

    await reconnect();

    const retry = await run(Effect.gen(retryDeniedStart));

    expectCommittedDenial(retry, forbidden, launchOnly);
  }

  test(
    "repeat an approval denial after a committed revocation and restored access",
    repeatRevokedApproval,
  );

  /** Restore the approver's access between the denied decision and its retry. */
  async function repeatRevokedApproval() {
    const decision = await run(Effect.gen(approveWithoutAccess));

    await reconnect();

    const retry = await run(retryDeniedDecision(decision));

    expectCommittedDenial(retry, forbidden, deniedDecision);
  }

  test(
    "reserve a request key only for the control that revoked the grant",
    inDatabase(Effect.gen(reserveRevokingControl)),
  );
}

/** Confirm that the expired launch reaches a terminal state before disconnecting. */
function* startExpiredPlan() {
  const api = yield* listen(
    withSettings(yield* setup, {
      expiresAt: 1,
    }),
  );

  const response = yield* post(api.server, "/v1/start", start);

  const current = yield* api.status({
    params: key,
  });

  expectTerminalDenial(response, current, forbidden, "failed");
}

/** Expect a bare refusal and a failed run, not a successful receipt. */
function expectTerminalDenial(
  reply: Reply,
  current: typeof Status.Type,
  refusal: Reply,
  phase: Phase,
) {
  expect(reply).toEqual(refusal);
  expect(current.phase).toBe(phase);
}

/** Retry the same key with the host's normal expiration policy. */
function* retryDeniedStart() {
  return yield* retryDenied(yield* operatorSession(), "/v1/start", start);
}

/** Retry a denied command on a new listener and read committed state after the reply. */
const retryDenied = Effect.fn(function* (
  binding: ClientSession,
  route: string,
  payload:
    /** A new execution submitted under the caller's identity. */
    | typeof Start.Type
    /** An approval or rejection for the current gate. */
    | typeof Decision.Type,
) {
  const api = yield* listen(binding);

  const response = yield* post(api.server, route, payload);

  const persisted = yield* counts;

  return {
    response,
    persisted,
  };
});

/** Check that recovering access did not repeat the failed transition. */
function expectCommittedDenial(
  retry: Effect.Success<ReturnType<typeof retryDenied>>,
  refusal: Reply,
  expected: PersistedCounts,
) {
  expect(retry.response).toEqual(refusal);
  expect(retry.persisted).toEqual(expected);
}

/** Capture the exact decision that committed the revocation. */
function* approveWithoutAccess() {
  const api = yield* listen(yield* setup);

  const lead = yield* listen(changeAuthority(yield* approverSession(), "access"));

  const { ticket } = yield* api.start({
    payload: start,
  });

  const decision = answer(ticket, "approve");

  const response = yield* post(lead.server, "/v1/decisions", decision);

  const current = yield* api.status({
    params: key,
  });

  expectTerminalDenial(response, current, forbidden, "failed");

  return decision;
}

/** Submit the original decision under a fresh, fully authorized credential. */
const retryDeniedDecision = Effect.fn(function* (decision: typeof Decision.Type) {
  return yield* retryDenied(yield* approverSession(), "/v1/decisions", decision);
});

/** Retry the revocation, then reuse a refused pause key to stop the same execution. */
function* reserveRevokingControl() {
  const operator = yield* setup;

  const api = yield* listen(operator);

  const lead = yield* listen(yield* approverSession());

  const revoked = yield* listen(changeAuthority(operator, "access"));

  const { ticket } = yield* api.start({
    payload: start,
  });

  const approved = yield* lead.decide({
    payload: answer(ticket, "approve"),
  });

  const pause = control(approved.ticket, "pause");

  const revocation = yield* post(revoked.server, "/v1/control", pause);

  expectDenialReply(revocation, forbidden);

  const retry = yield* post(api.server, "/v1/control", pause);

  const afterRetry = yield* counts;

  expectCommittedDenial(
    {
      response: retry,
      persisted: afterRetry,
    },
    forbidden,
    revokedPause,
  );

  // Only the first pause revoked the grant. A later refusal cannot consume the stop key.
  const cancel = control(approved.ticket, "cancel");

  const refused = {
    ...pause,
    requestId: cancel.requestId,
  };

  const later = yield* post(api.server, "/v1/control", refused);

  const afterRefusal = yield* counts;

  expectCommittedDenial(
    {
      response: later,
      persisted: afterRefusal,
    },
    forbidden,
    revokedPause,
  );

  const stopped = yield* api.control({
    payload: cancel,
  });

  const current = yield* api.status({
    params: key,
  });

  expectTerminalStatus(current, stopped.ticket, "cancelled");
}

/**
 * Compare the full refusal, including the body visible to the caller.
 * @param observed - HTTP response.
 * @param expected - Required refusal.
 * @returns Nothing; a mismatch fails the test.
 */
function expectDenialReply(observed: Reply, expected: Reply) {
  expect(observed).toEqual(expected);
}

/** Require the terminal phase at the exact ticket returned by the command. */
function expectTerminalStatus(current: typeof Status.Type, ticket: Ticket, phase: Phase) {
  expect(current).toMatchObject({
    phase,
    ticket,
  });
}

/** Withdraw task access before the first receipt and before disclosing it again. */
function taskRevocation({ run, reconnect }: ScenarioContext) {
  test(
    "reject a frozen profile that loses write capability during approval lookup",
    loseProfileDuringLookup,
  );

  /** Freeze a profile, remove its write permission during lookup and retry after reconnect. */
  async function loseProfileDuringLookup() {
    const denied = await run(Effect.gen(startWithChangedProfile));

    expectDenialReply(denied, forbidden);

    await reconnect();

    const denials = await run(denialHistory(start.requestId));

    expectProfileDenial(denials, start.taskId);

    const recovery = await run(recoverLaunch);

    expectCleanRetry(recovery, emptyJournal, noWrites, 1);
  }

  test.each(expiringGrants)(
    "deny a new start when the task grant expires during $phase",
    expireNewTaskGrant,
  );

  /** Confirm the denial survives reconnect while the original command remains retryable. */
  async function expireNewTaskGrant({ revoke, payload }: (typeof expiringGrants)[number]) {
    const denied = await run(startWithoutTaskGrant(revoke, payload));

    expectDenialReply(denied, forbidden);

    await reconnect();

    const history = await run(auditHistory(start.requestId, auditor));

    expectTaskDenial(history, start.taskId, owner, isolatedDenial);

    const recovery = await run(recoverLaunch);

    expectCleanRetry(recovery, emptyJournal, noWrites, 1);
  }

  test.each(disclosureCases)(
    "hide $name when the task grant expires during approval lookup",
    expireReplayGrant,
  );

  /** Withhold the prior result during revocation, then recover the same receipt once authorized. */
  async function expireReplayGrant({ payload, taskId }: (typeof disclosureCases)[number]) {
    const { first, denied } = await run(retryWithoutTaskGrant(payload, taskId));

    expectDenialReply(denied, forbidden);

    await reconnect();

    const restored = await run(recoverOriginalStart);

    expectTaskDenial(restored.history, taskId, owner, isolatedDenial);

    expectPendingPlan(restored.pending, first.ticket, launchOnly);

    expectReceipt(restored.retry, first);
  }
}

/** Require one attributable denial and no grant to see an earlier request. */
function expectTaskDenial(
  rows: History,
  taskId: string,
  actor: typeof owner,
  expected: typeof isolatedDenial,
) {
  expect(rows.at(-1)).toMatchObject({
    project_id: actor.projectId,
    actor_id: actor.actorId,
    action: "execution.start",
    event: "start",
    result: "denied",
    reason: "grant",
    target: taskId,
    policy: "v2",
  });

  expect(deniedEntries(rows)).toHaveLength(expected.count);
  expect(disclosures(rows)).toEqual(expected.disclosures);
}

/** The denied attempt left neither a journal receipt nor an approval or public command. */
function expectCleanRetry(
  recovery: Effect.Success<typeof recoverLaunch>,
  stored: typeof emptyJournal,
  expected: PersistedCounts,
  cursor: number,
) {
  expect(recovery.stored).toEqual(stored);
  expect(recovery.persisted).toEqual(expected);
  expect(recovery.retry.ticket.cursor).toBe(cursor);
}

/** Require a pending plan at its original version without an intervening decision. */
function expectPendingPlan(
  plan: Effect.Success<typeof pendingPlan>,
  ticket: Ticket,
  expected: PersistedCounts,
) {
  expect(plan.current).toMatchObject({
    phase: "waiting",
    ticket,
  });
  expect(plan.persisted).toEqual(expected);
}

/** Start while the host removes write capability from an otherwise valid profile. */
function* startWithChangedProfile() {
  const api = yield* listen(changeProfileDuringLookup(yield* setup));

  return yield* post(api.server, "/v1/start", start);
}

/** Attribute the authorization failure to the frozen task and changed profile. */
function expectProfileDenial(denials: History, taskId: string) {
  expect(denials).toMatchObject([
    {
      target: taskId,
      reason: "profile",
      event: "start",
    },
  ]);
}

/** Select a missing profile to prove that grant loss takes precedence over lookup errors. */
function missingProfile() {
  return {
    ...start,
    profile: "missing",
  };
}

/** Use resolvable settings to reach the approval lookup. */
function configuredLaunch() {
  return start;
}

/** Each expiry case binds the request that reaches the selected authorization boundary. */
const expiringGrants = [
  {
    phase: "preparation",
    revoke: revokeTaskDuringPreparation,
    payload: missingProfile,
  },
  {
    phase: "approval lookup",
    revoke: revokeDuringLookup,
    payload: configuredLaunch,
  },
];

/** Submit the launch using the host that revokes the grant at the scenario boundary. */
const startWithoutTaskGrant = Effect.fn(function* (
  revoke: typeof revokeTaskDuringPreparation,
  payload: (typeof expiringGrants)[number]["payload"],
) {
  const binding = yield* setup;

  const api = yield* listen(revoke(binding, start.taskId));

  return yield* post(api.server, "/v1/start", payload());
});

const disclosureCases = [
  {
    name: "the receipt",
    payload: start,
    taskId: start.taskId,
  },
  {
    name: "a conflict on the original task",
    payload: otherTask,
    taskId: start.taskId,
  },
  {
    name: "a conflict on the submitted task",
    payload: otherTask,
    taskId: otherTask.taskId,
  },
];

/** Reuse one request key with either the original task or a different submitted task. */
const retryWithoutTaskGrant = Effect.fn(function* (payload: typeof Start.Type, taskId: string) {
  const binding = yield* setup;

  const api = yield* listen(binding);

  const first = yield* api.start({
    payload: start,
  });

  const restricted = yield* listen(revokeDuringLookup(binding, taskId));

  const denied = yield* post(restricted.server, "/v1/start", payload);

  return {
    first,
    denied,
  };
});

/** Capture the authorization record and waiting plan before issuing another retry. */
const recoverOriginalStart = Effect.gen(function* () {
  const history = yield* auditHistory(start.requestId, auditor);

  const pending = yield* pendingPlan;

  const api = yield* listen(yield* operatorSession());

  const retry = yield* api.start({
    payload: start,
  });

  return {
    history,
    pending,
    retry,
  };
});

/** Expire credentials while the host resolves settings or authority. */
function sessionRevocation({ inDatabase }: ScenarioContext) {
  test(
    "deny a launch when session access expires during preparation",
    inDatabase(Effect.gen(revokePreparingLaunch)),
  );

  test(
    "deny configuration when session access expires during preparation",
    inDatabase(Effect.gen(revokePreparingConfiguration)),
  );

  test(
    "deny a decision when session access expires during authority lookup",
    inDatabase(Effect.gen(revokeApproverDuringLookup)),
  );

  test(
    "hide absent runs and executions after role loss",
    inDatabase(Effect.gen(hideExecutionAfterRoleLoss)),
  );

  test.each(ledgerRefusals)(
    "keep the approval ledger's refusal of $name",
    /** Bind the refused action to this test's database. */
    function refuseAction(refusal) {
      return inDatabase(keepLedgerRefusal(refusal))();
    },
  );
}

/** Try the same launch before and after restoring session access. */
function* revokePreparingLaunch() {
  const binding = yield* setup;

  const api = yield* listen(revokeDuringPreparation(binding));

  const denied = yield* post(api.server, "/v1/start", start);

  expectDenialReply(denied, forbidden);

  const history = yield* denialHistory(start.requestId);

  expectForbiddenStart(history, owner.actorId);

  const persisted = yield* counts;

  expectPersistedCounts(persisted, noWrites);

  const restored = yield* listen(binding);

  const retry = yield* restored.start({
    payload: start,
  });

  expectReceiptCursor(retry, 1);
}

/** Require the authenticated operator on the denied launch. */
function expectForbiddenStart(history: History, actor: string) {
  expect(history).toMatchObject([
    {
      actor_id: actor,
      event: "start",
      reason: "forbidden",
    },
  ]);
}

/** Attempt to read settings through the same session revocation boundary. */
function* revokePreparingConfiguration() {
  const api = yield* listen(revokeDuringPreparation(yield* setup));

  const denied = yield* raw(api.server, config);

  expectDenialReply(denied, forbidden);
}

/** Withdraw review access on the live authority lookup for a pending plan. */
function* revokeApproverDuringLookup() {
  const api = yield* listen(yield* setup);

  const { ticket } = yield* api.start({
    payload: start,
  });

  const lead = yield* listen(revokeDuringDecision(yield* approverSession()));

  const payload = answer(ticket, "approve");

  const denied = yield* post(lead.server, "/v1/decisions", payload);

  expectDenialReply(denied, forbidden);

  const history = yield* denialHistory(payload.requestId);

  expectDeniedApproval(history, initial.approverId);

  const persisted = yield* counts;

  expectPersistedCounts(persisted, launchOnly);
}

/** Attribute the denied decision to the authenticated reviewer. */
function expectDeniedApproval(history: History, actor: string) {
  expect(history).toMatchObject([
    {
      actor_id: actor,
      event: "approve",
      result: "denied",
    },
  ]);
}

/** Compare the same denied decisions and controls for real and absent targets. */
function* hideExecutionAfterRoleLoss() {
  const operator = yield* setup;

  const api = yield* listen(operator);

  const { ticket } = yield* api.start({
    payload: start,
  });

  const former = yield* listen(changeAuthority(yield* approverSession(), "role"));

  const revoked = yield* listen(changeAuthority(operator, "role"));

  for (const [server, route, payload] of [
    [former.server, "/v1/decisions", answer(ticket, "approve")],
    [revoked.server, "/v1/control", control(ticket, "cancel")],
  ] as const) {
    for (const target of [
      {},
      {
        runId: "RUN-absent",
      },
      {
        executionId: "EXEC-absent",
      },
    ]) {
      const denied = yield* post(server, route, {
        ...payload,
        ...target,
      });

      expectDenialReply(denied, forbidden);
    }

    const history = yield* denialHistory(payload.requestId);

    expectIndistinguishableDenials(history, payload.actorId, payload.action, 3);
  }

  const persisted = yield* counts;

  expectPersistedCounts(persisted, launchOnly);
}

/** Each target must produce a separate denial with the same actor and action. */
function expectIndistinguishableDenials(
  history: History,
  actor: string,
  action: string,
  attempts: number,
) {
  expect(history).toHaveLength(attempts);

  for (const entry of history) {
    expect(entry).toMatchObject({
      actor_id: actor,
      event: action,
    });
  }
}

const ledgerRefusals = [
  {
    name: "an approval",
    action: "approve",
    isApproved: false,
    event: "approve",
  },
  {
    name: "a cancellation of a waiting plan",
    action: "cancel",
    isApproved: false,
    event: "cancel",
  },
  {
    name: "a cancellation of approved work",
    action: "cancel",
    isApproved: true,
    event: "cancel",
  },
  {
    name: "a pause of approved work",
    action: "pause",
    isApproved: true,
    event: "retry",
  },
] as const;

/** Refuse an action after its caller loses the role, then look for the approval ledger's own entry. */
const keepLedgerRefusal = Effect.fn(function* ({
  action,
  isApproved,
  event,
}: (typeof ledgerRefusals)[number]) {
  const operator = yield* setup;

  const approver = yield* approverSession();

  const api = yield* listen(operator);

  const lead = yield* listen(approver);

  const launch = yield* api.start({
    payload: start,
  });

  const { ticket } = isApproved
    ? yield* lead.decide({
        payload: answer(launch.ticket, "approve"),
      })
    : launch;

  const [binding, route, payload] =
    action === "approve"
      ? [approver, "/v1/decisions", answer(ticket, action)]
      : [operator, "/v1/control", control(ticket, action)];

  const former = yield* listen(changeAuthority(binding, "role"));

  const refused = yield* post(former.server, route, payload);

  expectDenialReply(refused, forbidden);

  // The ledger files its entry under the launch key, apart from the refusal of this command.
  const denials = yield* denialHistory(start.requestId);

  expectLedgerRefusal(denials, payload.actorId, event);
});

/** A rolled back refusal would leave no trace of the approval check. */
function expectLedgerRefusal(denials: History, actor: string, event: string) {
  expect(denials).toMatchObject([
    {
      actor_id: actor,
      event,
      reason: "forbidden",
    },
  ]);
}

/** Compare committed identities with changed live assignments after reconnect. */
function approvalIdentity({ run, reconnect }: ScenarioContext) {
  test(
    "deny a former approver before a decision, version conflict and replay",
    reassignPendingPlan,
  );

  /** Remove the reviewer before any decision, restore the assignment, then remove it again. */
  async function reassignPendingPlan() {
    const ticket = await run(attemptFormerDecisions);

    await reconnect();

    await run(rejectAfterReassignment(ticket));
  }

  test(
    "attribute revocation to the consumed approval despite a changed live ID",
    revokeOriginalApproval,
  );

  /** Replace the live approval ID before pause, then check the original intent after reconnect. */
  async function revokeOriginalApproval() {
    const { ticket, denied } = await run(pauseWithDriftedId);

    expectDenialReply(denied, forbidden);

    await reconnect();

    const result = await run(retryRevokedPause(ticket));

    expectConsumedIntent(result.intents, /^APPROVAL-/u, /^OP-/u);

    expectStaleRevocation(
      result.intents[0],
      result.history,
      start.executionId,
      initial.policy,
      "revoked",
    );

    expectReadyTicket(result.current, ticket);

    expectDenialReply(result.denied, forbidden);

    expectPersistedCounts(result.persisted, revokedPause);
  }

  /** Bind revocation to the consumed approval, never the substituted ID. */
  function expectStaleRevocation(
    intent:
      /** The approval already used by the execution. */
      | ConsumedIntent
      /** The recorded intent could not be found. */
      | undefined,
    history: History,
    target: string,
    policy: string,
    status: string,
  ) {
    expect(intent?.status).toBe(status);
    expect(history.at(-1)).toMatchObject({
      event: "retry",
      result: "denied",
      reason: "stale",
      approval_id: intent?.approval_id,
      operation_id: intent?.operation_id,
      target,
      policy,
    });
  }

  /** Withhold the pause without advancing the previously approved ticket. */
  function expectReadyTicket(current: typeof Status.Type, ticket: Ticket) {
    expect(current).toMatchObject({
      phase: "ready",
      ticket,
    });
  }

  test(
    "find each initial grant by its own request ID before any action replay",
    inspectFirstGrants,
  );

  /** Read initial grants after cancellation without first replaying any action. */
  async function inspectFirstGrants() {
    const commands = await run(runToCancellation);

    await reconnect();

    await run(readCommandGrants(commands));
  }
}

/** Require exactly one intent and well-formed identifiers before comparing its audit trail. */
function expectConsumedIntent(
  rows: Effect.Success<typeof consumedIntents>,
  approval: RegExp,
  operation: RegExp,
) {
  expect(rows).toMatchObject([
    {
      approval_id: expect.stringMatching(approval),
      operation_id: expect.stringMatching(operation),
    },
  ]);
}

/** Try rejection, approval and a stale rejection with the replaced identity. */
const attemptFormerDecisions = Effect.gen(function* () {
  const api = yield* listen(yield* setup);

  const former = yield* formerApprover;

  const { ticket } = yield* api.start({
    payload: start,
  });

  const reject = answer(ticket, "reject");

  for (const payload of [
    reject,
    answer(ticket, "approve"),
    {
      ...reject,
      expectedVersion: 2,
    },
  ]) {
    const reply = yield* post(former.server, "/v1/decisions", payload);

    expectDenialReply(reply, forbidden);
  }

  return ticket;
});

/** Keep rejection available to the assignee even after write access is lost. */
const rejectAfterReassignment = Effect.fn(function* (ticket: Ticket) {
  const pending = yield* pendingPlan;

  expectPendingPlan(pending, ticket, launchOnly);

  const payload = answer(ticket, "reject");

  const denials = yield* denialHistory(payload.requestId);

  expectDecisionOrder(denials, ["reject", "approve", "reject"]);

  const lead = yield* listen(changeAuthority(yield* approverSession(), "access"));

  const result = yield* lead.decide({
    payload,
  });

  expectReceiptCursor(result, 2);

  const rejection = yield* rejectionHistory(payload.requestId);

  expectRejectionGrant(
    rejection.history,
    rejection.operation,
    initial.approverId,
    /^OP-/u,
    /^APPROVAL-/u,
  );

  const former = yield* formerApprover;

  const replay = yield* post(former.server, "/v1/decisions", payload);

  const changed = yield* post(former.server, "/v1/decisions", answer(ticket, "approve"));

  expectDenialReply(replay, forbidden);

  expectDenialReply(changed, forbidden);

  const persisted = yield* counts;

  expectPersistedCounts(persisted, deniedDecision);
});

/** Keep the denied action distinct from the final successful rejection. */
function decisionEvent(row: Entry) {
  return row.event;
}

/** Preserve repeated decisions and their order. */
function decisionEvents(rows: History) {
  return rows.map(decisionEvent);
}

/** Require one denial for each earlier decision in request order. */
function expectDecisionOrder(denials: History, actions: string[]) {
  expect(decisionEvents(denials)).toEqual(actions);
}

/** Compare a decision's audit identity with the original journal operation. */
const rejectionHistory = Effect.fn(function* (requestId: string) {
  const sql = yield* SqlClient.SqlClient;

  const [launch] = yield* sql`select event->>'operationId' as operation_id
    from tessera_journal where sequence=1`;

  const history = yield* auditHistory(requestId, auditor);

  return {
    history,
    operation: launch?.operation_id,
  };
});

/** The rejection belongs to the reassigned reviewer and the original operation. */
function expectRejectionGrant(
  history: History,
  operation: unknown,
  actor: string,
  operationId: RegExp,
  approvalId: RegExp,
) {
  expect(operation).toMatch(operationId);
  expect(history.at(-1)).toMatchObject({
    actor_id: actor,
    action: "execution.reject",
    event: "reject",
    result: "allowed",
    approval_id: expect.stringMatching(approvalId),
    operation_id: operation,
  });
}

/** Present a different approval after the original plan has been accepted. */
const pauseWithDriftedId = Effect.gen(function* () {
  const binding = yield* setup;

  const api = yield* listen(binding);

  const lead = yield* listen(yield* approverSession());

  const { ticket } = yield* api.start({
    payload: start,
  });

  const approved = yield* lead.decide({
    payload: answer(ticket, "approve"),
  });

  const drift = yield* listen(
    changeAuthority(binding, {
      approvalId: "APPROVAL-other",
    }),
  );

  const pause = control(approved.ticket, "pause");

  const denied = yield* post(drift.server, "/v1/control", pause);

  return {
    ticket: approved.ticket,
    denied,
  };
});

/** Capture the committed revocation before retrying with valid authority facts. */
const retryRevokedPause = Effect.fn(function* (ticket: Ticket) {
  const intents = yield* consumedIntents;

  const history = yield* auditHistory(start.requestId, auditor);

  const api = yield* listen(yield* operatorSession());

  const current = yield* api.status({
    params: key,
  });

  const denied = yield* post(api.server, "/v1/control", control(ticket, "pause"));

  const persisted = yield* counts;

  return {
    intents,
    history,
    current,
    denied,
    persisted,
  };
});

/** Look up each command by its own request key, independently of the launch audit. */
const readCommandGrants = Effect.fn(function* ({ decision, pause, resume, cancel }: PriorRun) {
  const intents = yield* consumedIntents;

  expectConsumedIntent(intents, /^APPROVAL-/u, /^OP-/u);

  for (const command of [decision, pause, resume, cancel]) {
    const rows = yield* auditHistory(command.requestId, auditor);

    const intent = intents[0];

    expectCommandGrant(rows, {
      actor_id: command.actorId,
      action: expectedAction(command.action),
      event: command.action,
      target: start.executionId,
      policy: initial.policy,
      approval_id: intent?.approval_id,
      operation_id: intent?.operation_id,
      result: "allowed",
      reason: "allow",
    });
  }

  const persisted = yield* counts;

  expectPersistedCounts(persisted, cancelledRun);
});

/**
 * Build the expected audit action independently of the persistence adapter.
 * @param action - Command name before recording a grant or replay.
 * @returns The execution action, distinct from the replay event.
 */
function expectedAction(action: string) {
  return "execution." + action;
}

/**
 * Require exactly one grant with the scenario's operation and approval identity.
 * @param observed - Audit rows for this command and event.
 * @param expected - Fields that must match the one recorded grant.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectCommandGrant(observed: History, expected: object) {
  expect(observed).toMatchObject([expected]);
}

/** Check audit rollback and the identity used to store denials. */
function auditTransactions({ run, reconnect }: ScenarioContext) {
  test("roll back approval and intent when the command audit fails", rollBackFailedDecisionAudit);

  /** Interrupt the final audit write, reconnect and retry the exact approval. */
  async function rollBackFailedDecisionAudit() {
    const { ticket, response } = await run(interruptDecisionAudit);

    expectDenialReply(response, unavailable);

    await reconnect();

    await run(retryAfterAuditFailure(ticket));
  }

  test(
    "keep a stale authority denial under the original request after reconnect",
    retainOriginalAuditKey,
  );

  /** Drift the request ID during authority lookup and compare both histories after reconnect. */
  async function retainOriginalAuditKey() {
    const reply = await run(startWithDriftedRequest);

    expectDenialReply(reply, forbidden);

    await reconnect();

    const { original, foreign, persisted } = await run(requestHistories);

    expectOriginalDenial(original, foreign, owner.actorId, []);

    expectPersistedCounts(persisted, launchOnly);
  }

  /** Store the stale denial under the launch key without creating a foreign record. */
  function expectOriginalDenial(
    original: History,
    foreign: History,
    actor: string,
    foreignEntries: readonly [],
  ) {
    expect(original).toMatchObject([
      {
        actor_id: actor,
        event: "start",
        result: "allowed",
      },
      {
        actor_id: actor,
        event: "request",
        result: "denied",
        reason: "stale",
      },
    ]);
    expect(foreign).toEqual(foreignEntries);
  }
}

/** Fail the decision-specific audit insert inside the original transaction. */
const interruptDecisionAudit = Effect.gen(function* () {
  const api = yield* listen(yield* setup);

  const lead = yield* listen(yield* approverSession());

  const { ticket } = yield* api.start({
    payload: start,
  });

  const sql = yield* SqlClient.SqlClient;

  yield* sql`alter table tessera_audit add constraint reject_answer check(request_id <> 'REQUEST-answer')`;

  const response = yield* post(lead.server, "/v1/decisions", answer(ticket, "approve"));

  return {
    ticket,
    response,
  };
});

/** Check both audit keys and the waiting state before lifting the fault. */
const retryAfterAuditFailure = Effect.fn(function* (ticket: Ticket) {
  const pending = yield* pendingPlan;

  expectPendingPlan(pending, ticket, launchOnly);

  const payload = answer(ticket, "approve");

  const decision = yield* auditHistory(payload.requestId, auditor);

  const launch = yield* auditHistory(start.requestId, auditor);

  expectRolledBackAudit(decision, launch, "pending", []);

  const sql = yield* SqlClient.SqlClient;

  yield* sql`alter table tessera_audit drop constraint reject_answer`;

  const lead = yield* listen(yield* approverSession());

  const retry = yield* lead.decide({
    payload,
  });

  expectReceiptCursor(retry, 2);

  const persisted = yield* counts;

  expectPersistedCounts(persisted, approvedPlan);
});

/** Preserve only the start and pending request when the approval audit rolls back. */
function expectRolledBackAudit(
  decision: History,
  launch: History,
  result: string,
  decisionEntries: readonly [],
) {
  expect(decision).toEqual(decisionEntries);
  expect(launch).toMatchObject([
    {
      event: "start",
    },
    {
      event: "request",
      result,
    },
  ]);
}

const otherRequest = "REQUEST-other";

/** Keep the submitted request unchanged and substitute only the live request ID. */
const startWithDriftedRequest = Effect.gen(function* () {
  const api = yield* listen(
    changeAuthority(yield* setup, {
      requestId: otherRequest,
    }),
  );

  return yield* post(api.server, "/v1/start", start);
});

/** Read the original and substituted keys under the same auditor. */
const requestHistories = Effect.gen(function* () {
  const original = yield* auditHistory(start.requestId, auditor);

  const foreign = yield* auditHistory(otherRequest, auditor);

  const persisted = yield* counts;

  return {
    original,
    foreign,
    persisted,
  };
});

/** Exercise access checks on both sides of the run lock. */
function startConflicts({ run, reconnect }: ScenarioContext) {
  test(
    "hide a version conflict when the task grant expires during a run lock wait",
    revokeWhileLocked,
  );

  /** Revoke a waiting writer's grant before it can read the conflict. */
  async function revokeWhileLocked() {
    const { ticket, response } = await run(attemptBlockedStart);

    expectDenialReply(response, forbidden);

    await reconnect();

    const history = await run(auditHistory(staleStart.requestId, auditor));

    expectTaskDenial(history, start.taskId, owner, isolatedDenial);

    const pending = await run(pendingPlan);

    expectPendingPlan(pending, ticket, launchOnly);
  }

  test(
    "retain start authorization across a version conflict without reserving the key",
    reuseConflictedKeys,
  );

  /** Attempt two invalid versions and reuse their keys for fresh runs after reconnect. */
  async function reuseConflictedKeys() {
    await run(Effect.gen(conflictingStarts));

    await reconnect();

    await run(Effect.gen(retryConflictingStarts));
  }
}

/** Start a competing writer and withdraw its grant while PostgreSQL still blocks it. */
const attemptBlockedStart = Effect.gen(function* () {
  const binding = yield* setup;

  const grant = sessionGrant();

  /** Resolve the task grant after the writer has acquired the lock. */
  function isRevoked() {
    return !grant.allow();
  }

  const authorize = taskGrant(binding.guided, start.taskId, isRevoked);

  const api = yield* listen({
    ...binding,
    guided: {
      ...binding.guided,
      authorize,
    },
  });

  const first = yield* api.start({
    payload: start,
  });

  const sql = yield* SqlClient.SqlClient;

  /** Keep the row locked until the request reaches its database wait. */
  function* blockWriter() {
    yield* sql`select version from tessera_runs where project_id=${key.projectId} and run_id=${key.runId} for update`;

    const request = yield* Effect.forkScoped(post(api.server, "/v1/start", staleStart));

    yield* waitForQuery("blocked");

    grant.revoke();

    return request;
  }

  // Joining inside the transaction would wait on the lock held by this very client.
  const writer = yield* sql.withTransaction(Effect.gen(blockWriter));

  const response = yield* Fiber.join(writer);

  return {
    ticket: first.ticket,
    response,
  };
});

const conflictingLaunches = [staleStart, secondExecution];

/** Try a stale start and an execution that cannot yet follow the first one. */
function* conflictingStarts() {
  const api = yield* listen(yield* setup);

  yield* api.start({
    payload: start,
  });

  for (const payload of conflictingLaunches) {
    const reply = yield* post(api.server, "/v1/start", payload);

    expectConflict(reply, "version");
  }
}

/** Require the same status and conflict reason across command routes. */
function expectConflict(
  reply: Reply,
  reason:
    /** The execution has advanced since the submitted version. */
    | "version"
    /** The request key already belongs to a different command. */
    | "request",
) {
  expect(reply.status).toBe(409);
  expect(JSON.parse(reply.text)).toEqual({
    _tag: "Conflict",
    reason,
  });
}

/** Check the durable grants before reusing either uncommitted key. */
function* retryConflictingStarts() {
  for (const { requestId } of conflictingLaunches) {
    const rows = yield* auditHistory(requestId, auditor);

    expectStartGrant(rows, owner.actorId, start.taskId);
  }

  const persisted = yield* counts;

  expectPersistedCounts(persisted, launchOnly);

  const api = yield* listen(yield* operatorSession());

  for (const { requestId } of conflictingLaunches) {
    const runId = "RUN-" + requestId;

    const payload = S.decodeUnknownSync(Start)({
      ...start,
      requestId,
      runId,
    });

    const started = yield* api.start({
      payload,
    });

    expectNewRun(started, runId);
  }
}

/** Require one authorized start per key despite the unapplied transition. */
function expectStartGrant(rows: History, actor: string, taskId: string) {
  expect(rows).toMatchObject([
    {
      actor_id: actor,
      action: "execution.start",
      target: taskId,
      policy: "v1",
      event: "start",
      result: "allowed",
      reason: "allow",
    },
  ]);
}

/** Rule out accidental reuse of the earlier run's ticket. */
function expectNewRun(receipt: Receipt, runId: string) {
  expect(receipt.ticket.runId).toBe(runId);
}

/** Require a fresh, durable grant before replaying a command. */
function replayGrants({ run, reconnect, inDatabase }: ScenarioContext) {
  test("retain replay authorization after reconnect without issuing new receipts", reauditReplays);

  /** Replay three command types, then read the persisted grants with a fresh connection. */
  async function reauditReplays() {
    const commands = await run(replayCommands);

    await reconnect();

    await run(readReplayGrants(commands));
  }

  test(
    "withhold a receipt when replay authorization cannot be recorded",
    inDatabase(Effect.gen(failReplayAudit)),
  );
}

/** Retry under the original identities after both the approval and the pause have committed. */
const replayCommands = Effect.gen(function* () {
  const api = yield* listen(yield* setup);

  const lead = yield* listen(yield* approverSession());

  const first = yield* api.start({
    payload: start,
  });

  const { decision, approved, pause, paused } = yield* approveAndPause(api, lead, first.ticket);

  const launch = yield* api.start({
    payload: start,
  });

  expectReceipt(launch, first);

  const approval = yield* lead.decide({
    payload: decision,
  });

  expectReceipt(approval, approved);

  const control = yield* api.control({
    payload: pause,
  });

  expectReceipt(control, paused);

  return [start, decision, pause];
});

/** Locate the grant consumed by the first successful approval. */
function isConsumed(entry: Entry) {
  return entry.result === "consumed";
}

/** Use the persisted approval as the reference for later replay grants. */
function consumedApproval(history: History) {
  return history.find(isConsumed);
}

/** Identify replay grants without counting the original authorization. */
function isReplay(entry: Entry) {
  return entry.event === "replay";
}

/** Keep all replay attempts so a duplicate authorization is observable. */
function replayEntries(history: History) {
  return history.filter(isReplay);
}

/** A launch may have a different operation ID from the accepted decision. */
const readReplayGrants = Effect.fn(function* (commands: Effect.Success<typeof replayCommands>) {
  const history = yield* auditHistory(start.requestId, auditor);

  const approval = consumedApproval(history);

  expectApprovalIds(approval, /^APPROVAL-/u, /^OP-/u);

  for (const input of commands) {
    const rows = yield* auditHistory(input.requestId, auditor);

    const action = "action" in input ? input.action : "start";

    const operation = action === "start" ? expect.stringMatching(/^OP-/u) : approval?.operation_id;

    expectCommandGrant(replayEntries(rows), {
      actor_id: input.actorId,
      action: expectedAction(action),
      approval_id: approval?.approval_id,
      operation_id: operation,
      target: start.executionId,
      policy: initial.policy,
      result: "allowed",
    });
  }

  const persisted = yield* counts;

  expectPersistedCounts(persisted, pausedRun);
});

/** Require a consumed approval with both durable identifiers. */
function expectApprovalIds(
  approval:
    /** The approval recorded in the audit trail. */
    | Entry
    /** The expected audit entry was absent. */
    | undefined,
  approvalId: RegExp,
  operationId: RegExp,
) {
  expect(approval).toMatchObject({
    approval_id: expect.stringMatching(approvalId),
    operation_id: expect.stringMatching(operationId),
  });
}

/** Fail the replay audit, restore writes and request the same receipt again. */
function* failReplayAudit() {
  const api = yield* listen(yield* setup);

  const first = yield* api.start({
    payload: start,
  });

  const sql = yield* SqlClient.SqlClient;

  yield* sql`alter table tessera_audit add constraint reject_replay check(event <> 'replay')`;

  const failure = yield* post(api.server, "/v1/start", start);

  expectDenialReply(failure, unavailable);

  yield* sql`alter table tessera_audit drop constraint reject_replay`;

  const replay = yield* api.start({
    payload: start,
  });

  expectReceipt(replay, first);

  const persisted = yield* counts;

  expectPersistedCounts(persisted, launchOnly);
}

/** Withdraw one grant while the database still holds the audit entry of an allowed release. */
function auditRevocation({ inDatabase }: ScenarioContext) {
  test.each(protectedReads)(
    "withhold $name when access ends during its audit",
    /** Bind the selected route to this test's database. */
    function revokeRead({ target }) {
      return inDatabase(withholdRead(target))();
    },
  );

  test.each(replayRevocations)(
    "withhold a replay when $name ends during its audit",
    /** Bind the selected grant to this test's database. */
    function revokeReplay({ withdraw }) {
      return inDatabase(withholdReplay(withdraw))();
    },
  );

  test.each(conflictRevocations)(
    "hide a key conflict when $name",
    /** Bind the selected grant to this test's database. */
    function revokeConflict({ withdraw, reason }) {
      return inDatabase(withholdConflict(withdraw, reason))();
    },
  );

  test(
    "withhold an artifact when access ends during its audit",
    inDatabase(Effect.gen(withholdArtifact)),
  );

  test(
    "withhold a status when its audit or the late refusal cannot be recorded",
    inDatabase(Effect.gen(failReadAudit)),
  );

  test(
    "withhold a committed launch when access ends before its receipt is stored",
    inDatabase(Effect.gen(withholdLaunch)),
  );

  test(
    "withhold a committed launch when its late refusal cannot be recorded",
    inDatabase(Effect.gen(failLaunchDenial)),
  );

  test(
    "hide a version conflict when access ends during its audit",
    inDatabase(Effect.gen(withholdVersion)),
  );

  test(
    "hide a version conflict when another command takes its key before the reply",
    inDatabase(Effect.gen(withholdReusedVersion)),
  );

  test.each(decisionRevocations)(
    "roll back a decision when $name",
    /** Bind the selected grant to this test's database. */
    function revokeDecision({ withdraw, reason }) {
      return inDatabase(withholdDecision(withdraw, reason))();
    },
  );

  test.each(["cancel", "pause"] as const)(
    "roll back a %s when access ends during its audit",
    /** Bind the selected control to this test's database. */
    function revokeControl(action) {
      return inDatabase(withholdControl(action))();
    },
  );

  test(
    "hide a missing profile when access ends after the lookup's last check",
    inDatabase(Effect.gen(withholdMissing)),
  );

  test(
    "withhold a committed decision when access ends before its receipt is stored",
    inDatabase(Effect.gen(withholdDecisionReceipt)),
  );
}

const protectedReads = [
  {
    name: "a loaded status",
    target: path + "/status",
  },
  {
    name: "a plan",
    target: path + "/plan",
  },
  {
    name: "a configuration",
    target: config,
  },
  {
    name: "a missing execution",
    target: path.replace("EXEC-one", "EXEC-missing") + "/status",
  },
];

/** Bind one kind of permission to a grant that the scenario can withdraw. */
type Withdrawal = (binding: ClientSession, granted: () => boolean) => ClientSession;

/** Withdraw the permission attached to the credential. */
function withdrawSession(binding: ClientSession, granted: () => boolean): ClientSession {
  return {
    ...binding,
    allow: granted,
  };
}

/** Withdraw the host's permission for the execution. */
function withdrawHost(binding: ClientSession, granted: () => boolean): ClientSession {
  return {
    ...binding,
    guided: {
      ...binding.guided,
      allow: granted,
    },
  };
}

/** Withdraw the grant on one task and leave other tasks available. */
function withdrawTask(
  binding: ClientSession,
  granted: () => boolean,
  taskId: string = start.taskId,
): ClientSession {
  /** Report the task as lost once the scenario withdraws its grant. */
  function isRevoked() {
    return !granted();
  }

  return {
    ...binding,
    guided: {
      ...binding.guided,
      authorize: taskGrant(binding.guided, taskId, isRevoked),
    },
  };
}

/** Report the loss only after the host has answered this many further lookups. */
function lossAfter(granted: () => boolean, lookups: number) {
  let lookupsLeft = lookups;

  /** Spend one lookup on every question asked after the withdrawal. */
  function isLost() {
    if (granted()) {
      return false;
    }

    lookupsLeft -= 1;

    return lookupsLeft < 0;
  }

  return isLost;
}

/**
 * Change one approval fact in the live lookup.
 * @param change - Fact that no longer matches the approval.
 * @param lookups - Lookups still answered with the old facts, whose ledger queries then rely on them.
 */
function withdrawAuthority(change: AuthorityChange, lookups = 0): Withdrawal {
  /** Count the lookups of each binding separately. */
  function withdraw(binding: ClientSession, granted: () => boolean) {
    const isLost = lossAfter(granted, lookups);

    /** Keep the resolved facts until the loss is due. */
    function currentFacts(facts: Facts) {
      return isLost() ? changedFacts(facts, change) : facts;
    }

    return transformAuthority(binding, currentFacts);
  }

  return withdraw;
}

/** Withdraw the launch profile during the final approval lookup, after its ledger check has passed. */
function withdrawProfile(binding: ClientSession, granted: () => boolean) {
  return changeProfileDuringLookup(binding, lossAfter(granted, 1));
}

const replayRevocations: readonly {
  /** Permission named in the test title. */
  name: string;
  /** Binding that loses this permission. */
  withdraw: Withdrawal;
}[] = [
  {
    name: "session access",
    withdraw: withdrawSession,
  },
  {
    name: "host access",
    withdraw: withdrawHost,
  },
  {
    name: "the task grant",
    withdraw: withdrawTask,
  },
  {
    name: "the caller's role",
    withdraw: withdrawAuthority("role"),
  },
  {
    name: "the launch profile",
    withdraw: withdrawProfile,
  },
];

/** The host now answers for another approval of the same request. */
const replacement = {
  approvalId: "APPROVAL-replacement",
};

const decisionRevocations: readonly {
  /** Moment of the loss named in the test title. */
  name: string;
  /** Binding that loses the approver's permission. */
  withdraw: Withdrawal;
  /** Reason that survives the rollback of the decision. */
  reason: string;
}[] = [
  {
    name: "access ends during its audit",
    withdraw: withdrawSession,
    reason: "forbidden",
  },
  {
    name: "the role ends after the last ledger check begins",
    withdraw: withdrawAuthority("role", 1),
    reason: "forbidden",
  },
  {
    name: "the approval is replaced during its audit",
    withdraw: withdrawAuthority(replacement),
    reason: "stale",
  },
  {
    name: "the approval is replaced after the last ledger check begins",
    withdraw: withdrawAuthority(replacement, 1),
    reason: "stale",
  },
];

/** Withdraw the task of the command already stored under the key. */
function withdrawRecorded(binding: ClientSession, granted: () => boolean) {
  return withdrawTask(binding, granted, start.taskId);
}

/** Withdraw the task named by the command that reuses the key. */
function withdrawSubmitted(binding: ClientSession, granted: () => boolean) {
  return withdrawTask(binding, granted, otherTask.taskId);
}

/** Withdraw the submitted command while the host still answers for the recorded one. */
function withdrawBetweenAnswers(binding: ClientSession, granted: () => boolean): ClientSession {
  let submittedAnswered = false;

  let withdrawn = false;

  /** Track which command the host considers once the scenario withdraws access. */
  const authorize: ClientSession["guided"]["authorize"] = (command) => {
    if (!granted()) {
      withdrawn ||= submittedAnswered && command.taskId === start.taskId;

      submittedAnswered ||= command.taskId === otherTask.taskId;
    }

    return binding.guided.authorize(command);
  };

  return {
    ...binding,
    guided: {
      ...binding.guided,
      authorize,
      /** Refuse the submitted task from the moment its answer became stale. */
      allow: (resource, action) => {
        const submitted = "taskId" in resource && resource.taskId === otherTask.taskId;

        return !(withdrawn && submitted) && binding.guided.allow(resource, action);
      },
    },
  };
}

const conflictRevocations: readonly {
  /** Lost grant and moment named in the test title. */
  name: string;
  /** Binding that loses this grant. */
  withdraw: Withdrawal;
  /** Reason stored with the late denial. */
  reason: string;
}[] = [
  {
    name: "the recorded grant ends during its audit",
    withdraw: withdrawRecorded,
    reason: "grant",
  },
  {
    name: "the submitted grant ends during its audit",
    withdraw: withdrawSubmitted,
    reason: "grant",
  },
  {
    name: "access ends during the host's last answer",
    withdraw: withdrawBetweenAnswers,
    reason: "forbidden",
  },
];

/** Withdraw access while one insert waits, by default the audit entry. */
function revokeDuringInsert<E, R>(
  request: Effect.Effect<Reply, E, R>,
  revoke: () => void,
  table: HeldTable = "tessera_audit",
) {
  return changeDuringInsert(request, Effect.sync(revoke), table);
}

/** Select the two latest entries, in the order PostgreSQL recorded them. */
const latestAudits = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<Pick<Entry, "result" | "reason">>`select result,reason from tessera_audit
    order by id desc limit 2`;

  return rows.toReversed();
});

/** Require the allowed entry to be followed by the refusal that stopped the release. */
function expectLateDenial(rows: Effect.Success<typeof latestAudits>, reason: string) {
  expect(rows).toMatchObject([
    {
      result: "allowed",
      reason: "allow",
    },
    {
      result: "denied",
      reason,
    },
  ]);
}

/** Protect one route of a started execution. */
const withholdRead = Effect.fn(function* (target: string) {
  const binding = yield* setup;

  const api = yield* listen(binding);

  yield* api.start({
    payload: start,
  });

  yield* loseReadAccess(binding, target);
});

/** Protect stored bytes that their owner could read a moment earlier. */
function* withholdArtifact() {
  const binding = yield* setup;

  const reference = yield* storeArtifact(owner, Uint8Array.of(7, 42), 60);

  const target = "/v1/projects/PROJECT-a/artifacts/ACTOR-owner/" + reference.digest;

  const api = yield* listen(binding);

  const readable = yield* raw(api.server, target);

  expectResponseStatus(readable, 200);

  yield* loseReadAccess(binding, target);
}

/** Fail each audit write of a read in turn, then read the same status once writes succeed. */
function* failReadAudit() {
  const binding = yield* setup;

  const api = yield* listen(binding);

  yield* api.start({
    payload: start,
  });

  const target = path + "/status";

  const sql = yield* SqlClient.SqlClient;

  yield* sql`alter table tessera_audit add constraint reject_allowed
    check(result <> 'allowed') not valid`;

  const unrecorded = yield* raw(api.server, target);

  expectDenialReply(unrecorded, unavailable);

  yield* sql`alter table tessera_audit drop constraint reject_allowed`;

  yield* sql`alter table tessera_audit add constraint reject_denied
    check(result <> 'denied') not valid`;

  const grant = sessionGrant();

  const reader = yield* listen(withdrawHost(binding, grant.allow));

  const refused = yield* revokeDuringInsert(raw(reader.server, target), grant.revoke);

  expectDenialReply(refused, unavailable);

  yield* sql`alter table tessera_audit drop constraint reject_denied`;

  const restored = yield* raw(api.server, target);

  expectResponseStatus(restored, 200);
}

/** Read one route while its access ends, then repeat the read without access. */
const loseReadAccess = Effect.fn(function* (binding: ClientSession, target: string) {
  const grant = sessionGrant();

  const reader = yield* listen(withdrawHostAndSession(binding, grant.allow));

  const waiting = yield* revokeDuringInsert(raw(reader.server, target), grant.revoke);

  expectDenialReply(waiting, forbidden);

  const audits = yield* latestAudits;

  expectLateDenial(audits, "forbidden");

  const next = yield* raw(reader.server, target);

  expectDenialReply(next, forbidden);
});

/** Configuration has no execution, so only the session grant protects it. */
function withdrawHostAndSession(binding: ClientSession, granted: () => boolean) {
  return withdrawSession(withdrawHost(binding, granted), granted);
}

/** Replay a launch while one grant ends, then restore access and read the first ticket again. */
const withholdReplay = Effect.fn(function* (withdraw: Withdrawal) {
  const binding = yield* setup;

  const api = yield* listen(binding);

  const first = yield* api.start({
    payload: start,
  });

  const grant = sessionGrant();

  const caller = yield* listen(withdraw(binding, grant.allow));

  const waiting = yield* revokeDuringInsert(post(caller.server, "/v1/start", start), grant.revoke);

  expectDenialReply(waiting, forbidden);

  const audits = yield* latestAudits;

  expectDeniedRelease(audits);

  const next = yield* post(caller.server, "/v1/start", start);

  expectDenialReply(next, forbidden);

  const restored = yield* api.start({
    payload: start,
  });

  expectReceipt(restored, first);

  const persisted = yield* counts;

  expectPersistedCounts(persisted, launchOnly);
});

/** Lose access after a new launch passes its last check, then claim its ticket once access returns. */
function* withholdLaunch() {
  const binding = yield* setup;

  const grant = sessionGrant();

  const caller = yield* listen(withdrawSession(binding, grant.allow));

  const waiting = yield* revokeDuringInsert(
    post(caller.server, "/v1/start", start),
    grant.revoke,
    "tessera_client_commands",
  );

  expectDenialReply(waiting, forbidden);

  const audits = yield* latestAudits;

  expectDeniedLaunch(audits);

  const committed = yield* counts;

  expectPersistedCounts(committed, launchOnly);

  const api = yield* listen(binding);

  const claimed = yield* api.start({
    payload: start,
  });

  expectReceiptCursor(claimed, 1);

  const persisted = yield* counts;

  expectPersistedCounts(persisted, launchOnly);
}

/** Fail the audit of a late refusal, then claim the committed ticket once writes and access return. */
function* failLaunchDenial() {
  const binding = yield* setup;

  const sql = yield* SqlClient.SqlClient;

  yield* sql`alter table tessera_audit add constraint reject_denied
    check(result <> 'denied') not valid`;

  const grant = sessionGrant();

  const caller = yield* listen(withdrawSession(binding, grant.allow));

  const refused = yield* revokeDuringInsert(
    post(caller.server, "/v1/start", start),
    grant.revoke,
    "tessera_client_commands",
  );

  expectDenialReply(refused, unavailable);

  const committed = yield* counts;

  expectPersistedCounts(committed, launchOnly);

  yield* sql`alter table tessera_audit drop constraint reject_denied`;

  const next = yield* post(caller.server, "/v1/start", start);

  expectDenialReply(next, forbidden);

  const api = yield* listen(binding);

  const claimed = yield* api.start({
    payload: start,
  });

  expectReceiptCursor(claimed, 1);

  const persisted = yield* counts;

  expectPersistedCounts(persisted, launchOnly);
}

/** A launch ends its own audit by requesting approval, so the refusal follows a pending entry. */
function expectDeniedLaunch(rows: Effect.Success<typeof latestAudits>) {
  expect(rows).toMatchObject([
    {
      result: "pending",
    },
    {
      result: "denied",
      reason: "forbidden",
    },
  ]);
}

/** Require a refusal after the allowed disclosure, whichever grant was lost. */
function expectDeniedRelease(rows: Effect.Success<typeof latestAudits>) {
  expect(rows).toMatchObject([
    {
      result: "allowed",
    },
    {
      result: "denied",
    },
  ]);
}

/** Reuse a key for another task while either task loses its grant. */
const withholdConflict = Effect.fn(function* (withdraw: Withdrawal, reason: string) {
  const binding = yield* setup;

  const api = yield* listen(binding);

  yield* api.start({
    payload: start,
  });

  const authorized = yield* post(api.server, "/v1/start", otherTask);

  expectConflict(authorized, "request");

  const grant = sessionGrant();

  const caller = yield* listen(withdraw(binding, grant.allow));

  const request = post(caller.server, "/v1/start", otherTask);

  const waiting = yield* revokeDuringInsert(request, grant.revoke);

  expectDenialReply(waiting, forbidden);

  const audits = yield* latestAudits;

  expectLateDenial(audits, reason);

  const next = yield* request;

  expectDenialReply(next, forbidden);

  const persisted = yield* counts;

  expectPersistedCounts(persisted, launchOnly);
});

/** Send a stale decision while access ends, so that the caller cannot learn that the plan advanced. */
function* withholdVersion() {
  const api = yield* listen(yield* setup);

  const approver = yield* approverSession();

  const lead = yield* listen(approver);

  const { ticket } = yield* api.start({
    payload: start,
  });

  yield* lead.decide({
    payload: answer(ticket, "approve"),
  });

  const stale = {
    ...answer(ticket, "reject"),
    requestId: "REQUEST-stale",
  };

  const authorized = yield* post(lead.server, "/v1/decisions", stale);

  expectConflict(authorized, "version");

  const grant = sessionGrant();

  const caller = yield* listen(withdrawSession(approver, grant.allow));

  const request = post(caller.server, "/v1/decisions", stale);

  const waiting = yield* revokeDuringInsert(request, grant.revoke);

  expectDenialReply(waiting, forbidden);

  const audits = yield* latestAudits;

  expectDeniedRelease(audits);

  const next = yield* request;

  expectDenialReply(next, forbidden);

  const persisted = yield* counts;

  expectPersistedCounts(persisted, approvedPlan);
}

/** The approver's launch in another run, which has no plan of its own. */
const unrelatedStart = S.decodeUnknownSync(Start)({
  ...start,
  actorId: initial.approverId,
  requestId: "REQUEST-unrelated",
  runId: "RUN-unrelated",
  executionId: "EXEC-unrelated",
});

/** Lose the role on a plan while another command takes the key that the stale decision left unused. */
function* withholdReusedVersion() {
  const api = yield* listen(yield* setup);

  const approver = yield* approverSession();

  const lead = yield* listen(approver);

  const { ticket } = yield* api.start({
    payload: start,
  });

  yield* lead.decide({
    payload: answer(ticket, "approve"),
  });

  const stale = {
    ...answer(ticket, "reject"),
    requestId: "REQUEST-stale",
  };

  yield* startExecution(unrelatedStart, allowTestStart);

  const sql = yield* SqlClient.SqlClient;

  const grant = sessionGrant();

  /** End the role and move the other command to this key, which the waiting request still locks. */
  const takeKey = Effect.gen(function* () {
    grant.revoke();

    yield* sql`update tessera_receipts set request_id=${stale.requestId}
      where request_id=${unrelatedStart.requestId}`;
  });

  const caller = yield* listen(withdrawAuthority("role")(approver, grant.allow));

  const request = post(caller.server, "/v1/decisions", stale);

  const waiting = yield* changeDuringInsert(request, takeKey, "tessera_audit");

  expectDenialReply(waiting, forbidden);

  const audits = yield* latestAudits;

  expectLateDenial(audits, "forbidden");
}

/** Lose access before an approval commits, then approve the same plan once access returns. */
const withholdDecision = Effect.fn(function* (withdraw: Withdrawal, reason: string) {
  const api = yield* listen(yield* setup);

  const approver = yield* approverSession();

  const { ticket } = yield* api.start({
    payload: start,
  });

  const grant = sessionGrant();

  const caller = yield* listen(withdraw(approver, grant.allow));

  const payload = answer(ticket, "approve");

  const waiting = yield* revokeDuringInsert(
    post(caller.server, "/v1/decisions", payload),
    grant.revoke,
  );

  expectDenialReply(waiting, forbidden);

  const denials = yield* denialHistory(payload.requestId);

  expectDeniedApproval(denials, initial.approverId);

  expectRevokedPlan(denials, reason);

  const pending = yield* counts;

  expectPersistedCounts(pending, launchOnly);

  const lead = yield* listen(approver);

  const approved = yield* lead.decide({
    payload,
  });

  expectReceiptCursor(approved, 2);

  const persisted = yield* counts;

  expectPersistedCounts(persisted, approvedPlan);
});

/** Lose access while a control of approved work is audited, then repeat it once access returns. */
const withholdControl = Effect.fn(function* (action: "cancel" | "pause") {
  const operator = yield* setup;

  const api = yield* listen(operator);

  const lead = yield* listen(yield* approverSession());

  const launch = yield* api.start({
    payload: start,
  });

  const { ticket } = yield* lead.decide({
    payload: answer(launch.ticket, "approve"),
  });

  const grant = sessionGrant();

  const caller = yield* listen(withdrawSession(operator, grant.allow));

  const payload = control(ticket, action);

  const waiting = yield* revokeDuringInsert(
    post(caller.server, "/v1/control", payload),
    grant.revoke,
  );

  expectDenialReply(waiting, forbidden);

  const denials = yield* denialHistory(payload.requestId);

  expectRevokedPlan(denials, "forbidden");

  const pending = yield* counts;

  expectPersistedCounts(pending, approvedPlan);

  const applied = yield* api.control({
    payload,
  });

  expectReceiptCursor(applied, 3);
});

/** The rollback removes the allowed entry, so the denial alone must name the plan and the cause. */
function expectRevokedPlan(denials: History, reason: string) {
  expect(denials).toMatchObject([
    {
      approval_id: expect.stringMatching(/^APPROVAL-/u),
      target: start.executionId,
      reason,
    },
  ]);
}

/** Withdraw access with the last answer of the check that follows profile resolution. */
function revokeAfterMissing(binding: ClientSession): ClientSession {
  const grant = sessionGrant();

  let isResolved = false;

  let isChecked = false;

  /** Leave the profile unresolved, so only the following check stands before the error. */
  function prepare() {
    isResolved = true;

    return Effect.succeed(undefined);
  }

  /** Notice the task check that follows the lookup. */
  const authorize: ClientSession["guided"]["authorize"] = (command) => {
    isChecked = isResolved;

    return binding.guided.authorize(command);
  };

  /** Answer that check from the old grant and withdraw it immediately afterwards. */
  const allow: ClientSession["guided"]["allow"] = (resource, action) => {
    const allowed = grant.allow() && binding.guided.allow(resource, action);

    if (isChecked) {
      grant.revoke();
    }

    return allowed;
  };

  return {
    ...binding,
    prepare,
    guided: {
      ...binding.guided,
      allow,
      authorize,
    },
  };
}

/** Compare an unknown profile with and without access, then launch under the same key. */
function* withholdMissing() {
  const binding = yield* setup;

  const api = yield* listen(binding);

  const authorized = yield* post(api.server, "/v1/start", missingProfile());

  expectEmptyResponse(authorized, 404);

  const caller = yield* listen(revokeAfterMissing(binding));

  const withheld = yield* post(caller.server, "/v1/start", missingProfile());

  expectDenialReply(withheld, forbidden);

  const denials = yield* denialHistory(start.requestId);

  expectForbiddenStart(denials, owner.actorId);

  const rejected = yield* counts;

  expectPersistedCounts(rejected, noWrites);

  const launched = yield* api.start({
    payload: start,
  });

  expectReceiptCursor(launched, 1);
}

/** Lose access after an approval passes its last check, then claim its ticket once access returns. */
function* withholdDecisionReceipt() {
  const api = yield* listen(yield* setup);

  const approver = yield* approverSession();

  const { ticket } = yield* api.start({
    payload: start,
  });

  const grant = sessionGrant();

  const caller = yield* listen(withdrawSession(approver, grant.allow));

  const payload = answer(ticket, "approve");

  const waiting = yield* revokeDuringInsert(
    post(caller.server, "/v1/decisions", payload),
    grant.revoke,
    "tessera_client_commands",
  );

  expectDenialReply(waiting, forbidden);

  const audits = yield* latestAudits;

  expectDeniedRelease(audits);

  const lead = yield* listen(approver);

  const claimed = yield* lead.decide({
    payload,
  });

  expectReceiptCursor(claimed, 2);

  const persisted = yield* counts;

  expectPersistedCounts(persisted, approvedPlan);
}

/** Check which request and version details an unauthorized caller can see. */
function concealedConflicts({ inDatabase }: ScenarioContext) {
  test(
    "hide an internal start conflict after losing access to its original task",
    inDatabase(Effect.gen(hideJournalConflict)),
  );

  test(
    "hide stale and invalid transitions after role or grant loss",
    inDatabase(Effect.gen(hideInvalidTransitions)),
  );

  test(
    "deny a mismatched approver on stale, current and replayed decisions",
    inDatabase(Effect.gen(misbindApprover)),
  );
}

/** Retry a journal-only launch with a different task before and after restoring access. */
function* hideJournalConflict() {
  const binding = yield* setup;

  yield* startExecution(start, binding.guided.authorize);

  const changed = {
    ...start,
    runId: "RUN-other",
    executionId: "EXEC-other",
    taskId: "TASK-other",
  };

  const restricted = yield* listen({
    ...binding,
    allow: allowOtherTasks,
  });

  const denied = yield* post(restricted.server, "/v1/start", changed);

  expectDenialReply(denied, forbidden);

  const denials = yield* denialHistory(start.requestId);

  expectForbiddenStart(denials, owner.actorId);

  const restored = yield* listen(binding);

  const conflict = yield* post(restored.server, "/v1/start", changed);

  expectConflict(conflict, "request");

  const history = yield* auditHistory(start.requestId, auditor);

  expectOriginalTaskGrant(history, owner.actorId, start.taskId);

  const persisted = yield* counts;

  expectPersistedCounts(persisted, {
    executions: 1,
    receipts: 0,
    steps: 0,
    intents: 0,
  });
}

/** Withdraw only the original task; the replacement task remains accessible. */
function allowOtherTasks({ input }: Parameters<ClientSession["allow"]>[0]) {
  return !("taskId" in input) || input.taskId !== start.taskId;
}

/** Attribute the restored grant to the task owning the internal receipt. */
function expectOriginalTaskGrant(history: History, actor: string, taskId: string) {
  expect(history.at(-1)).toMatchObject({
    actor_id: actor,
    target: taskId,
    result: "allowed",
  });
}

/** Try decisions with lost authority on both sides of an approval, then pause as the operator. */
function* hideInvalidTransitions() {
  const api = yield* listen(yield* setup);

  const approver = yield* approverSession();

  const former = yield* listen(changeAuthority(approver, "role"));

  const { ticket } = yield* api.start({
    payload: start,
  });

  const current = answer(ticket, "approve");

  const stale = staleDecision(current, ticket);

  for (const payload of [current, stale]) {
    const denied = yield* post(former.server, "/v1/decisions", payload);

    expectDenialReply(denied, forbidden);
  }

  const history = yield* denialHistory(stale.requestId);

  expectDeniedApproval(history, initial.approverId);

  const lead = yield* listen(approver);

  const approved = yield* lead.decide({
    payload: current,
  });

  const late = {
    ...answer(approved.ticket, "reject"),
    requestId: "REQUEST-late",
  };

  const denied = yield* post(former.server, "/v1/decisions", late);

  expectDenialReply(denied, forbidden);

  const revoked = yield* listen(changeAuthority(yield* operatorSession(), "access"));

  const refused = yield* post(revoked.server, "/v1/control", control(ticket, "pause"));

  expectDenialReply(refused, forbidden);

  // The stale request cannot consume or revoke a grant.
  yield* api.control({
    payload: control(approved.ticket, "pause"),
  });

  const persisted = yield* counts;

  expectPersistedCounts(persisted, pausedRun);
}

/** Target a cursor that does not yet exist under an independent request key. */
function staleDecision(current: typeof Decision.Type, ticket: Ticket) {
  return {
    ...current,
    requestId: "REQUEST-stale",
    expectedVersion: ticket.cursor + 1,
  };
}

/** Resolve a reviewer through the operator's host and retry around a valid decision. */
function* misbindApprover() {
  const operator = yield* setup;

  const approver = yield* approverSession();

  const api = yield* listen(operator);

  const { ticket } = yield* api.start({
    payload: start,
  });

  // A resolver for a different principal must not expose which version is current.
  const wrong = yield* listen({
    ...approver,
    guided: operator.guided,
  });

  const current = answer(ticket, "approve");

  const stale = staleDecision(current, ticket);

  for (const payload of [stale, current]) {
    const denied = yield* post(wrong.server, "/v1/decisions", payload);

    expectDenialReply(denied, forbidden);

    const history = yield* denialHistory(payload.requestId);

    expectDeniedApproval(history, initial.approverId);
  }

  const before = yield* counts;

  expectPersistedCounts(before, launchOnly);

  const lead = yield* listen(approver);

  yield* lead.decide({
    payload: current,
  });

  const replay = yield* post(wrong.server, "/v1/decisions", current);

  expectDenialReply(replay, forbidden);

  const after = yield* counts;

  expectPersistedCounts(after, approvedPlan);
}

/** Recover start, read and command denials under the authenticated identity. */
function auditAttribution({ run, reconnect }: ScenarioContext) {
  test(
    "attribute mismatched start grants to the session before and after preparation",
    misbindStartGrants,
  );

  /** Deny foreign grants at first contact and after settings resolution. */
  async function misbindStartGrants() {
    await run(Effect.gen(mismatchedStarts));

    await reconnect();

    await run(Effect.gen(readStartAudits));
  }

  test("retain read decisions under the authenticated caller across reconnect", retainReadAudits);

  /** Compare denied session and host reads with an authorized status query after launch. */
  async function retainReadAudits() {
    await run(Effect.gen(attemptProtectedReads));

    await reconnect();

    await run(Effect.gen(checkReadAudits));
  }

  test(
    "audit rejected commands and retries under the trusted actor and command key",
    retainCommandDenials,
  );

  /** Cross the reconnect boundary before checking each rejected command's identity. */
  async function retainCommandDenials() {
    await run(Effect.gen(denyCommands));

    await reconnect();

    const history = await run(deniedCommands);

    expectCommandDenials(history, owner.actorId, initial.approverId);
  }

  /** Distinguish invalid control from identity mismatch and lack of access. */
  function expectCommandDenials(
    rows: Effect.Success<typeof deniedCommands>,
    operator: string,
    reviewer: string,
  ) {
    expect(rows.starts).toMatchObject([
      {
        actor_id: operator,
        reason: "identity",
        target: "redacted",
      },
      {
        actor_id: operator,
        reason: "forbidden",
      },
    ]);
    expect(rows.decisions).toMatchObject([
      {
        actor_id: reviewer,
        reason: "forbidden",
      },
    ]);
    expect(rows.controls).toMatchObject([
      {
        actor_id: operator,
        reason: "invalid",
      },
    ]);
  }
}

const foreignAccess = {
  projectId: "PROJECT-other",
  actorId: "ACTOR-other",
  target: "TASK-other",
  reason: "allow",
  policy: "foreign",
};

const drifted = {
  ...start,
  requestId: "REQUEST-drift",
};

/** Simulate the host returning a grant for another project and actor. */
function foreignGrant() {
  return Effect.succeed(foreignAccess);
}

/** Change the grant only after the caller has passed the first check. */
function driftOnPreparation(binding: ClientSession): ClientSession {
  const { guided } = binding;
  let changed = false;

  /** Preserve the selected task while its grant changes. */
  const prepare: ClientSession["prepare"] = (input) => {
    changed = true;

    return binding.prepare(input);
  };

  /** Resolve the current principal at each grant check. */
  const authorize: ClientSession["guided"]["authorize"] = (command) =>
    changed ? foreignGrant() : guided.authorize(command);

  return {
    ...binding,
    prepare,
    guided: {
      ...guided,
      authorize,
    },
  };
}

/** Submit distinct keys to distinguish initial and late identity failures. */
function* mismatchedStarts() {
  const binding = yield* setup;

  const misbound = yield* listen({
    ...binding,
    guided: {
      ...binding.guided,
      authorize: foreignGrant,
    },
  });

  const immediate = yield* post(misbound.server, "/v1/start", start);

  expectDenialReply(immediate, forbidden);

  const drift = yield* listen(driftOnPreparation(binding));

  const late = yield* post(drift.server, "/v1/start", drifted);

  expectDenialReply(late, forbidden);

  const persisted = yield* counts;

  expectPersistedCounts(persisted, noWrites);
}

/** Read both project partitions for each mismatched grant. */
function* readStartAudits() {
  for (const id of [start.requestId, drifted.requestId]) {
    const foreign = yield* denialHistory(id, foreignAccess.projectId);

    const local = yield* denialHistory(id);

    expectLocalDenial(local, foreign, owner, []);
  }
}

/** Withhold the foreign policy and target even from the local audit record. */
function expectLocalDenial(
  local: History,
  foreign: History,
  actor: typeof owner,
  foreignEntries: readonly [],
) {
  expect(foreign).toEqual(foreignEntries);

  expect(local).toContainEqual(
    expect.objectContaining({
      project_id: actor.projectId,
      actor_id: actor.actorId,
      event: "start",
      reason: "identity",
      target: "redacted",
      policy: "redacted",
    }),
  );
}

/**
 * Read each protected route once and check its entire denial response before continuing.
 * @param server - Authenticated listener under the restricted grant.
 * @param targets - Routes to read in order.
 * @param expected - Status and body required for every route.
 * @returns A scenario that stops on the first unexpected disclosure.
 */
function* readRestrictedRoutes(server: LocalServer, targets: readonly string[], expected: Reply) {
  for (const target of targets) {
    const reply = yield* raw(server, target);

    expectDenialReply(reply, expected);
  }
}

/** Exercise all four read operations with revoked access and a foreign project. */
function* attemptProtectedReads() {
  const binding = yield* setup;

  const api = yield* listen(binding);

  yield* api.start({
    payload: start,
  });

  const blocked = yield* listen({
    ...binding,
    allow: denyAccess,
  });

  const artifact = "/v1/projects/PROJECT-a/artifacts/ACTOR-other/" + "0".repeat(64);

  yield* readRestrictedRoutes(
    blocked.server,
    [config, path + "/status", path + "/plan", artifact],
    forbidden,
  );

  const restricted = yield* listen({
    ...binding,
    guided: {
      ...binding.guided,
      allow: denyAccess,
    },
  });

  const hostDenial = yield* raw(restricted.server, path + "/status");

  expectDenialReply(hostDenial, forbidden);

  const foreign = yield* raw(api.server, config.replace("PROJECT-a", "PROJECT-other"));

  expectDenialReply(foreign, forbidden);

  const current = yield* api.status({
    params: key,
  });

  expectPhase(current, "waiting");
}

/** Read the phase independently of the ticket, which can remain unchanged on denial. */
function expectPhase(current: typeof Status.Type, phase: Phase) {
  expect(current.phase).toBe(phase);
}

/** A read decision with the key needed to recover its full audit record. */
type ReadAudit = {
  /** Server-generated identifier of this read. */
  request_id: string;
  /** Public operation requested by this client. */
  action: string;
  /** Whether access was granted. */
  result: string;
};

/** Read the persisted sequence before resolving each denied request by its key. */
function* checkReadAudits() {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<ReadAudit>`select request_id,action,result from tessera_audit
    where event='read' order by id`;

  expectReadSequence(rows, [
    {
      action: "read.configuration",
      result: "denied",
    },
    {
      action: "read.status",
      result: "denied",
    },
    {
      action: "read.plan",
      result: "denied",
    },
    {
      action: "read.artifact",
      result: "denied",
    },
    {
      action: "read.status",
      result: "denied",
    },
    {
      action: "read.configuration",
      result: "denied",
    },
    {
      action: "read.status",
      result: "allowed",
    },
  ]);

  for (const { request_id } of rows.slice(0, -1)) {
    const denials = yield* denialHistory(request_id);

    expectRedactedRead(denials, owner);
  }
}

/** Preserve every denial and the final successful query in request order. */
function expectReadSequence(rows: readonly ReadAudit[], expected: Omit<ReadAudit, "request_id">[]) {
  expect(rows).toMatchObject(expected);
}

/** Record only the authenticated identity on inaccessible reads. */
function expectRedactedRead(rows: History, actor: typeof owner) {
  expect(rows).toMatchObject([
    {
      actor_id: actor.actorId,
      project_id: actor.projectId,
      target: "redacted",
      policy: "redacted",
    },
  ]);
}

/** Forge a start, retry without access and revoke authority on two committed commands. */
function* denyCommands() {
  const operator = yield* setup;

  const restricted = yield* listen({
    ...operator,
    allow: denyAccess,
  });

  const forged = {
    ...start,
    actorId: initial.approverId,
    projectId: "PROJECT-other",
  };

  for (const payload of [forged, start]) {
    const denied = yield* post(restricted.server, "/v1/start", payload);

    expectDenialReply(denied, forbidden);
  }

  const api = yield* listen(operator);

  const lead = yield* approverSession();

  const { ticket } = yield* api.start({
    payload: start,
  });

  const commands = yield* approveAndPause(api, yield* listen(lead), ticket);

  const sessions = yield* revokedSessions(operator, lead);

  yield* retryRevokedCommands(sessions, commands, forbidden);
}

/** Recover each denial under its original command key. */
const deniedCommands = Effect.gen(function* () {
  const starts = yield* denialHistory(start.requestId);

  const decisions = yield* denialHistory("REQUEST-answer");

  const controls = yield* denialHistory("REQUEST-pause");

  return {
    starts,
    decisions,
    controls,
  };
});

/** Compare original and retried results through conflicts, races and restart. */
function commandReceipts({ run, reconnect, inDatabase }: ScenarioContext) {
  test(
    "return original receipts across concurrent submissions, later versions and restart",
    restartAndReplay,
  );

  /** Repeat the original requests only after closing the first clients and database pool. */
  async function restartAndReplay() {
    const prior = await run(runToCancellation);

    await reconnect();

    const replay = await run(replayAfterRestart(prior));

    expectSuccessfulReplay(replay, prior, cancelledRun, 200);
  }

  test(
    "distinguish key reuse from stale decisions and reject a plan without granting work",
    inDatabase(Effect.gen(rejectAfterConflicts)),
  );

  test(
    "serialize different decisions at one expected version",
    inDatabase(Effect.gen(raceDecisions)),
  );
}

/** Require the original receipts and no additional execution, receipt, step or intent. */
function expectSuccessfulReplay(
  replay: Effect.Success<ReturnType<typeof replayAfterRestart>>,
  prior: PriorRun,
  expectedCounts: PersistedCounts,
  status: number,
) {
  expect(replay.launch.status).toBe(status);
  expect(JSON.parse(replay.launch.text)).toEqual(prior.first);
  expect(replay.approval).toEqual(prior.approved);
  expect(replay.pause).toEqual(prior.paused);
  expect(replay.direct).toEqual(prior.first);
  expect(replay.persisted).toEqual(expectedCounts);
}

/** Exercise both conflict kinds, then reject at the original cursor. */
function* rejectAfterConflicts() {
  const api = yield* listen(yield* setup);

  const lead = yield* listen(yield* approverSession());

  const { ticket } = yield* api.start({
    payload: start,
  });

  const changed = {
    ...start,
    profile: "guided",
  };

  const reused = {
    ...control(ticket, "cancel"),
    requestId: start.requestId,
  };

  const stale = {
    ...start,
    requestId: "REQUEST-new",
  };

  const wrongPlan = {
    ...answer(ticket, "approve"),
    digest: "0".repeat(64),
  };

  for (const [server, target, payload, reason] of [
    [api.server, "/v1/start", changed, "request"],
    [api.server, "/v1/control", reused, "request"],
    [api.server, "/v1/start", stale, "version"],
    [lead.server, "/v1/decisions", wrongPlan, "version"],
  ] as const) {
    const response = yield* post(server, target, payload);

    expectConflict(response, reason);
  }

  const reuses = yield* auditHistory(start.requestId, auditor);

  const mismatches = yield* auditHistory(wrongPlan.requestId, auditor);

  expectAuthorizedConflicts(conflictEntries(reuses), mismatches, owner.actorId, initial.approverId);

  const rejected = yield* lead.decide({
    payload: answer(ticket, "reject"),
  });

  const late = yield* post(api.server, "/v1/control", control(ticket, "cancel"));

  expectResponseStatus(late, 409);

  const current = yield* api.status({
    params: key,
  });

  expectTerminalStatus(current, rejected.ticket, "failed");

  const persisted = yield* counts;

  expectPersistedCounts(persisted, deniedDecision);
}

/** Identify a conflict disclosed to an authorized caller. */
function isConflict(row: Entry) {
  return row.event === "conflict";
}

/** Retain duplicate uses of the same key as separate events. */
function conflictEntries(history: History) {
  return history.filter(isConflict);
}

/** Associate both request collisions with the operator and the wrong digest with the reviewer. */
function expectAuthorizedConflicts(
  reuses: History,
  mismatches: History,
  actor: string,
  reviewer: string,
) {
  expect(reuses).toMatchObject([
    {
      actor_id: actor,
      action: "execution.start",
      result: "allowed",
    },
    {
      actor_id: actor,
      action: "execution.start",
      result: "allowed",
    },
  ]);
  expect(mismatches).toMatchObject([
    {
      actor_id: reviewer,
      action: "execution.approve",
      event: "conflict",
      result: "allowed",
    },
  ]);
}

/** Race competing decisions at the same cursor and compare the winning ticket to durable state. */
function* raceDecisions() {
  const api = yield* listen(yield* setup);

  const lead = yield* listen(yield* approverSession());

  const { ticket } = yield* api.start({
    payload: start,
  });

  const approve = answer(ticket, "approve");

  const reject = {
    ...answer(ticket, "reject"),
    requestId: "REQUEST-reject",
  };

  const [approval, rejection] = yield* Effect.all(
    [post(lead.server, "/v1/decisions", approve), post(lead.server, "/v1/decisions", reject)],
    {
      concurrency: 2,
    },
  );

  const approved = approval.status === 200;

  const winner = approved ? approval : rejection;

  const stale = approved ? rejection : approval;

  expectResponseStatus(winner, 200);

  expectConflict(stale, "version");

  const current = yield* api.status({
    params: key,
  });

  expectWinningDecision(current, winner, approved ? "ready" : "failed", 2);

  const persisted = yield* counts;

  expectPersistedCounts(persisted, approved ? approvedPlan : deniedDecision);
}

/** The committed state must match the one successful reply at the next cursor. */
function expectWinningDecision(
  current: typeof Status.Type,
  winner: Reply,
  phase: Phase,
  cursor: number,
) {
  expect(JSON.parse(winner.text)).toMatchObject({
    ticket: current.ticket,
  });

  expectPhase(current, phase);

  expect(current.ticket.cursor).toBe(cursor);
}

/** Reevaluate the caller's permissions on every read and replay. */
function requestAuthority({ inDatabase }: ScenarioContext) {
  test(
    "withhold original decisions and controls after a role or grant changes",
    inDatabase(Effect.gen(denyRevokedReplays)),
  );

  test(
    "bind identity to the server and reauthorize reads, writes and receipt replay",
    inDatabase(Effect.gen(reauthorizeRequests)),
  );
}

/** Revoke a role and a grant, then compare the originals under authorized sessions. */
function* denyRevokedReplays() {
  const operator = yield* setup;

  const approver = yield* approverSession();

  const api = yield* listen(operator);

  const lead = yield* listen(approver);

  const first = yield* api.start({
    payload: start,
  });

  const commands = yield* approveAndPause(api, lead, first.ticket);

  const sessions = yield* revokedSessions(operator, approver);

  yield* retryRevokedCommands(sessions, commands, forbidden);

  const { decision, approved, pause, paused } = commands;

  const changed = {
    ...decision,
    action: "reject",
  };

  const changedReply = yield* post(sessions.former.server, "/v1/decisions", changed);

  expectDenialReply(changedReply, forbidden);

  const lostGrant = yield* listen(changeAuthority(approver, "access"));

  const denied = yield* post(lostGrant.server, "/v1/decisions", changed);

  expectDenialReply(denied, forbidden);

  const approval = yield* lead.decide({
    payload: decision,
  });

  expectReceipt(approval, approved);

  const retry = yield* api.control({
    payload: pause,
  });

  expectReceipt(retry, paused);

  const persisted = yield* counts;

  expectPersistedCounts(persisted, pausedRun);
}

/** Try to override the authenticated actor and project before starting a real execution. */
function* forgeRequestIdentity(server: LocalServer, expected: Reply) {
  const forged = {
    ...start,
    actorId: initial.approverId,
  };

  const impersonated = yield* post(server, "/v1/start", forged);

  expectDenialReply(impersonated, expected);

  const foreign = yield* raw(server, config.replace("PROJECT-a", "PROJECT-b"));

  expectDenialReply(foreign, expected);
}

/** Try the approver and operator identities from the same operator session. */
function* approveAsOperator(server: LocalServer, ticket: Ticket, expected: Reply) {
  const decision = answer(ticket, "approve");

  const wrongRole = {
    ...decision,
    actorId: owner.actorId,
  };

  for (const payload of [decision, wrongRole]) {
    const denied = yield* post(server, "/v1/decisions", payload);

    expectDenialReply(denied, expected);
  }
}

/** Reuse the same listener for replay, cancellation and reads after withdrawing its grant. */
function* useRevokedSession(server: LocalServer, ticket: Ticket, expected: Reply) {
  const retry = yield* post(server, "/v1/start", start);

  expectDenialReply(retry, expected);

  const cancellation = yield* post(server, "/v1/control", control(ticket, "cancel"));

  expectDenialReply(cancellation, expected);

  yield* readRestrictedRoutes(server, [config, path + "/status", path + "/plan"], expected);
}

/** Test forged identities and revoke access on the already authenticated listener. */
function* reauthorizeRequests() {
  const binding = yield* setup;

  const grant = sessionGrant();

  const api = yield* listen({
    ...binding,
    allow: grant.allow,
  });

  yield* forgeRequestIdentity(api.server, forbidden);

  const { ticket } = yield* api.start({
    payload: start,
  });

  yield* approveAsOperator(api.server, ticket, forbidden);

  grant.revoke();

  yield* useRevokedSession(api.server, ticket, forbidden);

  const revoked = yield* listen({
    ...binding,
    guided: {
      ...binding.guided,
      authorize: denyLaunch,
    },
  });

  const refused = yield* post(revoked.server, "/v1/start", start);

  expectDenialReply(refused, forbidden);

  const persisted = yield* counts;

  expectPersistedCounts(persisted, launchOnly);
}

/** Withdraw the original launch grant even under a fresh session. */
function denyLaunch() {
  return revokedTaskGrant(start.taskId);
}

/** Exercise owner grants and retention of plan evidence. */
function artifactAccess({ inDatabase }: ScenarioContext) {
  test(
    "enforce artifact ownership and live grants without exposing whether denied bytes exist",
    inDatabase(Effect.gen(grantAndRevokeArtifact)),
  );

  test(
    "require and retain the operator’s review input in the start transaction",
    inDatabase(Effect.gen(retainReviewInput)),
  );
}

/** Compare the owner's view with the reviewer's access before, during and after a grant. */
function* grantAndRevokeArtifact() {
  const api = yield* listen(yield* setup);

  const lead = yield* listen(yield* approverSession());

  const bytes = Uint8Array.of(0, 1, 255, 128);

  const reference = yield* storeArtifact(owner, bytes, 60);

  const params = {
    ...reference,
    projectId: start.projectId,
    ownerId: owner.actorId,
  };

  const target = "/v1/projects/PROJECT-a/artifacts/ACTOR-owner/" + reference.digest;

  const original = yield* api.artifact({
    params,
  });

  expectArtifactBytes(original, bytes);

  const before = yield* raw(lead.server, target);

  expectEmptyResponse(before, 404);

  yield* setReader(owner, reference.digest, initial.approverId, true);

  const granted = yield* lead.artifact({
    params,
  });

  expectArtifactBytes(granted, bytes);

  yield* setReader(owner, reference.digest, initial.approverId, false);

  const revoked = yield* raw(lead.server, target);

  expectEmptyResponse(revoked, 404);
}

/** Check the whole payload, including non-text bytes. */
function expectArtifactBytes(observed: Uint8Array, expected: Uint8Array) {
  expect(observed).toEqual(expected);
}

/** Try a foreign artifact first, then supply the same content under the launch principal. */
function* retainReviewInput() {
  const binding = yield* setup;

  const bytes = Uint8Array.of(7, 42);

  const other = {
    ...owner,
    actorId: "ACTOR-other",
  };

  const foreign = yield* storeArtifact(other, bytes, 0);

  const api = yield* listen(
    withSettings(binding, {
      inputEvidence: foreign.digest,
    }),
  );

  // Matching bytes under another owner cannot satisfy the approval input.
  const refused = yield* post(api.server, "/v1/start", start);

  const persisted = yield* counts;

  expectFailedLaunch(refused, persisted, unavailable, noWrites);

  const reference = yield* storeArtifact(owner, bytes, 0);

  yield* api.start({
    payload: start,
  });

  const discarded = yield* collectArtifacts(other);

  const retained = yield* collectArtifacts(owner);

  const plan = yield* api.plan({
    params: key,
  });

  expectRetainedInput(discarded, retained, plan.inputEvidence, foreign.digest, reference, []);

  const params = {
    ...reference,
    projectId: owner.projectId,
  };

  const input = yield* api.artifact({
    params,
  });

  expectArtifactBytes(input, bytes);
}

/** Only the operator's copy is linked to the plan and survives immediate collection. */
function expectRetainedInput(
  discarded: readonly string[],
  retained: readonly string[],
  evidence: (typeof Plan.Type)["inputEvidence"],
  foreignDigest: string,
  reference: Effect.Success<ReturnType<typeof storeArtifact>>,
  retainedDigests: readonly string[],
) {
  expect(discarded).toEqual([foreignDigest]);
  expect(retained).toEqual(retainedDigests);
  expect(evidence).toEqual(reference);
}

/** Fail public receipt storage inside the launch transaction. */
function receiptRollback({ inDatabase }: ScenarioContext) {
  test(
    "roll back the guided transition if its public receipt cannot commit",
    inDatabase(Effect.gen(rollBackMissingReceipt)),
  );
}

/** Reject the receipt insert, repair the table and submit the same launch key again. */
function* rollBackMissingReceipt() {
  const api = yield* listen(yield* setup);

  const sql = yield* SqlClient.SqlClient;

  yield* sql`alter table tessera_client_commands add constraint inject_fault check(false)`;

  const failed = yield* post(api.server, "/v1/start", start);

  const persisted = yield* counts;

  expectFailedLaunch(failed, persisted, unavailable, noWrites);

  yield* sql`alter table tessera_client_commands drop constraint inject_fault`;

  const launched = yield* api.start({
    payload: start,
  });

  expectReceiptCursor(launched, 1);
}

/** Register all API behavior against one PostgreSQL suite with a fresh database per case. */
function authenticatedApi(fixture: DatabaseFixture) {
  const context = scenarioContext(fixture);

  publicContract(context);

  launchIdentity(context);

  denialReceipts(context);

  taskRevocation(context);

  sessionRevocation(context);

  approvalIdentity(context);

  auditTransactions(context);

  startConflicts(context);

  replayGrants(context);

  auditRevocation(context);

  concealedConflicts(context);

  auditAttribution(context);

  commandReceipts(context);

  requestAuthority(context);

  artifactAccess(context);

  receiptRollback(context);
}

postgresSuite("Authenticated Effect API", authenticatedApi);
