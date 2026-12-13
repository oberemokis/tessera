import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { type GuidedHost } from "./guided.ts";
import { resolveRun } from "./orchestration/settings.ts";
import type { Authority } from "./state/postgres-guided.ts";
import { resolveConfiguration } from "./workspace/configuration.ts";
import { registerProject } from "./workspace/roots.ts";
import type { Options } from "./runtime/opencode.ts";

export function launch(base: string, maxAttempts = 2) {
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

  const snapshot = Result.getOrThrow(resolveRun([{ ...source, kind: "project" }], {}));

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
