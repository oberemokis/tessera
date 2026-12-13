import { execFileSync } from "node:child_process";
import { Effect, Fiber, Schedule, Schema as S, type Scope, Struct } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { ClientApi } from "./api/contract.ts";
import { serveApi } from "./api/http.ts";
import { bearer, fixture, status } from "./api/local-fixture.ts";
import type { LocalServer } from "./api/local-server.ts";
import { Control, Decision, Operations, Start } from "./api/operations.ts";
import type { Ticket } from "./core/guided.ts";
import { client, launch } from "./guided-fixture.ts";
import { type ClientSession, localOperations } from "./local-api.ts";
import { decodeAuthority } from "./policies/approval.ts";
import { migrate } from "./state/migrations.ts";
import { startExecution } from "./state/postgres.ts";
import { auditHistory } from "./state/postgres-approvals.ts";
import { setReader, storeArtifact } from "./state/postgres-artifacts.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";
import { migrateGuided } from "./state/postgres-guided.ts";

const initial = launch("a".repeat(40));
const start = S.decodeUnknownSync(Start)(initial.command);
const key = Struct.pick(start, ["projectId", "runId", "executionId"]);
const selection = Struct.pick(start, ["projectId", "taskId"]);
const owner = Struct.pick(start, ["projectId", "actorId"]);
const path = "/v1/projects/PROJECT-a/runs/RUN-guided/executions/EXEC-one";
const config = "/v1/projects/PROJECT-a/tasks/TASK-a/configuration";

const temporary = Effect.acquireRelease(Effect.promise(fixture), (place) =>
  Effect.sync(place.remove),
);

const session = Effect.fn(function* (approver = false) {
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

const listen = Effect.fn(function* (binding: ClientSession) {
  const { settings } = yield* temporary;
  const server = yield* serveApi(settings).pipe(Effect.provide(localOperations(binding)));

  const api = yield* HttpApiClient.make(ClientApi, {
    baseUrl: server.origin,
    transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(server.token)),
  }).pipe(Effect.provide(FetchHttpClient.layer));

  return { server, ...api.operations };
});

function raw(server: LocalServer, target: string, body?: string, type = "application/json") {
  return Effect.promise(async () => {
    const headers = { authorization: bearer(server), "content-type": type };
    const options = body === undefined ? { headers } : { headers, method: "POST", body };
    const response = await fetch(server.origin + target, options);

    return { status: response.status, text: await response.text() };
  });
}

function post(server: LocalServer, target: string, input: unknown) {
  return raw(server, target, JSON.stringify(input));
}

function change(ticket: Ticket, requestId: string) {
  const { cursor, ...input } = ticket;

  return { ...input, requestId, schemaVersion: 1, expectedVersion: cursor };
}

function answer(ticket: Ticket, action: "approve" | "reject") {
  return S.decodeUnknownSync(Decision)({
    ...change(ticket, "REQUEST-answer"),
    action,
    actorId: initial.approverId,
  });
}

function control(ticket: Ticket, action: "pause" | "resume" | "cancel") {
  return S.decodeUnknownSync(Control)({
    ...change(ticket, "REQUEST-" + action),
    action,
    actorId: owner.actorId,
  });
}

const counts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql`select
    (select count(*)::int from tessera_executions) executions,
    (select count(*)::int from tessera_client_commands) receipts,
    (select count(*)::int from tessera_guided_steps) steps,
    (select count(*)::int from tessera_intents) intents`;

  return row;
});

type AuthorityChange =
  | "role"
  | "access"
  | { approverId: string }
  | { approvalId: string }
  | { requestId: string };

function changeAuthority(binding: ClientSession, change: AuthorityChange): ClientSession {
  const { guided } = binding;
  const authority: ClientSession["guided"]["authority"] = (scope, event) =>
    Effect.gen(function* () {
      const current = yield* guided.authority(scope, event);
      const facts = yield* decodeAuthority(current).pipe(Effect.orDie);

      if (typeof change !== "string") return { ...facts, live: { ...facts.live, ...change } };
      if (change === "role") return { ...facts, caller: { ...facts.caller, role: "auditor" } };

      return { ...facts, access: {} };
    });

  return { ...binding, guided: { ...guided, authority } };
}

const forbidden = { status: 403, text: "" };

const setup = Effect.gen(function* () {
  yield* migrate;
  yield* migrateGuided;

  return yield* session();
});

type Api = Effect.Success<ReturnType<typeof listen>>;

function jsonResponse(required: string[]) {
  return {
    content: { "application/json": { schema: { required: expect.arrayContaining(required) } } },
  };
}

function pathParameters(...names: string[]) {
  return names.map((name) => ({ name, in: "path", required: true }));
}

function expectedParameters(parameters: ReturnType<typeof pathParameters>) {
  return expect.arrayContaining(parameters.map((param) => expect.objectContaining(param)));
}

function queryContract(parameters: ReturnType<typeof pathParameters>, required: string[]) {
  return {
    security: [{ localBearer: [] }],
    parameters: expectedParameters(parameters),
    responses: { 200: jsonResponse(required), 403: {}, 404: {} },
  };
}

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
    properties: { schemaVersion: { enum: [1] }, executionId: { maxLength: 128 }, ...properties },
    additionalProperties: false,
  };

  return {
    security: [{ localBearer: [] }],
    requestBody: { required: true, content: { "application/json": { schema } } },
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

function actionContract(actions: string[]) {
  return commandContract(["digest", "action"], { action: { enum: actions } });
}

function artifactContract() {
  const schema = { type: "string", format: "binary" };
  const bytes = { content: { "application/octet-stream": { schema } } };

  return {
    security: [{ localBearer: [] }],
    parameters: expectedParameters(pathParameters("projectId", "ownerId", "digest")),
    responses: { 200: bytes, 403: {}, 404: {} },
  };
}

function apiPaths() {
  const project = "/v1/projects/{projectId}";
  const execution = `${project}/runs/{runId}/executions/{executionId}`;

  const target = pathParameters("projectId", "runId", "executionId");
  const selection = [
    ...pathParameters("projectId", "taskId"),
    { name: "profile", in: "query", required: false },
  ];

  const submit = commandContract(["_tag", "taskId"], { _tag: { enum: ["StartExecution"] } });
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
    "/v1/start": { post: submit },
    "/v1/control": { post: actionContract(["cancel", "pause", "resume"]) },
    "/v1/decisions": { post: actionContract(["approve", "reject"]) },
    [`${project}/tasks/{taskId}/configuration`]: { get: configuration },
    [`${execution}/plan`]: { get: plan },
    [`${execution}/status`]: { get: queryContract(target, ["ticket", "phase", "evidence"]) },
    [`${project}/artifacts/{ownerId}/{digest}`]: { get: artifactContract() },
  };
}

const verifyContract = Effect.fn(function* (server: LocalServer) {
  const target = "/openapi.json";

  expect(yield* status(server, { target, authorization: "" })).toBe(401);
  expect(yield* status(server, { target, transport: "ipc" })).toBe(200);

  const document = yield* raw(server, target);
  expect(document.status).toBe(200);

  expect(JSON.parse(document.text)).toMatchObject({
    openapi: "3.1.0",
    info: { version: "1.0.0" },
    components: { securitySchemes: { localBearer: { type: "http", scheme: "Bearer" } } },
    paths: apiPaths(),
  });
});

