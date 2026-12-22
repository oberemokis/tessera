import { fixtureGit } from "./workspace/git-fixture.ts";
import { writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Effect, Result, Schedule } from "effect";
import { legacyAdapter, type Binding } from "./core/binding.ts";
import type { Run } from "./core/guided.ts";
import type { GuidedHost } from "./guided.ts";
import { targetFor } from "./orchestration/guided.ts";
import { resolveRun, type Layer } from "./orchestration/settings.ts";
import type { Authority } from "./state/postgres-guided.ts";
import { allowTestStart, denyTestStart } from "./state/start-fixture.ts";
import { resolveConfiguration } from "./workspace/configuration.ts";
import { registerProject } from "./workspace/roots.ts";
import {
  agentContract,
  createRegistry,
  type Executor,
  type Registration,
} from "./runtime/adapters.ts";
import { openCodeExecutor, type Options } from "./runtime/opencode.ts";
import { Reconciliation } from "./runtime/runtime.ts";
import { awaitingSessionOutcome } from "./runtime/service-fixture.ts";

/** A guided run is settled only after it succeeds, fails, or confirms cancellation. */
export function guidedInProgress(run: Run) {
  return !["succeeded", "failed", "cancelled"].includes(run.progress._tag);
}

/** The binding selects an agent executor rather than a check operation. */
function bindsAgent({ contract }: Binding) {
  return contract.id === agentContract.id;
}

/** Name the adapter the run recorded. Only a run without bindings defaults to OpenCode. */
function recordedAdapter({ definition }: Run) {
  return definition.bindings?.find(bindsAgent)?.adapter ?? legacyAdapter;
}

/** Find the host's registration with this adapter name. */
function registered({ executors }: GuidedHost, adapter: string) {
  /** The registration carries the recorded adapter name. */
  function isRecorded(entry: Registration<Executor>) {
    return entry.adapter === adapter;
  }

  return [...executors.entries.values()].find(isRecorded);
}

/** Require the executor the run recorded. */
function recordedExecutor(host: GuidedHost, run: Run) {
  const adapter = recordedAdapter(run);

  const executor = registered(host, adapter);

  if (!executor) {
    throw Error(`Missing executor ${adapter}`);
  }

  return executor.implementation;
}

/** Wait for the runtime outcome and idle history to agree without advancing the run. */
export const completedSession = Effect.fn(function* (host: GuidedHost, run: Run) {
  const work = run.progress;

  /** The current work involves neither interruption nor observation. */
  function isNeitherInterruptNorObservation(candidate: typeof work) {
    return candidate._tag !== "interrupt" && candidate._tag !== "observe";
  }

  if (isNeitherInterruptNorObservation(work)) {
    throw Error("Expected pending work");
  }

  const target = yield* targetFor(run, work);

  const place = {
    directory: work.lease.path,
    workspace: work.lease.identity,
  };

  // Waiting for an outcome must never be able to submit a prompt.
  const layer = recordedExecutor(host, run).bind(place, Effect.succeed(false));

  /** Reconcile the pending session against the run's resolved target. */
  const query = Effect.gen(function* () {
    const resolver = yield* Reconciliation;

    return yield* resolver.reconcile({
      target,
      session: work.session,
    });
  });

  const result = yield* query.pipe(
    Effect.repeat({
      while: awaitingSessionOutcome,
      times: 50,
      schedule: Schedule.spaced(100),
    }),
    Effect.provide(layer),
  );
  if (result.state !== "completed") {
    throw Error(`Expected completed session, got ${result.state}`);
  }

  return result.reference;
});

