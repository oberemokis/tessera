import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Effect, Result, Schedule } from "effect";
import type { Run } from "./core/guided.ts";
import type { GuidedHost } from "./guided.ts";
import { targetFor } from "./orchestration/guided.ts";
import { resolveRun, type Layer } from "./orchestration/settings.ts";
import type { Authority } from "./state/postgres-guided.ts";
import { resolveConfiguration } from "./workspace/configuration.ts";
import { registerProject } from "./workspace/roots.ts";
import { openCode, type Options } from "./runtime/opencode.ts";
import { Reconciliation } from "./runtime/runtime.ts";

/** Wait for the runtime outcome and idle history to agree without advancing the run. */
export const completedSession = Effect.fn(function* (host: GuidedHost, run: Run) {
  const work = run.progress;
  if (work._tag !== "interrupt" && work._tag !== "observe") throw Error("Expected pending work");

  const target = yield* targetFor(run, work);
  const layer = openCode({
    ...host.service,
    directory: work.lease.path,
    workspace: work.lease.identity,
  });
  const query = Effect.gen(function* () {
    const resolver = yield* Reconciliation;

    return yield* resolver.reconcile({ target, session: work.session });
  });

  const result = yield* query.pipe(
    Effect.repeat({
      while: (r) => r.state === "running" || r.state === "unknown",
      times: 50,
      schedule: Schedule.spaced(100),
    }),
    Effect.provide(layer),
  );
  if (result.state !== "completed") throw Error(`Expected completed session, got ${result.state}`);

  return result.reference;
});

/** Initialize the isolated OpenCode service checkout at a known clean revision. */
export function repository(cwd: string, contents: string) {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env: { PATH: process.env.PATH, HOME: dirname(cwd), GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8",
    }).trim();

  git("init", "-q");
  writeFileSync(join(cwd, ".gitignore"), "/.tessera/local/\n");
  writeFileSync(join(cwd, "fixture.txt"), contents);

  git("add", ".gitignore", "fixture.txt", "opencode.jsonc");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "fixture",
  );

  return git("rev-parse", "HEAD");
}

export function launch(base: string, maxAttempts = 2, ...preferences: Layer[]) {
  const config = {
    version: 1,
    defaultProfile: "guided",
    profiles: {
      guided: {
        orchestrator: { use: "standard:orchestrator/sequential", maxAttempts },
        stages: [
          { id: "plan", harness: "planning", produces: "plan" },
          { id: "approve", decision: "accept-plan", requires: ["plan"] },
          { id: "implement", harness: "development" },
          { id: "test", harness: "testing" },
          { id: "review", harness: "review" },
        ],
      },
    },
    evaluation: { checks: ["tracked"] },
  };
  const files = new Map([["tessera.jsonc", JSON.stringify(config)]]);
  const [source] = Result.getOrThrow(resolveConfiguration(files));
  if (!source) throw Error("Missing test configuration");

  const snapshot = Result.getOrThrow(
    resolveRun([{ ...source, kind: "project" }, ...preferences], {}),
  );

  return {
    command: {
      _tag: "StartExecution",
      schemaVersion: 1,
      projectId: "PROJECT-a",
      actorId: "ACTOR-owner",
      requestId: "REQUEST-first",
      runId: "RUN-guided",
      executionId: "EXEC-one",
      taskId: "TASK-a",
      expectedVersion: 0,
    },
    plan: "Keep the fixture file intact and answer Done.",
    base,
    policy: "v1",
    approverId: "ACTOR-lead",
    expiresAt: Date.UTC(2099, 0, 1),
    snapshot,
  };
}

function authority(approver: boolean): Authority {
  return (scope) => {
    const { actorId, projectId, target, stageId, environment, action } = scope;
    const context = { actorId, projectId, stageId, environment };
    const caller = approver
      ? { actorId: "ACTOR-lead", projectId, role: "approver" }
      : { actorId: "ACTOR-owner", projectId, role: "operator" };

    return Effect.succeed({
      caller,
      live: scope,
      access: {
        ...context,
        action,
        resource: { projectId, target },
        lineage: [{ ...context, target, role: "implementer" }],
        tools: [action],
      },
    });
  };
}

const policy: GuidedHost["policy"] = () => ({
  bindings: new Map([
    ["orchestrator:standard:orchestrator/sequential", { capabilities: [] }],
    ["harness:planning", { capabilities: [] }],
    ["decision:accept-plan", { capabilities: [] }],
    ["harness:development", { capabilities: ["write"], mutates: true }],
    ["harness:testing", { capabilities: [], checks: ["tracked"] }],
    ["harness:review", { capabilities: [] }],
  ]),
  capabilities: ["write", "loadSession", "dispatch", "observe", "requestCancellation"],
  requiredChecks: ["tracked"],
  maxAttempts: 2,
  commands: [],
  roots: new Map(),
  paths: new Map(),
});

async function check({ candidate, trial, directory }: Parameters<GuidedHost["test"]>[0]) {
  const actual = await readFile(join(directory, "fixture.txt"), "utf8");

  return [
    {
      criterion: "tracked",
      tool: "tracked",
      observation: trial,
      trial,
      candidate,
      source: "fresh",
      command: ["read", "fixture.txt"],
      operation: "completed",
      check: actual === "approved" ? "passed" : "failed",
      failures: [],
    },
  ];
}

export async function client(service: Options, approver = false): Promise<GuidedHost> {
  const project = await Effect.runPromise(registerProject(service.directory));

  return {
    project,
    service,
    policy,
    test: check,
    authority: authority(approver),
    authorizationRevision: () => 0n,
    allow: (key) => key.projectId === "PROJECT-a",
    authorize: ({ actorId, projectId, taskId }) =>
      Effect.succeed({
        actorId,
        projectId,
        target: taskId,
        policy: "v1",
        reason: "allow",
      }),
  };
}