const verifyPublicViews = Effect.fn(function* (api: Api) {
  const resolved = yield* api.configuration({ params: selection, query: { profile: "guided" } });
  expect(resolved).toEqual({
    profile: "guided",
    orchestrator: { use: "standard:orchestrator/sequential", maxAttempts: 2 },
    checks: ["tracked"],
    responseLength: initial.snapshot.values["output.responseLength"],
  });

  const { ticket } = yield* api.start({ payload: { ...start, profile: "guided" } });

  expect(yield* api.status({ params: key })).toEqual({ phase: "waiting", ticket, evidence: null });
  expect(yield* api.plan({ params: key })).toEqual({
    ticket,
    taskId: start.taskId,
    profile: "guided",
    checks: ["tracked"],
    base: initial.base,
    plan: initial.plan,
    approverId: initial.approverId,
    expiresAt: initial.expiresAt,
  });
});

const rejectInvalidCommands = Effect.fn(function* (server: LocalServer) {
  expect(yield* raw(server, "/v1/start", "{")).toEqual({ status: 400, text: "" });
  expect((yield* raw(server, "/v1/start", "text", "text/plain")).status).toBe(415);

  for (const invalid of [
    { ...start, schemaVersion: 2 },
    { ...start, requestId: undefined },
    { ...start, runId: start.taskId },
    { ...start, executionId: "EXEC-" + "x".repeat(124) },
    { ...start, expectedVersion: "0" },
    { ...start, policy: "client override" },
    { ...start, profile: " " },
  ]) {
    expect(yield* post(server, "/v1/start", invalid)).toEqual({ status: 400, text: "" });
  }

  const large = { ...start, profile: "x".repeat(65536) };
  expect((yield* post(server, "/v1/start", large)).status).toBe(413);
});

const approveAndPause = Effect.fn(function* (api: Api, lead: Api, ticket: Ticket) {
  const decision = answer(ticket, "approve");
  const approved = yield* lead.decide({ payload: decision });
  expect(approved.ticket.cursor).toBe(2);

  const pause = control(approved.ticket, "pause");
  const paused = yield* api.control({ payload: pause });

  return { decision, approved, pause, paused };
});

const runToCancellation = Effect.gen(function* () {
  const api = yield* listen(yield* setup);
  const lead = yield* listen(yield* session(true));

  const [first, second] = yield* Effect.all(
    [api.start({ payload: start }), api.start({ payload: start })],
    { concurrency: 2 },
  );
  expect(second).toEqual(first);
  expect(first.ticket.cursor).toBe(1);

  const receipts = yield* approveAndPause(api, lead, first.ticket);
  const resume = control(receipts.paused.ticket, "resume");
  const resumed = yield* api.control({ payload: resume });
  const cancel = control(resumed.ticket, "cancel");
  const cancelled = yield* api.control({ payload: cancel });

  expect(cancelled.ticket.cursor).toBe(5);
  expect(yield* api.status({ params: key })).toMatchObject({
    phase: "cancelled",
    ticket: cancelled.ticket,
  });

  return { first, ...receipts, resume, cancel };
});

const verifyReplay = Effect.fn(function* (prior: Effect.Success<typeof runToCancellation>) {
  const binding = { ...(yield* session()), prepare: () => Effect.succeed(undefined) };
  const api = yield* listen(binding);
  const lead = yield* listen(yield* session(true));

  const reordered = Object.fromEntries(Object.entries(start).reverse());
  const replay = yield* post(api.server, "/v1/start", reordered);
  expect(replay.status).toBe(200);
  expect(JSON.parse(replay.text)).toEqual(prior.first);

  expect(yield* lead.decide({ payload: prior.decision })).toEqual(prior.approved);
  expect(yield* api.control({ payload: prior.pause })).toEqual(prior.paused);

  const direct = yield* Operations.use((operations) => operations.start(start)).pipe(
    Effect.provide(localOperations(binding)),
  );
  expect(direct).toEqual(prior.first);

  expect(yield* counts).toEqual({ executions: 1, receipts: 5, steps: 5, intents: 1 });
});

const verifyConflicts = Effect.fn(function* (api: Api, lead: Api, ticket: Ticket) {
  const changed = { ...start, profile: "guided" };
  const reused = { ...control(ticket, "cancel"), requestId: start.requestId };
  const stale = { ...start, requestId: "REQUEST-new" };
  const wrongPlan = { ...answer(ticket, "approve"), digest: "0".repeat(64) };

  for (const [server, target, payload, reason] of [
    [api.server, "/v1/start", changed, "request"],
    [api.server, "/v1/control", reused, "request"],
    [api.server, "/v1/start", stale, "version"],
    [lead.server, "/v1/decisions", wrongPlan, "version"],
  ] as const) {
    const response = yield* post(server, target, payload);
    expect(response.status).toBe(409);
    expect(JSON.parse(response.text)).toEqual({ _tag: "Conflict", reason });
  }

  const reuses = yield* auditHistory(start.requestId, auditor);
  expect(reuses.filter((row) => row.event === "conflict")).toMatchObject([
    { actor_id: owner.actorId, action: "execution.start", result: "allowed" },
    { actor_id: owner.actorId, action: "execution.start", result: "allowed" },
  ]);
  expect(yield* auditHistory(wrongPlan.requestId, auditor)).toMatchObject([
    {
      actor_id: initial.approverId,
      action: "execution.approve",
      event: "conflict",
      result: "allowed",
    },
  ]);
});

const raceDecisions = Effect.fn(function* (server: LocalServer, ticket: Ticket) {
  const approve = answer(ticket, "approve");
  const reject = { ...answer(ticket, "reject"), requestId: "REQUEST-reject" };

  const [approval, rejection] = yield* Effect.all(
    [post(server, "/v1/decisions", approve), post(server, "/v1/decisions", reject)],
    { concurrency: 2 },
  );

  const approved = approval.status === 200;
  const winner = approved ? approval : rejection;
  const stale = approved ? rejection : approval;

  expect(winner.status).toBe(200);
  expect(stale.status).toBe(409);
  expect(JSON.parse(stale.text)).toEqual({ _tag: "Conflict", reason: "version" });

  return { approved, winner };
});

const verifyDecisionRace = Effect.gen(function* () {
  const api = yield* listen(yield* setup);
  const lead = yield* listen(yield* session(true));
  const { ticket } = yield* api.start({ payload: start });

  const { approved, winner } = yield* raceDecisions(lead.server, ticket);
  const current = yield* api.status({ params: key });

  expect(JSON.parse(winner.text)).toMatchObject({ ticket: current.ticket });
  expect(current.phase).toBe(approved ? "ready" : "failed");
  expect(current.ticket.cursor).toBe(2);

  expect(yield* counts).toEqual({
    executions: 1,
    receipts: 2,
    steps: 2,
    intents: approved ? 1 : 0,
  });
});

const verifyIdentity = Effect.fn(function* (api: Api) {
  const forged = { ...start, actorId: initial.approverId };
  expect(yield* post(api.server, "/v1/start", forged)).toEqual(forbidden);
  expect(yield* raw(api.server, config.replace("PROJECT-a", "PROJECT-b"))).toEqual(forbidden);

  const { ticket } = yield* api.start({ payload: start });
  const decision = answer(ticket, "approve");
  expect(yield* post(api.server, "/v1/decisions", decision)).toEqual(forbidden);

  const wrongRole = { ...decision, actorId: owner.actorId };
  expect(yield* post(api.server, "/v1/decisions", wrongRole)).toEqual(forbidden);

  return ticket;
});