/** Initialize the isolated OpenCode service checkout at a known clean revision. */
export function repository(cwd: string, contents: string) {
  /** Run Git in the fixture directory, returning trimmed output or throwing on failure. */
  function git(...args: string[]) {
    return fixtureGit(dirname(cwd), cwd, ...args).trim();
  }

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

/** Build guided launch settings, defaulting to two attempts and throwing on configuration errors. */
export function launch(base: string, maxAttempts = 2, ...preferences: Layer[]) {
  const config = {
    version: 1,
    defaultProfile: "guided",
    profiles: {
      guided: {
        orchestrator: {
          use: "standard:orchestrator/sequential",
          maxAttempts,
        },
        stages: [
          {
            id: "plan",
            harness: "planning",
            produces: "plan",
          },
          {
            id: "approve",
            decision: "accept-plan",
            requires: ["plan"],
          },
          {
            id: "implement",
            harness: "development",
          },
          {
            id: "test",
            harness: "testing",
          },
          {
            id: "review",
            harness: "review",
          },
        ],
      },
    },
    evaluation: {
      checks: ["tracked"],
    },
  };

  const files = new Map([["tessera.jsonc", JSON.stringify(config)]]);

  const [source] = Result.getOrThrow(resolveConfiguration(files));
  if (!source) {
    throw Error("Missing test configuration");
  }

  const snapshot = Result.getOrThrow(
    resolveRun(
      [
        {
          ...source,
          kind: "project",
        },
        ...preferences,
      ],
      {},
    ),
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

/** Grant review authority to the lead for this project. */
function lead(projectId: Parameters<Authority>[0]["projectId"]) {
  return {
    actorId: "ACTOR-lead",
    projectId,
    role: "approver",
  } as const;
}

/** Give the execution owner operator privileges for this project. */
function owner(projectId: Parameters<Authority>[0]["projectId"]) {
  return {
    actorId: "ACTOR-owner",
    projectId,
    role: "operator",
  } as const;
}

/** Select a project caller without coupling host creation to a particular role. */
type Caller =
  /** Resolve the project's reviewer. */
  | typeof lead
  /** Resolve its operator. */
  | typeof owner;

/** Resolve the selected principal against each incoming approval scope. */
function authority(callerFor: Caller): Authority {
  return (
    /** Return the selected caller, original scope, and access for the requested action. */
    function buildScopedAccess(scope) {
      const { actorId, projectId, target, stageId, environment, action } = scope;

      const context = {
        actorId,
        projectId,
        stageId,
        environment,
      };

      const caller = callerFor(projectId);

      return Effect.succeed({
        caller,
        live: scope,
        access: {
          ...context,
          action,
          resource: {
            projectId,
            target,
          },
          lineage: [
            {
              ...context,
              target,
              role: "implementer",
            },
          ],
          tools: [action],
        },
      });
    }
  );
}

/** Allow development writes, require the tracked check, and limit attempts to two. */
const policy: GuidedHost["policy"] = () => ({
  bindings: new Map([
    [
      "orchestrator:standard:orchestrator/sequential",
      {
        capabilities: [],
      },
    ],
    [
      "harness:planning",
      {
        capabilities: [],
      },
    ],
    [
      "decision:accept-plan",
      {
        capabilities: [],
      },
    ],
    [
      "harness:development",
      {
        capabilities: ["write"],
        mutates: true,
      },
    ],
    [
      "harness:testing",
      {
        capabilities: [],
        checks: ["tracked"],
      },
    ],
    [
      "harness:review",
      {
        capabilities: [],
      },
    ],
  ]),
  capabilities: ["write", "loadSession", "dispatch", "observe", "requestCancellation"],
  requiredChecks: ["tracked"],
  maxAttempts: 2,
  commands: [],
  roots: new Map(),
  paths: new Map(),
});

/** Pass only when fixture.txt contains exactly the word approved; propagate read failures. */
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

/** Keep the same host permissions and project while denying the start grant. */
export function denyGuidedStart(host: GuidedHost): GuidedHost {
  return {
    ...host,
    authorize: denyTestStart,
  };
}

/** Bind the supplied principal to a newly registered project. */
async function registerHost(service: Options, callerFor: Caller): Promise<GuidedHost> {
  const project = await Effect.runPromise(registerProject(service.directory));

  const executors = Result.getOrThrow(createRegistry([openCodeExecutor(service)]));

  return {
    project,
    executors,
    policy,
    test: check,
    authority: authority(callerFor),

    /** Always return zero as the fixture's authorization revision. */
    authorizationRevision: () => 0n,

    /** Allow access only for keys belonging to project PROJECT-a. */
    allow: (key) => key.projectId === "PROJECT-a",

    authorize: allowTestStart,
  };
}

/** Register the service with execution-owner permissions. */
export function operatorClient(service: Options) {
  return registerHost(service, owner);
}

/** Register the service with approval permissions. */
export function approverClient(service: Options) {
  return registerHost(service, lead);
}

/** Preserve the original fixture entry point for callers selecting a role by flag. */
export function client(service: Options, approver = false): Promise<GuidedHost> {
  return approver ? approverClient(service) : operatorClient(service);
}
