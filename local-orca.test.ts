import { execFileSync } from "node:child_process";
import { basename, dirname, join } from "node:path";
import { Effect, Schema as S, Struct } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import type { Connection } from "./api/cli-fixture.ts";
import { openCode } from "./api/opencode-fixture.ts";
import { Plan, Receipt } from "./api/operations.ts";
import { orca, orcaTerminal } from "./api/orca-fixture.ts";
import type { Ticket } from "./core/guided.ts";
import { client, completedSession, launch, repository } from "./guided-fixture.ts";
import { readGuided, stepGuided, type GuidedHost } from "./guided.ts";
import { initial, listen, owner, start } from "./local-api-fixture.ts";
import { migrateOperations } from "./runtime/operations.ts";
import { fixture } from "./runtime/service-fixture.ts";
import { migrate } from "./state/migrations.ts";
import { setReader, storeArtifact, type Reference } from "./state/postgres-artifacts.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";
import { migrateGuided } from "./state/postgres-guided.ts";

type Service = Parameters<Parameters<typeof fixture>[0]>[0];
type App = "Orca" | "OpenCode";
type Ownership = "managed" | "external";

const selection = { taskId: start.taskId, profile: "guided" };
const target = Struct.pick(start, ["runId", "executionId"]);
const receipt = S.decodeUnknownSync(Receipt);
const settings = {
  profile: "guided",
  orchestrator: { use: "standard:orchestrator/sequential", maxAttempts: 2 },
  checks: ["tracked"],
  responseLength: "detailed",
};

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["worktree", ...args], {
    cwd,
    env: { PATH: process.env.PATH, HOME: dirname(cwd), GIT_CONFIG_NOSYSTEM: "1" },
    encoding: "utf8",
  });
}

function checkout(root: string, ownership: Ownership) {
  const base = repository(root, "approved");
  const path = join(dirname(root), "linked");

  if (ownership === "external") git(root, "add", "-q", "--detach", path, base);

  return { root, base, ownership, path: ownership === "managed" ? root : path };
}

const setup = Effect.fn(function* (service: Service, ownership: Ownership) {
  yield* migrate;
  yield* migrateOperations;
  yield* migrateGuided;

  const tree = checkout(service.options.directory, ownership);
  const reference = yield* storeArtifact(owner, Uint8Array.of(0, 1, 255), 0);
  const proposed = launch(tree.base, 2, {
    kind: "private",
    file: "developer.jsonc",
    config: { version: 1, output: { responseLength: "detailed" } },
  });

  let allowed = true;
  let current = proposed;
  const prepare = () =>
    Effect.succeed({
      ...Struct.omit(current, ["command"]),
      inputEvidence: reference.digest,
      ...(ownership === "external" ? { externalPath: tree.path } : {}),
    });

  const guided = yield* Effect.promise(() => client(service.options));
  const lead = yield* Effect.promise(() => client(service.options, true));
  const binding = { ...owner, allow: () => allowed, prepare };

  const operator = yield* listen({ ...binding, guided });
  const approver = yield* listen({ ...binding, guided: lead, actorId: initial.approverId });

  return {
    tree,
    reference,
    guided,
    operator: { server: operator.server, actorId: owner.actorId },
    approver: { server: approver.server, actorId: initial.approverId },
    setAccess(value: boolean) {
      allowed = value;
    },
    changeDefaults() {
      current = launch(tree.base, 1);
    },
  };
});

type Scenario = Effect.Success<ReturnType<typeof setup>>;
type Actor = { server: Connection; actorId: string };

const project = ["--project", owner.projectId];
const execution = [...project, "--run", target.runId, "--execution", target.executionId];
const profile = ["--task", selection.taskId, "--profile", selection.profile];

function change(ticket: Ticket, actorId: string, request: string) {
  return [
    ...execution,
    "--actor",
    actorId,
    "--request",
    request,
    "--cursor",
    String(ticket.cursor),
    "--digest",
    ticket.digest,
  ];
}

const terminal = Effect.fn(function* (root: string, path: string, actor: Actor) {
  const runtime = yield* orca(root);
  const call = yield* orcaTerminal(runtime, path);
  const { server, actorId } = actor;
  const config = ["config", ...project, ...profile];

  return {
    wrongRoot: call(server, config, "/wrong"),
    profile: call(server, config),
    begin: call(server, [
      "start",
      ...execution,
      ...profile,
      "--actor",
      actorId,
      "--request",
      start.requestId,
    ]),
    plan: call(server, ["plan", ...execution]),
    status: call(server, ["status", ...execution]),
    evidence: ({ ownerId, digest }: Reference) =>
      call(server, ["evidence", ...project, "--owner", ownerId, "--digest", digest]),
    decide: (ticket: Ticket, id: string) =>
      call(server, ["decide", ...change(ticket, actorId, id), "--action", "approve"]),
    control: (action: "pause" | "resume", ticket: Ticket) =>
      call(server, [action, ...change(ticket, actorId, "REQUEST-" + action)]),
  };
});