const verifyRevoked = Effect.fn(function* (server: LocalServer, ticket: Ticket) {
  expect(yield* post(server, "/v1/start", start)).toEqual(forbidden);
  expect(yield* post(server, "/v1/control", control(ticket, "cancel"))).toEqual(forbidden);

  for (const target of [config, path + "/status", path + "/plan"]) {
    expect(yield* raw(server, target)).toEqual(forbidden);
  }
});

const exerciseReplayAccess = Effect.fn(function* (binding: ClientSession) {
  const approver = yield* session(true);
  const api = yield* listen(binding);
  const lead = yield* listen(approver);

  const first = yield* api.start({ payload: start });
  const { decision, approved, pause, paused } = yield* approveAndPause(api, lead, first.ticket);

  const formerLead = yield* listen(changeAuthority(approver, "role"));
  const revoked = yield* listen(changeAuthority(binding, "access"));

  expect(yield* post(formerLead.server, "/v1/decisions", decision)).toEqual(forbidden);
  expect(yield* post(revoked.server, "/v1/control", pause)).toEqual(forbidden);

  const changed = { ...decision, action: "reject" };
  expect(yield* post(formerLead.server, "/v1/decisions", changed)).toEqual(forbidden);

  const lostGrant = yield* listen(changeAuthority(approver, "access"));
  expect(yield* post(lostGrant.server, "/v1/decisions", changed)).toEqual(forbidden);

  expect(yield* lead.decide({ payload: decision })).toEqual(approved);
  expect(yield* api.control({ payload: pause })).toEqual(paused);
  expect(yield* counts).toEqual({ executions: 1, receipts: 3, steps: 3, intents: 1 });
});

function asActor(binding: ClientSession, actorId: string): ClientSession {
  const { guided } = binding;
  const authority: ClientSession["guided"]["authority"] = (scope, event) =>
    Effect.gen(function* () {
      const current = yield* guided.authority(scope, event);
      const facts = yield* decodeAuthority(current).pipe(Effect.orDie);

      return { ...facts, caller: { ...facts.caller, actorId } };
    });

  return { ...binding, actorId, guided: { ...guided, authority } };
}

function withSettings(
  binding: ClientSession,
  changes: { approverId?: string; expiresAt?: number },
) {
  const settings = { ...Struct.omit(initial, ["command"]), ...changes };

  return { ...binding, prepare: () => Effect.succeed(settings) };
}

const verifyIndependentStarts = Effect.gen(function* () {
  const first = yield* listen(yield* setup);
  const second = yield* listen(asActor(yield* session(), "ACTOR-second"));

  const payload = S.decodeUnknownSync(Start)({
    ...start,
    actorId: "ACTOR-second",
    runId: "RUN-second",
    executionId: "EXEC-second",
  });

  const original = yield* first.start({ payload: start });
  const other = yield* second.start({ payload });

  expect(other.requestId).toBe(original.requestId);
  expect(other.ticket.runId).toBe("RUN-second");
  expect(yield* first.start({ payload: start })).toEqual(original);
  expect(yield* second.start({ payload })).toEqual(other);

  expect(yield* counts).toEqual({ executions: 2, receipts: 2, steps: 2, intents: 0 });
});

const expireStart = Effect.gen(function* () {
  const api = yield* listen(withSettings(yield* setup, { expiresAt: 1 }));

  expect(yield* post(api.server, "/v1/start", start)).toEqual(forbidden);
  expect((yield* api.status({ params: key })).phase).toBe("failed");
});

const revokeApproval = Effect.gen(function* () {
  const api = yield* listen(yield* setup);
  const lead = yield* listen(changeAuthority(yield* session(true), "access"));
  const { ticket } = yield* api.start({ payload: start });
  const decision = answer(ticket, "approve");

  expect(yield* post(lead.server, "/v1/decisions", decision)).toEqual(forbidden);
  expect((yield* api.status({ params: key })).phase).toBe("failed");

  return decision;
});

const verifyRevokedControl = Effect.gen(function* () {
  const operator = yield* setup;
  const api = yield* listen(operator);
  const lead = yield* listen(yield* session(true));
  const revoked = yield* listen(changeAuthority(operator, "access"));

  const { ticket } = yield* api.start({ payload: start });
  const approved = yield* lead.decide({ payload: answer(ticket, "approve") });
  const pause = control(approved.ticket, "pause");

  expect(yield* post(revoked.server, "/v1/control", pause)).toEqual(forbidden);
  expect(yield* post(api.server, "/v1/control", pause)).toEqual(forbidden);
  expect(yield* counts).toEqual({ executions: 1, receipts: 3, steps: 2, intents: 1 });

  // Only the first pause revoked the grant. A later refusal cannot consume the stop key.
  const cancel = control(approved.ticket, "cancel");
  const refused = { ...pause, requestId: cancel.requestId };

  expect(yield* post(api.server, "/v1/control", refused)).toEqual(forbidden);
  expect(yield* counts).toEqual({ executions: 1, receipts: 3, steps: 2, intents: 1 });

  const stopped = yield* api.control({ payload: cancel });

  expect(yield* api.status({ params: key })).toMatchObject({
    phase: "cancelled",
    ticket: stopped.ticket,
  });
});

const verifyLength = Effect.fn(function* (api: Api, length: number) {
  const payload = S.decodeUnknownSync(Start)({
    ...start,
    requestId: "REQUEST-" + length,
    runId: "RUN-".padEnd(length, "a"),
    executionId: "EXEC-".padEnd(length, "a"),
  });
  const params = Struct.pick(payload, ["projectId", "runId", "executionId"]);
  const { ticket } = yield* api.start({ payload });

  expect(yield* api.status({ params })).toMatchObject({ ticket, phase: "waiting" });
  expect((yield* api.plan({ params })).ticket).toEqual(ticket);
});

const verifyIdLimits = Effect.gen(function* () {
  const api = yield* listen(yield* setup);

  for (const length of [100, 101, 128]) yield* verifyLength(api, length);

  const oversized = { ...start, runId: "RUN-".padEnd(129, "a") };
  expect((yield* post(api.server, "/v1/start", oversized)).status).toBe(400);
  expect(yield* counts).toEqual({ executions: 3, receipts: 3, steps: 3, intents: 0 });
});

const verifyApproverLimit = Effect.gen(function* () {
  const operator = yield* setup;
  const approverId = "ACTOR-".padEnd(128, "a");
  const invalid = yield* listen(withSettings(operator, { approverId: approverId + "a" }));

  expect(yield* post(invalid.server, "/v1/start", start)).toEqual({ status: 503, text: "" });
  expect(yield* counts).toEqual({ executions: 0, receipts: 0, steps: 0, intents: 0 });

  const api = yield* listen(withSettings(operator, { approverId }));
  const lead = yield* listen(asActor(yield* session(true), approverId));
  const { ticket } = yield* api.start({ payload: start });

  expect((yield* lead.plan({ params: key })).approverId).toBe(approverId);

  const payload = S.decodeUnknownSync(Decision)({
    ...answer(ticket, "approve"),
    actorId: approverId,
  });
  expect((yield* lead.decide({ payload })).ticket.cursor).toBe(2);
});

const denyCommands = Effect.gen(function* () {
  const operator = yield* setup;
  const restricted = yield* listen({ ...operator, allow: () => false });
  const forged = { ...start, actorId: initial.approverId, projectId: "PROJECT-other" };

  expect(yield* post(restricted.server, "/v1/start", forged)).toEqual(forbidden);
  expect(yield* post(restricted.server, "/v1/start", start)).toEqual(forbidden);

  const api = yield* listen(operator);
  const lead = yield* session(true);
  const { ticket } = yield* api.start({ payload: start });
  const { decision, pause } = yield* approveAndPause(api, yield* listen(lead), ticket);

  const former = yield* listen(changeAuthority(lead, "role"));
  const revoked = yield* listen(changeAuthority(operator, "access"));

  expect(yield* post(former.server, "/v1/decisions", decision)).toEqual(forbidden);
  expect(yield* post(revoked.server, "/v1/control", pause)).toEqual(forbidden);
});

const denialHistory = Effect.fn(function* (requestId: string, projectId: string = owner.projectId) {
  const auditor = { actorId: "ACTOR-audit", projectId, role: "auditor" };
  const rows = yield* auditHistory(requestId, Effect.succeed(auditor));

  return rows.filter((entry) => entry.result === "denied");
});

function revokeDuringPreparation(binding: ClientSession): ClientSession {
  let granted = true;

  return {
    ...binding,
    allow: () => granted,
    prepare: (input) => {
      granted = false;

      return binding.prepare(input);
    },
  };
}

const verifyLateRevocation = Effect.gen(function* () {
  const binding = yield* setup;
  const api = yield* listen(revokeDuringPreparation(binding));

  expect(yield* post(api.server, "/v1/start", start)).toEqual(forbidden);
  expect(yield* denialHistory(start.requestId)).toMatchObject([
    { actor_id: owner.actorId, event: "start", reason: "forbidden" },
  ]);
  expect(yield* counts).toEqual({ executions: 0, receipts: 0, steps: 0, intents: 0 });

  const restored = yield* listen(binding);
  expect((yield* restored.start({ payload: start })).ticket.cursor).toBe(1);
});

const verifyLateDecision = Effect.gen(function* () {
  const api = yield* listen(yield* setup);
  const { ticket } = yield* api.start({ payload: start });
  const approver = yield* session(true);
  let granted = true;

  const lead = yield* listen({
    ...approver,
    allow: () => granted,
    guided: {
      ...approver.guided,
      authority: (scope, event) => {
        granted = false;

        return approver.guided.authority(scope, event);
      },
    },
  });
  const payload = answer(ticket, "approve");

  expect(yield* post(lead.server, "/v1/decisions", payload)).toEqual(forbidden);
  expect(yield* denialHistory(payload.requestId)).toMatchObject([
    { actor_id: initial.approverId, event: "approve", result: "denied" },
  ]);
  expect(yield* counts).toEqual({ executions: 1, receipts: 1, steps: 1, intents: 0 });
});

const verifyHiddenExecution = Effect.gen(function* () {
  const operator = yield* setup;
  const api = yield* listen(operator);
  const { ticket } = yield* api.start({ payload: start });
  const former = yield* listen(changeAuthority(yield* session(true), "role"));
  const revoked = yield* listen(changeAuthority(operator, "role"));

  for (const [server, route, payload] of [
    [former.server, "/v1/decisions", answer(ticket, "approve")],
    [revoked.server, "/v1/control", control(ticket, "cancel")],
  ] as const) {
    for (const target of [{}, { runId: "RUN-absent" }, { executionId: "EXEC-absent" }]) {
      expect(yield* post(server, route, { ...payload, ...target })).toEqual(forbidden);
    }

    const history = yield* denialHistory(payload.requestId);
    expect(history).toHaveLength(3);
    for (const entry of history) {
      expect(entry).toMatchObject({ actor_id: payload.actorId, event: payload.action });
    }
  }

  expect(yield* counts).toEqual({ executions: 1, receipts: 1, steps: 1, intents: 0 });
});

const auditor = Effect.succeed({ ...owner, actorId: "ACTOR-audit", role: "auditor" });

const formerApprover = Effect.gen(function* () {
  const lead = yield* session(true);

  return yield* listen(changeAuthority(lead, { approverId: "ACTOR-replacement" }));
});

const denyFormerApprover = Effect.gen(function* () {
  const api = yield* listen(yield* setup);
  const former = yield* formerApprover;
  const { ticket } = yield* api.start({ payload: start });
  const reject = answer(ticket, "reject");

  for (const payload of [reject, answer(ticket, "approve"), { ...reject, expectedVersion: 2 }]) {
    expect(yield* post(former.server, "/v1/decisions", payload)).toEqual(forbidden);
  }

  return ticket;
});

const verifyPendingPlan = Effect.fn(function* (ticket: Ticket) {
  const api = yield* listen(yield* session());

  expect(yield* api.status({ params: key })).toMatchObject({ phase: "waiting", ticket });
  expect(yield* counts).toEqual({ executions: 1, receipts: 1, steps: 1, intents: 0 });
});

type RevocationPoint = "preparation" | "approval lookup";

function taskGrant(
  guided: ClientSession["guided"],
  taskId: string,
  revoked: () => boolean,
): ClientSession["guided"]["authorize"] {
  return (command) => {
    if (!revoked() || command.taskId !== taskId) return guided.authorize(command);

    return Effect.succeed({ ...owner, target: taskId, policy: "v2", reason: "grant" });
  };
}

// Only the task grant changes. The session, role and repository permissions stay valid.
function revokeTask(binding: ClientSession, point: RevocationPoint, taskId: string): ClientSession {
  const { guided } = binding;
  let revoked = false;

  return {
    ...binding,
    prepare: (input) => {
      if (point === "preparation") revoked = true;

      return binding.prepare(input);
    },
    guided: {
      ...guided,
      authority: (scope, event) => {
        if (point === "approval lookup") revoked = true;

        return guided.authority(scope, event);
      },
      authorize: taskGrant(guided, taskId, () => revoked),
    },
  };
}

const checkTaskDenial = Effect.fn(function* (taskId: string, requestId: string = start.requestId) {
  const rows = yield* auditHistory(requestId, auditor);

  expect(rows.at(-1)).toMatchObject({
    project_id: owner.projectId,
    actor_id: owner.actorId,
    action: "execution.start",
    event: "start",
    result: "denied",
    reason: "grant",
    target: taskId,
    policy: "v2",
  });
  expect(rows.filter((row) => row.result === "denied")).toHaveLength(1);
  expect(rows.filter((row) => row.event === "replay" || row.event === "conflict")).toEqual([]);
});

const denyNewLaunch = Effect.fn(function* (point: RevocationPoint) {
  const api = yield* listen(revokeTask(yield* setup, point, start.taskId));
  const payload = point === "preparation" ? { ...start, profile: "missing" } : start;

  expect(yield* post(api.server, "/v1/start", payload)).toEqual(forbidden);
});

const denyChangedProfile = Effect.gen(function* () {
  const binding = yield* setup;
  const { guided } = binding;
  let changed = false;

  const api = yield* listen({
    ...binding,
    guided: {
      ...guided,
      policy: () => {
        const policy = guided.policy();

        return changed ? { ...policy, capabilities: [] } : policy;
      },
      authority: (scope, event) => {
        changed = true;

        return guided.authority(scope, event);
      },
    },
  });

  expect(yield* post(api.server, "/v1/start", start)).toEqual(forbidden);
});

const verifyUncommittedLaunch = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [stored] = yield* sql`select
    (select count(*)::int from tessera_receipts) journal,
    (select count(*)::int from tessera_approvals) approvals`;

  expect(stored).toEqual({ journal: 0, approvals: 0 });
  expect(yield* counts).toEqual({ executions: 0, receipts: 0, steps: 0, intents: 0 });

  const api = yield* listen(yield* session());
  expect((yield* api.start({ payload: start })).ticket.cursor).toBe(1);
});