const connect = Effect.fn(function* (app: App, root: string, path: string, actor: Actor) {
  if (app === "Orca") return yield* terminal(root, path, actor);

  const scope = { projectId: owner.projectId, actorId: actor.actorId };
  const { call } = yield* openCode(actor.server, scope, path);

  return {
    profile: call("profile", selection),
    begin: call("start", { ...target, ...selection, requestId: start.requestId }),
    plan: call("plan", target),
    status: call("attach", target),
    evidence: (ref: Reference) => call("evidence", ref),
    decide: (ticket: Ticket, requestId: string) =>
      call("decide", {
        ...target,
        requestId,
        action: "approve",
        digest: ticket.digest,
        expectedVersion: ticket.cursor,
      }),
  };
});

const begin = Effect.fn(function* (env: Scenario, app: App) {
  const { tree, operator, reference } = env;
  const first = yield* connect(app, tree.root, tree.path, operator);

  expect(yield* first.profile).toEqual(settings);
  const { ticket } = receipt(yield* first.begin);
  const view = S.decodeUnknownSync(Plan, { onExcessProperty: "error" })(yield* first.plan);

  expect(view).toEqual({
    ...settings,
    ticket,
    base: tree.base,
    taskId: selection.taskId,
    plan: initial.plan,
    approverId: initial.approverId,
    expiresAt: initial.expiresAt,
    contextVersion: ticket.digest,
    inputEvidence: reference,
    workspace: { ownership: tree.ownership, id: expect.stringMatching(/^[0-9a-f]{64}$/u) },
    pendingDecision: "accept-plan",
  });
  expect(yield* first.evidence(reference)).toEqual({ ...reference, base64: "AAH/" });

  return view;
});

const answer = Effect.fn(function* (env: Scenario, app: App, view: typeof Plan.Type) {
  const { tree, approver, reference } = env;
  const lead = yield* connect(app, tree.root, tree.path, approver);

  expect(yield* lead.plan).toEqual(view);
  expect(yield* lead.evidence(reference)).toEqual({ error: "missing" });

  yield* setReader(owner, reference.digest, approver.actorId, true);
  expect(yield* lead.evidence(reference)).toEqual({ ...reference, base64: "AAH/" });

  const approve = lead.decide(view.ticket, "REQUEST-approve");
  const result = receipt(yield* approve);
  expect(result.ticket).toEqual({ ...view.ticket, cursor: view.ticket.cursor + 1 });
  expect(yield* approve).toEqual(result);
  expect(yield* lead.decide(view.ticket, "REQUEST-stale")).toEqual({ error: "version" });

  return result.ticket;
});

const resume = Effect.fn(function* (env: Scenario, ready: Ticket) {
  const { tree, operator } = env;
  const session = yield* terminal(tree.root, tree.path, operator);

  expect(yield* session.wrongRoot).toEqual({ error: "invalid" });
  expect(yield* session.status).toEqual({ ticket: ready, phase: "ready", evidence: null });

  const paused = receipt(yield* session.control("pause", ready));
  expect(yield* session.status).toMatchObject({ ticket: paused.ticket, phase: "paused" });

  return receipt(yield* session.control("resume", paused.ticket)).ticket;
});

const dispatch = Effect.fn(function* (env: Scenario, ready: Ticket, service: Service) {
  const { guided } = env;
  const open = yield* stepGuided(guided, ready);
  const send = yield* stepGuided(guided, open);
  const observe = yield* stepGuided(guided, send);

  yield* Effect.promise(service.waitForRequest);
  const pending = yield* readGuided(guided, observe);
  if (pending.progress._tag !== "observe") throw Error("Expected pending work");

  return { send, observe, work: pending.progress };
});