const otherTask = S.decodeUnknownSync(Start)({ ...start, taskId: "TASK-other" });

const denyStartDisclosure = Effect.fn(function* (payload: typeof Start.Type, taskId: string) {
  const binding = yield* setup;
  const api = yield* listen(binding);
  const first = yield* api.start({ payload: start });

  const restricted = yield* listen(revokeTask(binding, "approval lookup", taskId));
  expect(yield* post(restricted.server, "/v1/start", payload)).toEqual(forbidden);

  return first;
});

const verifyOriginalReceipt = Effect.fn(function* (
  first: Effect.Success<ReturnType<typeof denyStartDisclosure>>,
  taskId: string,
) {
  yield* checkTaskDenial(taskId);
  yield* verifyPendingPlan(first.ticket);

  const api = yield* listen(yield* session());
  expect(yield* api.start({ payload: start })).toEqual(first);
});

const verifyRejectionGrant = Effect.fn(function* (requestId: string) {
  const sql = yield* SqlClient.SqlClient;
  const [launch] = yield* sql`select event->>'operationId' as operation_id
    from tessera_journal where sequence=1`;
  const history = yield* auditHistory(requestId, auditor);

  expect(launch?.operation_id).toMatch(/^OP-/u);
  expect(history.at(-1)).toMatchObject({
    actor_id: initial.approverId,
    action: "execution.reject",
    event: "reject",
    result: "allowed",
    approval_id: expect.stringMatching(/^APPROVAL-/u),
    operation_id: launch?.operation_id,
  });
});

const verifyReassignment = Effect.fn(function* (ticket: Ticket) {
  yield* verifyPendingPlan(ticket);

  const payload = answer(ticket, "reject");
  const denials = yield* denialHistory(payload.requestId);
  expect(denials.map((row) => row.event)).toEqual(["reject", "approve", "reject"]);

  // Restoring the assignment permits refusal without granting write access.
  const lead = yield* listen(changeAuthority(yield* session(true), "access"));
  const result = yield* lead.decide({ payload });
  expect(result.ticket.cursor).toBe(2);

  yield* verifyRejectionGrant(payload.requestId);

  const former = yield* formerApprover;
  expect(yield* post(former.server, "/v1/decisions", payload)).toEqual(forbidden);
  expect(yield* post(former.server, "/v1/decisions", answer(ticket, "approve"))).toEqual(forbidden);
  expect(yield* counts).toEqual({ executions: 1, receipts: 2, steps: 2, intents: 0 });
});

const revokeWithDriftedId = Effect.gen(function* () {
  const binding = yield* setup;
  const api = yield* listen(binding);
  const lead = yield* listen(yield* session(true));
  const { ticket } = yield* api.start({ payload: start });
  const approved = yield* lead.decide({ payload: answer(ticket, "approve") });

  const drift = yield* listen(changeAuthority(binding, { approvalId: "APPROVAL-other" }));
  const pause = control(approved.ticket, "pause");
  expect(yield* post(drift.server, "/v1/control", pause)).toEqual(forbidden);

  return approved.ticket;
});

const consumedIntent = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`select approval_id,operation_id,status from tessera_approvals
    join tessera_intents using(project_id,approval_id)`;

  expect(rows).toMatchObject([
    {
      approval_id: expect.stringMatching(/^APPROVAL-/u),
      operation_id: expect.stringMatching(/^OP-/u),
    },
  ]);

  return rows[0];
});

const verifyRevokedId = Effect.fn(function* (ticket: Ticket) {
  const intent = yield* consumedIntent;
  expect(intent?.status).toBe("revoked");

  const history = yield* auditHistory(start.requestId, auditor);
  expect(history.at(-1)).toMatchObject({
    event: "retry",
    result: "denied",
    reason: "stale",
    approval_id: intent?.approval_id,
    operation_id: intent?.operation_id,
    target: start.executionId,
    policy: initial.policy,
  });

  const api = yield* listen(yield* session());
  expect(yield* api.status({ params: key })).toMatchObject({ phase: "ready", ticket });
  expect(yield* post(api.server, "/v1/control", control(ticket, "pause"))).toEqual(forbidden);
  expect(yield* counts).toEqual({ executions: 1, receipts: 3, steps: 2, intents: 1 });
});

const verifyFirstGrants = Effect.fn(function* ({
  decision,
  pause,
  resume,
  cancel,
}: Effect.Success<typeof runToCancellation>) {
  const intent = yield* consumedIntent;

  for (const command of [decision, pause, resume, cancel]) {
    const rows = yield* auditHistory(command.requestId, auditor);
    expect(rows).toMatchObject([
      {
        actor_id: command.actorId,
        action: "execution." + command.action,
        event: command.action,
        target: start.executionId,
        policy: initial.policy,
        approval_id: intent?.approval_id,
        operation_id: intent?.operation_id,
        result: "allowed",
        reason: "allow",
      },
    ]);
  }

  expect(yield* counts).toEqual({ executions: 1, receipts: 5, steps: 5, intents: 1 });
});

const interruptDecisionAudit = Effect.gen(function* () {
  const api = yield* listen(yield* setup);
  const lead = yield* listen(yield* session(true));
  const { ticket } = yield* api.start({ payload: start });
  const sql = yield* SqlClient.SqlClient;

  yield* sql`alter table tessera_audit add constraint reject_answer check(request_id <> 'REQUEST-answer')`;
  const response = yield* post(lead.server, "/v1/decisions", answer(ticket, "approve"));
  expect(response).toEqual({ status: 503, text: "" });

  return ticket;
});

const retryAfterAuditFailure = Effect.fn(function* (ticket: Ticket) {
  yield* verifyPendingPlan(ticket);

  const payload = answer(ticket, "approve");
  expect(yield* auditHistory(payload.requestId, auditor)).toEqual([]);
  expect(yield* auditHistory(start.requestId, auditor)).toMatchObject([
    { event: "start" },
    { event: "request", result: "pending" },
  ]);

  const sql = yield* SqlClient.SqlClient;
  yield* sql`alter table tessera_audit drop constraint reject_answer`;

  const lead = yield* listen(yield* session(true));
  expect((yield* lead.decide({ payload })).ticket.cursor).toBe(2);
  expect(yield* counts).toEqual({ executions: 1, receipts: 2, steps: 2, intents: 1 });
});

const denyDriftedRequest = Effect.gen(function* () {
  const api = yield* listen(changeAuthority(yield* setup, { requestId: "REQUEST-other" }));

  expect(yield* post(api.server, "/v1/start", start)).toEqual(forbidden);
});

const verifyRequestHistory = Effect.gen(function* () {
  const rows = yield* auditHistory(start.requestId, auditor);

  expect(rows).toMatchObject([
    { actor_id: owner.actorId, event: "start", result: "allowed" },
    { actor_id: owner.actorId, event: "request", result: "denied", reason: "stale" },
  ]);
  expect(yield* auditHistory("REQUEST-other", auditor)).toEqual([]);
  expect(yield* counts).toEqual({ executions: 1, receipts: 1, steps: 1, intents: 0 });
});

const staleStart = { ...start, requestId: "REQUEST-stale-start" };

const secondExecution = {
  ...start,
  requestId: "REQUEST-second",
  executionId: "EXEC-second",
  expectedVersion: 2,
};

const waitForBlockedWriter = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Revoke only after the server reaches the locked run, not after a guessed delay.
  const [row] = yield* sql<{ waiting: boolean }>`select exists (
    select 1 from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))
  ) as waiting`.pipe(
    Effect.repeat({
      while: ([state]) => !state?.waiting,
      schedule: Schedule.spaced(10),
      times: 200,
    }),
  );

  expect(row?.waiting).toBe(true);
});

const denyBlockedConflict = Effect.gen(function* () {
  const binding = yield* setup;
  let revoked = false;
  const authorize = taskGrant(binding.guided, start.taskId, () => revoked);
  const api = yield* listen({ ...binding, guided: { ...binding.guided, authorize } });
  const first = yield* api.start({ payload: start });

  const sql = yield* SqlClient.SqlClient;
  const writer = yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`select version from tessera_runs where project_id=${key.projectId} and run_id=${key.runId} for update`;
      const request = yield* Effect.forkScoped(post(api.server, "/v1/start", staleStart));

      yield* waitForBlockedWriter;
      revoked = true;

      return request;
    }),
  );

  expect(yield* Fiber.join(writer)).toEqual(forbidden);

  return first.ticket;
});

const conflictOnStart = Effect.gen(function* () {
  const api = yield* listen(yield* setup);
  yield* api.start({ payload: start });

  for (const payload of [staleStart, secondExecution]) {
    const conflict = yield* post(api.server, "/v1/start", payload);

    expect(conflict.status).toBe(409);
    expect(JSON.parse(conflict.text)).toEqual({ _tag: "Conflict", reason: "version" });
  }
});

const verifyConflictHistory = Effect.gen(function* () {
  for (const { requestId } of [staleStart, secondExecution]) {
    const rows = yield* auditHistory(requestId, auditor);

    expect(rows).toMatchObject([
      {
        actor_id: owner.actorId,
        action: "execution.start",
        target: start.taskId,
        policy: "v1",
        event: "start",
        result: "allowed",
        reason: "allow",
      },
    ]);
  }

  expect(yield* counts).toEqual({ executions: 1, receipts: 1, steps: 1, intents: 0 });

  const api = yield* listen(yield* session());

  for (const { requestId } of [staleStart, secondExecution]) {
    const runId = "RUN-" + requestId;
    const payload = S.decodeUnknownSync(Start)({ ...start, requestId, runId });

    expect((yield* api.start({ payload })).ticket.runId).toBe(runId);
  }
});

const replayCommands = Effect.gen(function* () {
  const api = yield* listen(yield* setup);
  const lead = yield* listen(yield* session(true));
  const first = yield* api.start({ payload: start });
  const { decision, approved, pause, paused } = yield* approveAndPause(api, lead, first.ticket);

  expect(yield* api.start({ payload: start })).toEqual(first);
  expect(yield* lead.decide({ payload: decision })).toEqual(approved);
  expect(yield* api.control({ payload: pause })).toEqual(paused);

  return { decision, pause };
});

const verifyReplayHistory = Effect.fn(function* ({
  decision,
  pause,
}: Effect.Success<typeof replayCommands>) {
  const history = yield* auditHistory(start.requestId, auditor);
  const approval = history.find((entry) => entry.result === "consumed");

  expect(approval).toMatchObject({
    approval_id: expect.stringMatching(/^APPROVAL-/u),
    operation_id: expect.stringMatching(/^OP-/u),
  });

  for (const input of [start, decision, pause]) {
    const rows = yield* auditHistory(input.requestId, auditor);
    const action = "action" in input ? input.action : "start";

    expect(rows.filter((entry) => entry.event === "replay")).toMatchObject([
      {
        actor_id: input.actorId,
        action: "execution." + action,
        approval_id: approval?.approval_id,
        operation_id: action === "start" ? expect.stringMatching(/^OP-/u) : approval?.operation_id,
        target: start.executionId,
        policy: initial.policy,
        result: "allowed",
      },
    ]);
  }

  expect(yield* counts).toEqual({ executions: 1, receipts: 3, steps: 3, intents: 1 });
});

const requireReplayAudit = Effect.gen(function* () {
  const api = yield* listen(yield* setup);
  const first = yield* api.start({ payload: start });
  const sql = yield* SqlClient.SqlClient;

  yield* sql`alter table tessera_audit add constraint reject_replay check(event <> 'replay')`;
  expect(yield* post(api.server, "/v1/start", start)).toEqual({ status: 503, text: "" });

  yield* sql`alter table tessera_audit drop constraint reject_replay`;
  expect(yield* api.start({ payload: start })).toEqual(first);
  expect(yield* counts).toEqual({ executions: 1, receipts: 1, steps: 1, intents: 0 });
});

const verifyJournalConflict = Effect.gen(function* () {
  const binding = yield* setup;
  yield* startExecution(start, binding.guided.authorize);

  const changed = { ...start, runId: "RUN-other", executionId: "EXEC-other", taskId: "TASK-other" };
  const restricted = yield* listen({
    ...binding,
    allow: ({ input }) => !("taskId" in input) || input.taskId !== start.taskId,
  });

  expect(yield* post(restricted.server, "/v1/start", changed)).toEqual(forbidden);
  expect(yield* denialHistory(start.requestId)).toMatchObject([
    { actor_id: owner.actorId, event: "start", reason: "forbidden" },
  ]);

  const restored = yield* listen(binding);
  const conflict = yield* post(restored.server, "/v1/start", changed);

  expect(conflict.status).toBe(409);
  expect(JSON.parse(conflict.text)).toEqual({ _tag: "Conflict", reason: "request" });

  const history = yield* auditHistory(start.requestId, auditor);
  expect(history.at(-1)).toMatchObject({
    actor_id: owner.actorId,
    target: start.taskId,
    result: "allowed",
  });
  expect(yield* counts).toEqual({ executions: 1, receipts: 0, steps: 0, intents: 0 });
});

const verifyHiddenVersion = Effect.gen(function* () {
  const api = yield* listen(yield* setup);
  const approver = yield* session(true);
  const former = yield* listen(changeAuthority(approver, "role"));
  const { ticket } = yield* api.start({ payload: start });
  const current = answer(ticket, "approve");
  const stale = { ...current, requestId: "REQUEST-stale", expectedVersion: ticket.cursor + 1 };

  expect(yield* post(former.server, "/v1/decisions", current)).toEqual(forbidden);
  expect(yield* post(former.server, "/v1/decisions", stale)).toEqual(forbidden);
  expect(yield* denialHistory(stale.requestId)).toMatchObject([
    { actor_id: initial.approverId, event: "approve", result: "denied" },
  ]);

  const lead = yield* listen(approver);
  const approved = yield* lead.decide({ payload: current });
  const late = { ...answer(approved.ticket, "reject"), requestId: "REQUEST-late" };

  expect(yield* post(former.server, "/v1/decisions", late)).toEqual(forbidden);

  const revoked = yield* listen(changeAuthority(yield* session(), "access"));
  expect(yield* post(revoked.server, "/v1/control", control(ticket, "pause"))).toEqual(forbidden);

  // The stale request cannot consume or revoke a grant.
  yield* api.control({ payload: control(approved.ticket, "pause") });
  expect(yield* counts).toEqual({ executions: 1, receipts: 3, steps: 3, intents: 1 });
});