const reconnect = Effect.fn(function* (
  env: Scenario,
  app: App,
  path: string,
  view: typeof Plan.Type,
) {
  const { tree, operator } = env;
  const next = yield* connect(app, tree.root, path, operator);
  const status = { ticket: view.ticket, phase: "observe", evidence: null };

  expect(yield* next.status).toMatchObject(app === "Orca" ? status : { status });
  expect(yield* next.plan).toEqual(view);
  expect(yield* next.profile).toMatchObject({
    responseLength: "short",
    orchestrator: { maxAttempts: 1 },
  });

  env.setAccess(false);
  expect(yield* next.plan).toEqual({ error: "forbidden" });
  expect(yield* next.evidence(env.reference)).toEqual({ error: "forbidden" });
  env.setAccess(true);
});

type Pending = Effect.Success<ReturnType<typeof dispatch>>;

function verifyCheckout(
  tree: Scenario["tree"],
  original: string,
  view: typeof Plan.Type,
  { work }: Pending,
) {
  const trees = git(tree.root, "list", "--porcelain");

  if (tree.ownership === "external") {
    expect(trees).toBe(original);
    expect(work.lease.path).toBe(tree.path);
    expect(work.lease.identity).toBe(view.workspace.id);
  } else {
    expect(basename(work.lease.path)).toBe("execution-" + view.workspace.id);
    expect(trees.match(/^worktree /gmu)).toHaveLength(2);
  }

  return trees;
}

const operation = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select project_id, run_id, execution_id, operation_id, session_id,
    binding->'target'->>'attemptId' as attempt, binding->'target'->>'workspace' as workspace,
    submitted from tessera_opencode`;
});

const verifyHandoffs = Effect.fn(function* (
  env: Scenario,
  apps: App[],
  pending: Pending,
  view: typeof Plan.Type,
  trees: string,
) {
  const { send, observe, work } = pending;
  const original = yield* operation;
  expect(original).toEqual([
    {
      project_id: owner.projectId,
      run_id: start.runId,
      execution_id: start.executionId,
      operation_id: expect.any(String),
      session_id: work.session,
      attempt: expect.any(String),
      workspace: work.lease.identity,
      submitted: true,
    },
  ]);

  for (const app of apps) {
    yield* Effect.scoped(reconnect(env, app, work.lease.path, view));

    expect(yield* stepGuided(env.guided, send)).toEqual(observe);
    expect(yield* stepGuided(env.guided, observe)).toEqual(observe);
    expect((yield* readGuided(env.guided, observe)).progress).toEqual(work);
    expect(yield* operation).toEqual(original);
    expect(git(env.tree.root, "list", "--porcelain")).toBe(trees);
  }
});

const verifyCompletion = Effect.fn(function* (host: GuidedHost, { observe, work }: Pending) {
  const run = yield* readGuided(host, observe);
  const reference = yield* completedSession(host, run);

  const capture = yield* stepGuided(host, observe);

  expect(capture).toEqual({ ...observe, cursor: observe.cursor + 1 });
  const result = yield* readGuided(host, capture);
  if (result.progress._tag !== "capture") throw Error("Missing runtime completion");

  expect(result.progress).toEqual({ ...work, _tag: "capture", reference });
  expect(reference.startsWith(work.session + ":")).toBe(true);
});

const handoff = Effect.fn(function* (service: Service, ownership: Ownership) {
  const env = yield* setup(service, ownership);
  const first = ownership === "managed" ? "OpenCode" : "Orca";
  const second = ownership === "managed" ? "Orca" : "OpenCode";
  const original = git(env.tree.root, "list", "--porcelain");

  const review = yield* Effect.scoped(begin(env, first));
  env.changeDefaults();

  const ready = yield* Effect.scoped(answer(env, second, review));
  const resumed = yield* Effect.scoped(resume(env, ready));
  expect(git(env.tree.root, "list", "--porcelain")).toBe(original);

  const pending = yield* dispatch(env, resumed, service);
  const trees = verifyCheckout(env.tree, original, review, pending);
  const view = { ...review, ticket: pending.observe, pendingDecision: null };

  yield* verifyHandoffs(env, [first, second, first], pending, view, trees);
  const submitted = yield* operation;

  service.finish();
  yield* verifyCompletion(env.guided, pending);

  expect(yield* operation).toEqual(submitted);
  expect(service.prompts()).toBe(1);
  expect(service.calls()).toBe(1);
});

postgresSuite("Orca client handoff", ({ database }) => {
  for (const ownership of ["managed", "external"] as const) {
    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      `switch clients at approval and during a single dispatch (${ownership} tree)`,
      () =>
        fixture(async (service) => {
          await database().runPromise(Effect.scoped(handoff(service, ownership)));
        }),
      180000,
    );
  }
});