const verifyMisboundAuthority = Effect.gen(function* () {
  const operator = yield* setup;
  const approver = yield* session(true);
  const api = yield* listen(operator);
  const { ticket } = yield* api.start({ payload: start });
  const current = answer(ticket, "approve");

  // A resolver for a different principal must not expose which version is current.
  const wrong = yield* listen({ ...approver, guided: operator.guided });
  const stale = { ...current, requestId: "REQUEST-stale", expectedVersion: ticket.cursor + 1 };

  for (const payload of [stale, current]) {
    expect(yield* post(wrong.server, "/v1/decisions", payload)).toEqual(forbidden);
    expect(yield* denialHistory(payload.requestId)).toMatchObject([
      { actor_id: initial.approverId, event: "approve", result: "denied" },
    ]);
  }

  expect(yield* counts).toEqual({ executions: 1, receipts: 1, steps: 1, intents: 0 });

  const lead = yield* listen(approver);
  yield* lead.decide({ payload: current });

  expect(yield* post(wrong.server, "/v1/decisions", current)).toEqual(forbidden);
  expect(yield* counts).toEqual({ executions: 1, receipts: 2, steps: 2, intents: 1 });
});

const foreignAccess = {
  projectId: "PROJECT-other",
  actorId: "ACTOR-other",
  target: "TASK-other",
  reason: "allow",
  policy: "foreign",
};

const denyMismatchedStarts = Effect.gen(function* () {
  const binding = yield* setup;
  const misbound = yield* listen({
    ...binding,
    guided: { ...binding.guided, authorize: () => Effect.succeed(foreignAccess) },
  });
  expect(yield* post(misbound.server, "/v1/start", start)).toEqual(forbidden);

  // Authority may change while the host resolves launch settings.
  let changed = false;
  const { guided } = binding;
  const drift = yield* listen({
    ...binding,
    prepare: (input) => {
      changed = true;

      return binding.prepare(input);
    },
    guided: {
      ...guided,
      authorize: (command) => (changed ? Effect.succeed(foreignAccess) : guided.authorize(command)),
    },
  });
  const next = { ...start, requestId: "REQUEST-drift" };

  expect(yield* post(drift.server, "/v1/start", next)).toEqual(forbidden);
  expect(yield* counts).toEqual({ executions: 0, receipts: 0, steps: 0, intents: 0 });
});

const verifyStartAudits = Effect.gen(function* () {
  for (const id of [start.requestId, "REQUEST-drift"]) {
    expect(yield* denialHistory(id, foreignAccess.projectId)).toEqual([]);

    const rows = yield* denialHistory(id);
    expect(rows).toContainEqual(
      expect.objectContaining({
        project_id: owner.projectId,
        actor_id: owner.actorId,
        event: "start",
        reason: "identity",
        target: "redacted",
        policy: "redacted",
      }),
    );
  }
});

const denyReads = Effect.gen(function* () {
  const binding = yield* setup;
  const api = yield* listen(binding);
  yield* api.start({ payload: start });

  const blocked = yield* listen({ ...binding, allow: () => false });
  const artifact = `/v1/projects/PROJECT-a/artifacts/ACTOR-other/${"0".repeat(64)}`;

  for (const target of [config, path + "/status", path + "/plan", artifact]) {
    expect(yield* raw(blocked.server, target)).toEqual(forbidden);
  }

  const restricted = yield* listen({
    ...binding,
    guided: { ...binding.guided, allow: () => false },
  });
  expect(yield* raw(restricted.server, path + "/status")).toEqual(forbidden);
  expect(yield* raw(api.server, config.replace("PROJECT-a", "PROJECT-other"))).toEqual(forbidden);

  expect((yield* api.status({ params: key })).phase).toBe("waiting");
});

const verifyReadAudits = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ request_id: string }>`select request_id,action,result from tessera_audit
    where event='read' order by id`;

  expect(rows).toMatchObject([
    { action: "read.configuration", result: "denied" },
    { action: "read.status", result: "denied" },
    { action: "read.plan", result: "denied" },
    { action: "read.artifact", result: "denied" },
    { action: "read.status", result: "denied" },
    { action: "read.configuration", result: "denied" },
    { action: "read.status", result: "allowed" },
  ]);

  for (const { request_id } of rows.slice(0, -1)) {
    expect(yield* denialHistory(request_id)).toMatchObject([
      {
        actor_id: owner.actorId,
        project_id: owner.projectId,
        target: "redacted",
        policy: "redacted",
      },
    ]);
  }
});

const verifyDenials = Effect.gen(function* () {
  const starts = yield* denialHistory(start.requestId);
  expect(starts).toMatchObject([
    { actor_id: owner.actorId, reason: "identity", target: "redacted" },
    { actor_id: owner.actorId, reason: "forbidden" },
  ]);

  expect(yield* denialHistory("REQUEST-answer")).toMatchObject([
    { actor_id: initial.approverId, reason: "forbidden" },
  ]);
  expect(yield* denialHistory("REQUEST-pause")).toMatchObject([
    { actor_id: owner.actorId, reason: "invalid" },
  ]);
});

postgresSuite("Authenticated Effect API", ({ database, reconnect }) => {
  function run<A, E>(program: Effect.Effect<A, E, SqlClient.SqlClient | Scope.Scope>) {
    return database().runPromise(Effect.scoped(program));
  }

  test("serve the versioned schema on both transports and consume it with the Effect client", () =>
    run(
      Effect.gen(function* () {
        const api = yield* listen(yield* setup);

        yield* verifyContract(api.server);
        yield* verifyPublicViews(api);
      }),
    ));

  test("reject malformed or incompatible requests before changing any execution", () =>
    run(
      Effect.gen(function* () {
        const { server } = yield* listen(yield* setup);

        yield* rejectInvalidCommands(server);

        expect((yield* raw(server, config + "?role=operator")).status).toBe(400);
        expect((yield* raw(server, config + "?profile=unknown")).status).toBe(404);
        expect((yield* raw(server, path + "/status")).status).toBe(404);

        expect(yield* counts).toEqual({ executions: 0, receipts: 0, steps: 0, intents: 0 });
      }),
    ));

  test("scope approval requests and receipts to the operator sharing a project", () =>
    run(verifyIndependentStarts));

  test("route all admitted execution identifiers through the public queries", () =>
    run(verifyIdLimits));

  test("require a reachable approver before committing a launch", () => run(verifyApproverLimit));

  test("repeat a denied start after reconnect without reopening its failed execution", async () => {
    await run(expireStart);

    await reconnect();

    await run(
      Effect.gen(function* () {
        const api = yield* listen(yield* session());

        expect(yield* post(api.server, "/v1/start", start)).toEqual(forbidden);
        expect(yield* counts).toEqual({ executions: 1, receipts: 1, steps: 1, intents: 0 });
      }),
    );
  });

  test("repeat an approval denial after a committed revocation and restored access", async () => {
    const decision = await run(revokeApproval);

    await reconnect();

    await run(
      Effect.gen(function* () {
        const lead = yield* listen(yield* session(true));

        expect(yield* post(lead.server, "/v1/decisions", decision)).toEqual(forbidden);
        expect(yield* counts).toEqual({ executions: 1, receipts: 2, steps: 2, intents: 0 });
      }),
    );
  });

  test("reserve a request key only for the control that revoked the grant", () =>
    run(verifyRevokedControl));

  test("reject a frozen profile that loses write capability during approval lookup", async () => {
    await run(denyChangedProfile);

    await reconnect();

    const denials = await run(denialHistory(start.requestId));
    expect(denials).toMatchObject([{ target: start.taskId, reason: "profile", event: "start" }]);

    await run(verifyUncommittedLaunch);
  });

  test.each(["preparation", "approval lookup"] as const)(
    "deny a new start when the task grant expires during %s",
    async (point) => {
      await run(denyNewLaunch(point));

      await reconnect();

      await run(checkTaskDenial(start.taskId));
      await run(verifyUncommittedLaunch);
    },
  );

  test.each([
    { name: "the receipt", payload: start, taskId: start.taskId },
    { name: "a conflict on the original task", payload: otherTask, taskId: start.taskId },
    { name: "a conflict on the submitted task", payload: otherTask, taskId: otherTask.taskId },
  ])(
    "hide $name when the task grant expires during approval lookup",
    async ({ payload, taskId }) => {
      const first = await run(denyStartDisclosure(payload, taskId));

      await reconnect();

      await run(verifyOriginalReceipt(first, taskId));
    },
  );

  test("deny a launch when session access expires during preparation", () =>
    run(verifyLateRevocation));

  test("deny configuration when session access expires during preparation", () =>
    run(
      Effect.gen(function* () {
        const api = yield* listen(revokeDuringPreparation(yield* setup));

        expect(yield* raw(api.server, config)).toEqual(forbidden);
      }),
    ));

  test("deny a decision when session access expires during authority lookup", () =>
    run(verifyLateDecision));

  test("hide absent runs and executions after role loss", () => run(verifyHiddenExecution));

  test("deny a former approver before a decision, version conflict and replay", async () => {
    const ticket = await run(denyFormerApprover);

    await reconnect();

    await run(verifyReassignment(ticket));
  });

  test("attribute revocation to the consumed approval despite a changed live ID", async () => {
    const ticket = await run(revokeWithDriftedId);

    await reconnect();

    await run(verifyRevokedId(ticket));
  });

  test("find each initial grant by its own request ID before any action replay", async () => {
    const commands = await run(runToCancellation);

    await reconnect();

    await run(verifyFirstGrants(commands));
  });

  test("roll back approval and intent when the command audit fails", async () => {
    const ticket = await run(interruptDecisionAudit);

    await reconnect();

    await run(retryAfterAuditFailure(ticket));
  });

  test("keep a stale authority denial under the original request after reconnect", async () => {
    await run(denyDriftedRequest);

    await reconnect();

    await run(verifyRequestHistory);
  });

  test("hide a version conflict when the task grant expires during a run lock wait", async () => {
    const ticket = await run(denyBlockedConflict);

    await reconnect();

    await run(checkTaskDenial(start.taskId, staleStart.requestId));
    await run(verifyPendingPlan(ticket));
  });

  test("retain start authorization across a version conflict without reserving the key", async () => {
    await run(conflictOnStart);

    await reconnect();

    await run(verifyConflictHistory);
  });

  test("retain replay authorization after reconnect without issuing new receipts", async () => {
    const payloads = await run(replayCommands);

    await reconnect();

    await run(verifyReplayHistory(payloads));
  });

  test("withhold a receipt when replay authorization cannot be recorded", () =>
    run(requireReplayAudit));

  test("hide an internal start conflict after losing access to its original task", () =>
    run(verifyJournalConflict));

  test("hide stale and invalid transitions after role or grant loss", () =>
    run(verifyHiddenVersion));

  test("deny a mismatched approver on stale, current and replayed decisions", () =>
    run(verifyMisboundAuthority));

  test("attribute mismatched start grants to the session before and after preparation", async () => {
    await run(denyMismatchedStarts);

    await reconnect();

    await run(verifyStartAudits);
  });

  test("retain read decisions under the authenticated caller across reconnect", async () => {
    await run(denyReads);

    await reconnect();

    await run(verifyReadAudits);
  });

  test("audit rejected commands and retries under the trusted actor and command key", async () => {
    await run(denyCommands);

    await reconnect();

    await run(verifyDenials);
  });

  test("return original receipts across concurrent submissions, later versions and restart", async () => {
    const prior = await run(runToCancellation);

    await reconnect();

    await run(verifyReplay(prior));
  });

  test("distinguish key reuse from stale decisions and reject a plan without granting work", () =>
    run(
      Effect.gen(function* () {
        const api = yield* listen(yield* setup);
        const lead = yield* listen(yield* session(true));
        const { ticket } = yield* api.start({ payload: start });

        yield* verifyConflicts(api, lead, ticket);

        const rejected = yield* lead.decide({ payload: answer(ticket, "reject") });
        const late = yield* post(api.server, "/v1/control", control(ticket, "cancel"));
        expect(late.status).toBe(409);

        expect(yield* api.status({ params: key })).toMatchObject({
          phase: "failed",
          ticket: rejected.ticket,
        });
        expect(yield* counts).toEqual({ executions: 1, receipts: 2, steps: 2, intents: 0 });
      }),
    ));

  test("serialize different decisions at one expected version", () => run(verifyDecisionRace));

  test("withhold original decisions and controls after a role or grant changes", () =>
    run(
      Effect.gen(function* () {
        yield* exerciseReplayAccess(yield* setup);
      }),
    ));

  test("bind identity to the server and reauthorize reads, writes and receipt replay", () =>
    run(
      Effect.gen(function* () {
        const binding = yield* setup;
        let granted = true;
        const api = yield* listen({ ...binding, allow: () => granted });

        const ticket = yield* verifyIdentity(api);

        granted = false;
        yield* verifyRevoked(api.server, ticket);

        const revoked = yield* listen({
          ...binding,
          guided: {
            ...binding.guided,
            authorize: () =>
              Effect.succeed({ ...owner, target: start.taskId, reason: "grant", policy: "v2" }),
          },
        });

        expect(yield* post(revoked.server, "/v1/start", start)).toEqual(forbidden);
        expect(yield* counts).toEqual({ executions: 1, receipts: 1, steps: 1, intents: 0 });
      }),
    ));

  test("enforce artifact ownership and live grants without exposing whether denied bytes exist", () =>
    run(
      Effect.gen(function* () {
        const api = yield* listen(yield* setup);
        const lead = yield* listen(yield* session(true));

        const bytes = Uint8Array.of(0, 1, 255, 128);
        const reference = yield* storeArtifact(owner, bytes, 60);
        const params = { ...reference, projectId: start.projectId, ownerId: owner.actorId };
        const target = "/v1/projects/PROJECT-a/artifacts/ACTOR-owner/" + reference.digest;

        expect(yield* api.artifact({ params })).toEqual(bytes);
        expect(yield* raw(lead.server, target)).toEqual({ status: 404, text: "" });

        yield* setReader(owner, reference.digest, initial.approverId, true);
        expect(yield* lead.artifact({ params })).toEqual(bytes);

        yield* setReader(owner, reference.digest, initial.approverId, false);
        expect(yield* raw(lead.server, target)).toEqual({ status: 404, text: "" });
      }),
    ));

  test("roll back the guided transition if its public receipt cannot commit", () =>
    run(
      Effect.gen(function* () {
        const api = yield* listen(yield* setup);
        const sql = yield* SqlClient.SqlClient;

        yield* sql`alter table tessera_client_commands add constraint inject_fault check(false)`;
        expect(yield* post(api.server, "/v1/start", start)).toEqual({ status: 503, text: "" });
        expect(yield* counts).toEqual({ executions: 0, receipts: 0, steps: 0, intents: 0 });

        yield* sql`alter table tessera_client_commands drop constraint inject_fault`;
        expect((yield* api.start({ payload: start })).ticket.cursor).toBe(1);
      }),
    ));
});
