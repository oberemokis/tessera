import { fixtureGit, repositoryGit } from "./workspace/git-fixture.ts";
import { fixture as deliveryFixture, temporaryRoot } from "./workspace/delivery-fixture.ts";
import { integrate } from "./workspace/delivery.ts";
import { provision } from "./workspace/roots.ts";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { Effect, Result, Schedule, Schema as S, type Scope, Struct } from "effect";
import { SqlClient, type SqlConnection } from "effect/sql";
import { expect, test } from "vitest";
import { type Connection, terminal as standaloneCli } from "./api/cli-fixture.ts";
import { openCode } from "./api/opencode-fixture.ts";
import { claudeExecutor, type ClaudeOptions } from "./runtime/claude.ts";
import { liveInstallation, liveProgram, type LiveSession } from "./runtime/claude-live-fixture.ts";
import { claudeStore } from "./runtime/claude-store.ts";
import type { Layer } from "./orchestration/settings.ts";
import { Plan, Receipt, Start } from "./api/operations.ts";
import {
  orca,
  orcaOutput,
  orcaService,
  orcaTerminal,
  quote,
  type Runtime,
  terminalService,
} from "./api/orca-fixture.ts";
import { type ControlledWorker, supervisedOrca } from "./api/orca-worker-fixture.ts";
import type { NativeRequest, Reply } from "./core/decision.ts";
import type { DecisionAdapter, SentReply } from "./runtime/decisions.ts";
import { orcaDecisions } from "./runtime/orca-decisions.ts";
import type { Ticket } from "./core/guided.ts";
import { sha256 } from "./digest.ts";
import type { ClientSession } from "./local-api.ts";
import { receiptOf } from "./local-decisions-fixture.ts";
import {
  evaluateImports,
  type StartedCheck,
  type StartedOperation,
} from "./evaluation/evidence.ts";
import {
  agentContract,
  createRegistry,
  recallBinding,
  resolveBinding,
  type Place,
} from "./runtime/adapters.ts";
import {
  openCodeOutputs,
  orcaOutputs,
  outputContract,
  type OutputReader,
} from "./runtime/native-output.ts";
import type { ModelCall, Scenario as ModelScenario } from "./runtime/service-fixture.ts";
import { startExecution } from "./state/postgres.ts";
import { allowTestStart } from "./state/start-fixture.ts";
import {
  approverClient,
  operatorClient,
  completedSession,
  launch,
  repository,
} from "./guided-fixture.ts";
import { type GuidedHost, readGuided, stepGuided } from "./guided.ts";
import { initial, listen, owner, start } from "./local-api-fixture.ts";
import { migrateOperations, uncertain } from "./runtime/operations.ts";
import { configureModel } from "./runtime/loopback-fixture.ts";
import { withRootInstructions } from "./runtime/restricted-fixture.ts";
import { expectServiceCount } from "./runtime/service-assertions.ts";
import { awaitingSessionOutcome, fixture } from "./runtime/service-fixture.ts";
import { savedOperations } from "./runtime/access-fixture.ts";
import { negotiate } from "./runtime/negotiation.ts";
import { openCode as openCodeAdapter } from "./runtime/opencode.ts";
import {
  observeWorker,
  type OrcaCommand,
  orcaCommand,
  OrcaWorker,
  releaseWorker,
  stopWorker,
  workerUnit,
} from "./runtime/orca-work.ts";
import { type SavedWork, workStore } from "./runtime/work-store.ts";
import {
  decideWork,
  releasesLease,
  type WorkDecision,
  type WorkObservation,
} from "./runtime/work.ts";
import { Dispatch, Observation, RuntimeFailure, Sessions, Target } from "./runtime/runtime.ts";
import { migrate } from "./state/migrations.ts";
import {
  importArtifact,
  readImport,
  setReader,
  storeArtifact,
  type ImportRecord,
  type Reference,
} from "./state/postgres-artifacts.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";
import { migrateGuided } from "./state/postgres-guided.ts";

/** The fixture supplies a service for tracking requests and controlling completion. */
type Service = Parameters<Parameters<typeof fixture>[0]>[0];

/** Callers choose between Orca terminal commands and OpenCode client requests. */
type App =
  /** Orca routes the actor's requests through the terminal. */
  | "Orca"
  /** OpenCode scopes client requests to the project and actor. */
  | "OpenCode"
  /** The Tessera CLI runs outside of Orca. */
  | "Standalone";

/** Callers select a managed execution worktree or an existing external worktree. */
type Ownership =
  /** The runtime creates a separate execution worktree during dispatch. */
  | "managed"
  /** The runtime reuses the supplied external worktree for execution. */
  | "external";

const selection = {
  taskId: start.taskId,
  profile: "guided",
};

const target = Struct.pick(start, ["runId", "executionId"]);

/** Validate a command receipt returned through the real terminal handoff. */
const receipt = S.decodeUnknownSync(Receipt);

const settings = {
  profile: "guided",
  orchestrator: {
    use: "standard:orchestrator/sequential",
    maxAttempts: 2,
  },
  checks: ["tracked"],
  responseLength: "detailed",
};

/** Run Git worktree commands synchronously, returning UTF-8 output or throwing on failure. */
function git(cwd: string, ...args: string[]) {
  return fixtureGit(dirname(cwd), cwd, "worktree", ...args);
}

/** Initialize the repository and add a detached worktree only for external ownership. */
function checkout(root: string, ownership: Ownership) {
  const base = repository(root, "approved");

  const path = join(dirname(root), "linked");

  if (ownership === "external") {
    git(root, "add", "-q", "--detach", path, base);
  }

  return {
    root,
    base,
    ownership,
    path: ownership === "managed" ? root : path,
  };
}

/** Link the run to the caller's existing worktree. */
function suppliedCheckout(externalPath: string) {
  return {
    externalPath,
  };
}

/** Leave path selection to the manager. */
function managedCheckout() {
  return {};
}

/** Supply the settings of a session that offers pending decisions. */
type Offered = ClientSession["decisions"];

/** Let the executor offer pending decisions only to a session that asks for them. */
function executorOptions(
  options: Service["options"],
  decisions: Offered,
): Service["options"] & {
  /** Offer the pending decisions of the sessions. */
  readonly decisions?: true;
} {
  return decisions
    ? {
        ...options,
        decisions: true,
      }
    : options;
}

/** Leave the key out, because a session without it offers no pending decisions. */
function sessionOffer(decisions: Offered) {
  return decisions
    ? {
        decisions,
      }
    : {};
}

/** Say how the hosts of a scenario run the agent stage. */
type Hosting = {
  /** Add the choice of an executor to the private settings of the developer. */
  readonly settings: Pick<Layer["config"], "runtime">;

  /** Give a host of the fixture its executors. */
  readonly host: (host: GuidedHost) => GuidedHost;
};

/** Leave the host of the fixture as it is. */
function unchangedHost(host: GuidedHost) {
  return host;
}

/** A run without a configured choice keeps the OpenCode executor of the fixture. */
const openCodeHosting: Hosting = {
  settings: {},
  host: unchangedHost,
};

/** Migrate storage and prepare the checkout, evidence, and operator and approver servers. */
const setup = Effect.fn(function* (
  service: Service,
  ownership: Ownership,
  plan = initial.plan,
  decisions?: Offered,
  hosting: Hosting = openCodeHosting,
) {
  yield* migrate;

  yield* migrateOperations;

  yield* migrateGuided;

  const tree = checkout(service.options.directory, ownership);

  const reference = yield* storeArtifact(owner, Uint8Array.of(0, 1, 255), 0);

  const proposed = launch(tree.base, 2, {
    kind: "private",
    file: "developer.jsonc",
    config: {
      version: 1,
      output: {
        responseLength: "detailed",
      },
      ...hosting.settings,
    },
  });

  let allowed = true;
  let current = {
    ...proposed,
    plan,
  };

  /** Supply launch settings without the command, plus the evidence digest and any external path. */
  const prepare = () =>
    Effect.succeed({
      ...Struct.omit(current, ["command"]),
      inputEvidence: reference.digest,
      ...(ownership === "external" ? suppliedCheckout(tree.path) : managedCheckout()),
    });

  const guided = yield* Effect.promise(
    /** Create the operator's guided client using the fixture's service options. */
    function openOperatorClient() {
      return operatorClient(executorOptions(service.options, decisions));
    },
  );

  const lead = yield* Effect.promise(
    /** Create the approver's guided client using the fixture's service options. */
    function openApproverClient() {
      return approverClient(executorOptions(service.options, decisions));
    },
  );

  const binding = {
    ...owner,
    ...sessionOffer(decisions),
    /** Report whether the shared access setting currently permits requests. */
    allow: () => allowed,
    prepare,
  };

  const hosted = hosting.host(guided);

  const operator = yield* listen({
    ...binding,
    guided: hosted,
  });

  const approver = yield* listen({
    ...binding,
    guided: hosting.host(lead),
    actorId: initial.approverId,
  });

  return {
    tree,
    reference,
    guided: hosted,
    operator: {
      server: operator.server,
      actorId: owner.actorId,
    },
    approver: {
      server: approver.server,
      actorId: initial.approverId,
    },

    /** Enable or disable access for both the operator and approver. */
    setAccess(value: boolean) {
      allowed = value;
    },

    /** Switch launch defaults to one attempt and short responses. */
    changeDefaults() {
      current = launch(tree.base, 1);
    },
  };
});

/** Callers receive checkout details, evidence, clients, and controls for access and launch defaults. */
type Scenario = Effect.Success<ReturnType<typeof setup>>;

/** Callers supply the actor's server connection and identifier. */
type Actor = {
  /** Callers supply the server connection for the actor's requests. */
  server: Connection;
  /** Callers specify which actor issues requests through the connection. */
  actorId: string;
};

const project = ["--project", owner.projectId];

const profile = ["--task", selection.taskId, "--profile", selection.profile];

/** Name one imported file that a run starts with. */
type Selected = {
  /** Name the stored content as `<ownerId>/<sha256>`. */
  readonly reference: string;

  /** Identify the stored content. */
  readonly digest: string;

  /** State the media type that the import reported. */
  readonly type: string;

  /** Say whether the stage can run without this file. */
  readonly required: boolean;
};

/** Name one run of the suite and the files that it starts with. */
type Launched = {
  /** Name the run. */
  readonly runId: typeof start.runId;

  /** Name the execution of the run. */
  readonly executionId: typeof start.executionId;

  /** Name the start request. */
  readonly requestId: typeof start.requestId;

  /** List the files in the order of delivery. */
  readonly inputs: readonly Selected[];
};

const firstRun: Launched = {
  ...target,
  requestId: start.requestId,
  inputs: [],
};

/** Name the run and the execution on the command line. */
function executionArguments({ runId, executionId }: Pick<Launched, "runId" | "executionId">) {
  return [...project, "--run", runId, "--execution", executionId];
}

/** Write one input as a start takes it. */
function inputText({ reference, required }: Selected) {
  const mode = required ? "required" : "optional";

  return `${reference}:${mode}`;
}

/** Name one input with its flag. */
function inputFlag(selected: Selected) {
  return ["--input", inputText(selected)];
}

/** Leave the key out, because an absent list must not change the digest of the request. */
function listedInputs({ inputs }: Launched) {
  return inputs.length > 0
    ? {
        inputs: inputs.map(inputText),
      }
    : {};
}

/** Name the manifest entry that the plan shows for one input. */
function manifestEntry({ digest, type, required }: Selected) {
  return {
    digest,
    type,
    required,
  };
}

/** A run without inputs has a plan without the key. */
function plannedInputs({ inputs }: Launched) {
  return inputs.length > 0
    ? {
        inputs: inputs.map(manifestEntry),
      }
    : {};
}

/** Build execution arguments with the actor, request ID, ticket cursor, and digest. */
function change(ticket: Ticket, actorId: string, request: string, chosen: Launched = firstRun) {
  return [
    ...executionArguments(chosen),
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

/** Name a listed decision as a reply repeats it. */
type Listed = {
  /** Identify the decision. */
  readonly decisionId: string;

  /** Repeat the digest of the shown request. */
  readonly seen: string;
};

/** Write the text of one field as the flags of the command line. */
function valueFlag([key, text]: [string, unknown]) {
  return ["--value", `${key}=${String(text)}`];
}

/** Write a reply as the flags of the command line. */
function replyFlags(reply: Reply) {
  if (reply.kind === "permission") {
    return reply.decision === "once" ? ["--allow-once"] : ["--reject"];
  }

  if (reply.kind === "dismiss") {
    return ["--dismiss"];
  }

  return Object.entries(reply.values).flatMap(valueFlag);
}

const configArguments = ["config", ...project, ...profile];

/** Run one command of the Tessera CLI against a server and give its JSON reply. */
type CommandLine = (server: Connection, args: string[]) => Effect.Effect<unknown>;

/** Name the commands of the Tessera CLI, whichever process runs them. */
function cliCommands(call: CommandLine, actor: Actor, chosen: Launched) {
  const { server, actorId } = actor;

  const execution = executionArguments(chosen);

  return {
    profile: call(server, configArguments),
    begin: call(server, [
      "start",
      ...execution,
      ...profile,
      "--actor",
      actorId,
      "--request",
      chosen.requestId,
      ...chosen.inputs.flatMap(inputFlag),
    ]),
    plan: call(server, ["plan", ...execution]),
    status: call(server, ["status", ...execution]),
    pending: call(server, ["decision", "list", ...execution]),

    /** Reply to a listed decision with the flags of the command line. */
    answerDecision: ({ decisionId, seen }: Listed, requestId: string, reply: Reply) =>
      call(server, [
        "decision",
        "answer",
        ...execution,
        "--decision",
        decisionId,
        "--request",
        requestId,
        "--seen",
        seen,
        ...replyFlags(reply),
      ]),

    /** Import a file that lies below the directory of the terminal. */
    importFile: (file: string) => call(server, ["import", file, ...project]),

    /** Request project evidence through Orca using its owner ID and digest. */
    evidence: ({ ownerId, digest }: Reference) =>
      call(server, ["evidence", ...project, "--owner", ownerId, "--digest", digest]),

    /** Request plan approval through Orca using the ticket and request ID. */
    decide: (ticket: Ticket, id: string) =>
      call(server, ["decide", ...change(ticket, actorId, id, chosen), "--action", "approve"]),

    /** Request a pause or resume using the ticket and an action-specific request ID. */
    control: (
      action:
        /** The operator asks Orca to pause the current execution. */
        | "pause"
        /** The operator asks Orca to resume the paused execution. */
        | "resume",
      ticket: Ticket,
    ) => call(server, [action, ...change(ticket, actorId, "REQUEST-" + action, chosen)]),
  };
}

/** Prepare Orca terminal commands for an actor at the supplied checkout path. */
const terminal = Effect.fn(function* (
  root: string,
  path: string,
  actor: Actor,
  chosen: Launched = firstRun,
) {
  const runtime = yield* orca(root);

  const call = yield* orcaTerminal(runtime, path);

  return {
    wrongRoot: call(actor.server, configArguments, "/wrong"),
    ...cliCommands(call, actor, chosen),
  };
});

/** Run one command in the real CLI outside of Orca. A refusal arrives on the error stream. */
const standaloneReply = Effect.fn(
  /** Read the one line of the reply, then the exit status of the process. */
  function* readStandaloneReply(server: Connection, args: string[], directory: string) {
    const child = yield* standaloneCli(server, args, directory);

    const line = yield* child.next;

    const { code, stderr } = yield* child.exit;

    if (code === 0) {
      return line;
    }

    const refusal: unknown = JSON.parse(stderr);

    return refusal;
  },
  Effect.scoped,
);

/** Bind the standalone CLI to the workspace that the other clients work in. */
function standaloneAt(directory: string) {
  /** Run one command there and read its reply. */
  function runCommand(server: Connection, args: string[]) {
    return standaloneReply(server, args, directory);
  }

  return runCommand;
}

/** Connect the actor through one client at the selected workspace path. */
const connect = Effect.fn(function* (
  app: App,
  root: string,
  path: string,
  actor: Actor,
  chosen: Launched = firstRun,
) {
  if (app === "Orca") {
    return yield* terminal(root, path, actor, chosen);
  }

  if (app === "Standalone") {
    return cliCommands(standaloneAt(path), actor, chosen);
  }

  const run = Struct.pick(chosen, ["runId", "executionId"]);

  const scope = {
    projectId: owner.projectId,
    actorId: actor.actorId,
  };

  const { call } = yield* openCode(actor.server, scope, path);

  return {
    profile: call("profile", selection),
    begin: call("start", {
      ...run,
      ...selection,
      requestId: chosen.requestId,
      ...listedInputs(chosen),
    }),
    plan: call("plan", run),
    status: call("attach", run),
    pending: call("pending", run),

    /** Reply to a listed decision through the plugin. */
    answerDecision: ({ decisionId, seen }: Listed, requestId: string, reply: Reply) =>
      call("answer", {
        ...run,
        decisionId,
        requestId,
        seen,
        reply,
      }),

    /** Request evidence from OpenCode using the supplied artifact reference. */
    evidence: (ref: Reference) => call("evidence", ref),

    /** Submit approval through OpenCode with the ticket digest, expected version, and request ID. */
    decide: (ticket: Ticket, requestId: string) =>
      call("decide", {
        ...run,
        requestId,
        action: "approve",
        digest: ticket.digest,
        expectedVersion: ticket.cursor,
      }),
  };
});

/** Name the executor that a plan shows for the agent stage. */
type ShownExecutor = {
  /** Name the adapter of the binding. */
  readonly adapter: string;

  /** Say which choice named the adapter. */
  readonly origin: object;
};

/** A run without a configured choice shows the legacy executor. */
const legacyExecutor: ShownExecutor = {
  adapter: "opencode",
  origin: {
    _tag: "legacy",
  },
};

/** Start the guided execution, verify its settings and evidence, and return the plan. */
const begin = Effect.fn(function* (
  env: Scenario,
  app: App,
  chosen: Launched = firstRun,
  executor: ShownExecutor = legacyExecutor,
) {
  const { tree, operator, reference } = env;

  const first = yield* connect(app, tree.root, tree.path, operator, chosen);

  /** The guided profile specifies detailed responses, tracked checks, and up to two sequential attempts. */
  function expectInitialGuidedProfile(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectInitialGuidedProfile(yield* first.profile, settings);

  const { ticket } = receipt(yield* first.begin);

  const view = S.decodeUnknownSync(Plan, {
    onExcessProperty: "error",
  })(yield* first.plan);

  /** The plan awaits acceptance with the original settings, ticket, workspace, approver, and input evidence. */
  function expectPlanAwaitingApproval(observed: typeof view, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectPlanAwaitingApproval(view, {
    ...settings,
    ticket,
    base: tree.base,
    taskId: selection.taskId,
    plan: initial.plan,
    approverId: initial.approverId,
    expiresAt: initial.expiresAt,
    contextVersion: ticket.digest,
    inputEvidence: reference,
    workspace: {
      ownership: tree.ownership,
      id: expect.stringMatching(/^[0-9a-f]{64}$/u),
    },
    pendingDecision: "accept-plan",
    bindings: [
      {
        stage: "implement",
        contract: agentContract,
        ...executor,
        required: ["loadSession", "dispatch", "observe", "requestCancellation"],
        gaps: [],
      },
    ],
    ...plannedInputs(chosen),
  });

  /** The operator receives the evidence reference and original bytes in Base64. */
  function expectOperatorEvidenceBytes(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectOperatorEvidenceBytes(yield* first.evidence(reference), {
    ...reference,
    base64: "AAH/",
  });

  return view;
});

/** Approve through the second client, verify permissions and retries, and return the updated ticket. */
const answer = Effect.fn(function* (env: Scenario, app: App, view: typeof Plan.Type) {
  const { tree, approver, reference } = env;

  const lead = yield* connect(app, tree.root, tree.path, approver);

  /** The approver sees the operator's original plan despite changed defaults. */
  function expectSameApprovalPlan(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectSameApprovalPlan(yield* lead.plan, view);

  /** The service reports missing evidence before the approver gains read access. */
  function expectMissingApproverEvidence(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectMissingApproverEvidence(yield* lead.evidence(reference), {
    error: "missing",
  });

  yield* setReader(owner, reference.digest, approver.actorId, true);

  /** The approver receives the evidence reference and Base64 payload after gaining read access. */
  function expectGrantedEvidenceRead(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectGrantedEvidenceRead(yield* lead.evidence(reference), {
    ...reference,
    base64: "AAH/",
  });

  const approve = lead.decide(view.ticket, "REQUEST-approve");

  const result = receipt(yield* approve);

  /** Approval advances the ticket cursor by one and preserves all other ticket details. */
  function expectApprovalCursorAdvance(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectApprovalCursorAdvance(result.ticket, {
    ...view.ticket,
    cursor: view.ticket.cursor + 1,
  });

  /** Repeating the same approval request returns the original receipt. */
  function expectRepeatedApprovalReceipt(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectRepeatedApprovalReceipt(yield* approve, result);

  /** A new approval request using the old ticket returns a version error. */
  function expectStaleApprovalRejection(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectStaleApprovalRejection(yield* lead.decide(view.ticket, "REQUEST-stale"), {
    error: "version",
  });

  return result.ticket;
});

/** Verify Orca's ready and paused states, then resume and return the new ticket. */
const resume = Effect.fn(function* (env: Scenario, ready: Ticket) {
  const { tree, operator } = env;

  const session = yield* terminal(tree.root, tree.path, operator);

  /** Orca rejects configuration requests from the wrong root as invalid. */
  function expectInvalidProjectRoot(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectInvalidProjectRoot(yield* session.wrongRoot, {
    error: "invalid",
  });

  /** Orca reports the approved ticket as ready with no evidence. */
  function expectReadyWithoutEvidence(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectReadyWithoutEvidence(yield* session.status, {
    ticket: ready,
    phase: "ready",
    evidence: null,
  });

  const paused = receipt(yield* session.control("pause", ready));

  /** Orca reports the paused phase with the ticket from the pause receipt. */
  function expectPausedTicket(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  expectPausedTicket(yield* session.status, {
    ticket: paused.ticket,
    phase: "paused",
  });

  return receipt(yield* session.control("resume", paused.ticket)).ticket;
});

/** Return both dispatch tickets and pending work, or throw outside the observation phase. */
const dispatch = Effect.fn(function* (
  env: Scenario,
  ready: Ticket,
  service: Service,
  selects = false,
  started: Effect.Effect<unknown, unknown, SqlClient.SqlClient> = Effect.promise(
    service.waitForRequest,
  ),
) {
  const { guided } = env;

  const open = yield* stepGuided(guided, ready);

  const send = yield* stepGuided(guided, open);

  // A run with inputs first saves its selection and submits it in the following step.
  const submit = selects ? yield* stepGuided(guided, send) : send;

  const observe = yield* stepGuided(guided, submit);

  yield* started;

  const pending = yield* readGuided(guided, observe);
  if (pending.progress._tag !== "observe") {
    throw Error("Expected pending work");
  }

  return {
    send,
    observe,
    work: pending.progress,
  };
});

/** Orca exposes the observation directly. */
function observationStatus(ticket: Ticket) {
  return {
    ticket,
    phase: "observe",
    evidence: null,
  };
}

/** OpenCode nests that same observation under its status field. */
function attachmentStatus(status: ReturnType<typeof observationStatus>) {
  return {
    status,
  };
}

/** Reopen a client, read the pending execution, then revoke access on that same connection. */
const visitPendingExecution = Effect.fn(function* (
  env: Scenario,
  app: App,
  path: string,
  view: typeof Plan.Type,
) {
  const next = yield* connect(app, env.tree.root, path, env.operator);

  const reconnected = yield* next.status;

  const status = observationStatus(view.ticket);

  expectObservationStatus(reconnected, app === "OpenCode" ? attachmentStatus(status) : status);

  const plan = yield* next.plan;

  expectPreservedPlan(plan, view);

  const profile = yield* next.profile;

  expectRevisedProfileDefaults(profile, {
    responseLength: "short",
    orchestrator: {
      maxAttempts: 1,
    },
  });

  env.setAccess(false);

  const deniedPlan = yield* next.plan;

  expectPlanAccessDenied(deniedPlan, {
    error: "forbidden",
  });

  const deniedEvidence = yield* next.evidence(env.reference);

  expectEvidenceAccessDenied(deniedEvidence, {
    error: "forbidden",
  });

  env.setAccess(true);
});

/** The reconnected client reports the observation ticket and no evidence. */
function expectObservationStatus(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** The reconnected client shows the original plan with no pending decision. */
function expectPreservedPlan(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The current profile specifies short responses and a single attempt. */
function expectRevisedProfileDefaults(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** The service forbids plan access after the operator loses permission. */
function expectPlanAccessDenied(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The service forbids evidence access after the operator loses permission. */
function expectEvidenceAccessDenied(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Dispatch supplies the send ticket, observation ticket, and pending work. */
type Pending = Effect.Success<ReturnType<typeof dispatch>>;

/** External dispatch reuses the supplied tree and the workspace ID in the plan. */
function expectExternalCheckout(
  trees: string,
  lease: Pending["work"]["lease"],
  original: string,
  path: string,
  workspace: string,
) {
  expect(trees).toBe(original);
  expect(lease.path).toBe(path);
  expect(lease.identity).toBe(workspace);
}

/** Matches from listing registered Git worktrees. */
type ListedWorktrees =
  /** One header per registered path. */
  | RegExpMatchArray
  /** The listing contained no headers. */
  | null;

/** Managed dispatch adds one execution-specific checkout alongside the repository root. */
function expectManagedCheckout(
  directory: string,
  worktrees: ListedWorktrees,
  name: string,
  count: number,
) {
  expect(directory).toBe(name);
  expect(worktrees).toHaveLength(count);
}

/** Describe the single submitted operation before any client has reattached. */
function submittedOperation(work: Pending["work"]) {
  return [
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
  ];
}

/** Read stored OpenCode operations with execution, session, attempt, workspace, and submission details. */
const operation = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select project_id, run_id, execution_id, operation_id, session_id,
    binding->'target'->>'attemptId' as attempt, binding->'target'->>'workspace' as workspace,
    submitted from tessera_opencode`;
});

/** Exactly one submitted OpenCode operation links the execution, session, attempt, and leased workspace. */
function expectSingleSubmittedOperation(observed: readonly SqlConnection.Row[], expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Replaying the send step returns the original observation ticket. */
function expectSendReplayTicket(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Polling pending work returns the same observation ticket. */
function expectStableObservationTicket(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Reading progress after each client switch returns the original pending work. */
function expectUnchangedPendingWork(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/**
 * Check that the submitted operation survives a handoff or completion unchanged.
 * @param observed - Rows after the transition.
 * @param expected - Original rows for this sequence of transitions.
 * @returns Nothing; a changed or duplicate operation fails the scenario.
 */
function expectUnchangedOperation(
  observed: readonly SqlConnection.Row[],
  expected: readonly SqlConnection.Row[],
) {
  expect(observed).toEqual(expected);
}

/** Git lists the same worktrees after each client switch. */
function expectStableHandoffWorktrees(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Capture advances the observation ticket's cursor by one without changing other fields. */
function expectCaptureCursorAdvance(observed: Ticket, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Capture preserves the pending work details and adds the completion reference. */
function expectCapturedWorkReference(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The completion reference starts with the session ID followed by a colon. */
function expectSessionReferencePrefix(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** Approval, pausing, and resuming leave Git's original worktree listing unchanged. */
function expectOriginalWorktreesBeforeDispatch(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Compare the checkout used for dispatch with the workspace chosen during approval. */
function verifyDispatchCheckout(
  tree: Scenario["tree"],
  work: Pending["work"],
  review: typeof Plan.Type,
  original: string,
) {
  const trees = git(tree.root, "list", "--porcelain");

  if (tree.ownership === "external") {
    expectExternalCheckout(trees, work.lease, original, tree.path, review.workspace.id);
  } else {
    expectManagedCheckout(
      basename(work.lease.path),
      trees.match(/^worktree /gmu),
      "execution-" + review.workspace.id,
      2,
    );
  }

  return trees;
}

/** Replaying dispatch and polling after a disconnect must leave both the ticket and work intact. */
const verifyPendingReplay = Effect.fn(function* (env: Scenario, pending: Pending) {
  const { send, observe, work } = pending;

  const replay = yield* stepGuided(env.guided, send);

  expectSendReplayTicket(replay, observe);

  const waiting = yield* stepGuided(env.guided, observe);

  expectStableObservationTicket(waiting, observe);

  const current = yield* readGuided(env.guided, observe);

  expectUnchangedPendingWork(current.progress, work);
});

/** Release each client before checking that the operation and checkout survive the switch. */
const verifyClientSwitches = Effect.fn(function* (
  env: Scenario,
  apps: readonly App[],
  review: typeof Plan.Type,
  pending: Pending,
  trees: string,
  ledger: typeof operation = operation,
) {
  const { observe, work } = pending;

  const view = {
    ...review,
    ticket: observe,
    pendingDecision: null,
  };

  const initial = yield* ledger;

  expectSingleSubmittedOperation(initial, submittedOperation(work));

  for (const app of apps) {
    // Close the client before replay: a surviving connection could mask lost durable state.
    yield* Effect.scoped(visitPendingExecution(env, app, work.lease.path, view));

    yield* verifyPendingReplay(env, pending);

    const record = yield* ledger;

    expectUnchangedOperation(record, initial);

    const listing = git(env.tree.root, "list", "--porcelain");

    expectStableHandoffWorktrees(listing, trees);
  }
});

/** Capture the completed session exactly one step after its last pending observation. */
const verifyCapture = Effect.fn(function* (env: Scenario, pending: Pending) {
  const { observe, work } = pending;

  const run = yield* readGuided(env.guided, observe);

  const reference = yield* completedSession(env.guided, run);

  const capture = yield* stepGuided(env.guided, observe);

  expectCaptureCursorAdvance(capture, {
    ...observe,
    cursor: observe.cursor + 1,
  });

  const result = yield* readGuided(env.guided, capture);
  if (result.progress._tag !== "capture") {
    throw Error("Missing runtime completion");
  }

  expectCapturedWorkReference(result.progress, {
    ...work,
    _tag: "capture",
    reference,
  });

  expectSessionReferencePrefix(reference.startsWith(work.session + ":"), true);
});

/** Switch clients during approval and dispatch, then verify a single service invocation. */
const handoff = Effect.fn(function* (service: Service, ownership: Ownership) {
  const env = yield* setup(service, ownership);

  const first = ownership === "managed" ? "OpenCode" : "Orca";

  const second = ownership === "managed" ? "Orca" : "OpenCode";

  const original = git(env.tree.root, "list", "--porcelain");

  const review = yield* Effect.scoped(begin(env, first));

  env.changeDefaults();

  const ready = yield* Effect.scoped(answer(env, second, review));

  const resumed = yield* Effect.scoped(resume(env, ready));

  const beforeDispatch = git(env.tree.root, "list", "--porcelain");

  expectOriginalWorktreesBeforeDispatch(beforeDispatch, original);

  const pending = yield* dispatch(env, resumed, service);

  const trees = verifyDispatchCheckout(env.tree, pending.work, review, original);

  yield* verifyClientSwitches(env, [first, second, first], review, pending, trees);

  const submitted = yield* operation;

  service.finish();

  yield* verifyCapture(env, pending);

  const completed = yield* operation;

  expectUnchangedOperation(completed, submitted);

  expectServiceCount(service.prompts(), 1);

  expectServiceCount(service.calls(), 1);
});

/** Read stored Claude operations in the same columns as the OpenCode operations. */
const claudeOperation: typeof operation = Effect.gen(
  /** Select the target fields from the saved binding. */
  function* readClaudeOperations() {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select project_id, run_id, execution_id, operation_id, session_id,
      binding->'target'->>'attemptId' as attempt, binding->'target'->>'workspace' as workspace,
      submitted from tessera_claude`;
  },
);

/** Name the installed program of one live case. */
type Installation = ReturnType<typeof liveInstallation>;

/** Prepare the installed program, whose path only a requested live run has. */
function requestedInstallation() {
  if (!liveProgram) {
    throw Error("Set TESSERA_TEST_CLAUDE to the Claude Code executable");
  }

  return liveInstallation(liveProgram);
}

/** Kill what still runs and remove the private files of the case. */
function disposeInstallation(live: Installation) {
  return Effect.sync(live.dispose);
}

/** Choose the Claude executor by a private setting and register it alone. */
function claudeHosting(options: ClaudeOptions): Hosting {
  const executors = Result.getOrThrow(createRegistry([claudeExecutor(options)]));

  /** Replace the executors of a host of the fixture. */
  function claudeHost(host: GuidedHost) {
    return {
      ...host,
      executors,
    };
  }

  return {
    settings: {
      runtime: {
        adapter: "claude",
      },
    },
    host: claudeHost,
  };
}

/** Read the process and the session of the started run. Without a process ID nothing is signaled. */
const startedSession = Effect.gen(
  /** Require a row with a saved process. */
  function* readStartedSession() {
    const sql = yield* SqlClient.SqlClient;

    const [started] = yield* sql<LiveSession>`select pid, session_id as session
      from tessera_claude where pid is not null`;

    if (!started) {
      throw Error("Missing Claude session");
    }

    return started;
  },
);

/** Hold the started session, so that it cannot end while the clients change. */
const holdSession = Effect.fn(
  /** Stop the group of the session that the dispatch started. */
  function* holdStartedSession(live: Installation) {
    const started = yield* startedSession;

    live.hold(started);
  },
);

/** Keep the process ID of each line that names the session, without keeping its command. */
function sessionProcesses({ session }: LiveSession) {
  const listing = execFileSync("ps", ["-ww", "-Ao", "pid=,command="], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });

  /** The command of the process carries the ID of the session. */
  function namesSession(line: string) {
    return line.includes(`--session-id ${session}`);
  }

  /** Take the process ID, which leads the line. */
  function processId(line: string) {
    return Number.parseInt(line, 10);
  }

  return listing.split("\n").filter(namesSession).map(processId);
}

/** Wait until the resumed session has no process left. */
function sessionEnd(started: LiveSession) {
  /** Poll for up to one minute, because the model decides how long the work takes. */
  async function awaitSessionEnd() {
    /** List what still runs of the session. */
    function running() {
      return sessionProcesses(started);
    }

    await expect
      .poll(running, {
        timeout: 60000,
        interval: 200,
      })
      .toEqual([]);
  }

  return Effect.promise(awaitSessionEnd);
}

/** The one started process still carries the session, and no other process does. */
function expectOneSessionProcess(observed: readonly number[], expected: readonly number[]) {
  expect(observed).toEqual(expected);
}

/** The OpenCode executor has no saved operation. */
function expectNoOpenCodeOperation(observed: readonly SqlConnection.Row[]) {
  expect(observed).toEqual([]);
}

/** Visit a pending Claude run through every client and check that nothing starts again. */
const claudeHandoff = Effect.fn(function* handOffClaude(service: Service, ownership: Ownership) {
  const live = yield* Effect.acquireRelease(
    Effect.sync(requestedInstallation),
    disposeInstallation,
  );

  const hosting = claudeHosting(live.options(["Read"]));

  const env = yield* setup(service, ownership, initial.plan, undefined, hosting);

  yield* claudeStore.migrate;

  const first = ownership === "managed" ? "OpenCode" : "Orca";

  const second = ownership === "managed" ? "Orca" : "OpenCode";

  const original = git(env.tree.root, "list", "--porcelain");

  const review = yield* Effect.scoped(
    begin(env, first, firstRun, {
      adapter: "claude",
      origin: {
        _tag: "default",
        from: ["private:developer.jsonc"],
      },
    }),
  );

  env.changeDefaults();

  const ready = yield* Effect.scoped(answer(env, second, review));

  const resumed = yield* Effect.scoped(resume(env, ready));

  const beforeDispatch = git(env.tree.root, "list", "--porcelain");

  expectOriginalWorktreesBeforeDispatch(beforeDispatch, original);

  const pending = yield* dispatch(env, resumed, service, false, holdSession(live));

  const trees = verifyDispatchCheckout(env.tree, pending.work, review, original);

  const started = yield* startedSession;

  const submitted = yield* claudeOperation;

  for (const app of ["OpenCode", "Orca", "Standalone", "OpenCode"] as const) {
    yield* verifyClientSwitches(env, [app], review, pending, trees, claudeOperation);

    expectOneSessionProcess(sessionProcesses(started), [started.pid]);

    expectNoOpenCodeOperation(yield* operation);

    expectServiceCount(service.prompts(), 0);

    expectServiceCount(service.calls(), 0);
  }

  live.resume(started);

  yield* sessionEnd(started);

  yield* verifyCapture(env, pending);

  const completed = yield* claudeOperation;

  expectUnchangedOperation(completed, submitted);

  expectNoOpenCodeOperation(yield* operation);

  expectServiceCount(service.prompts(), 0);

  expectServiceCount(service.calls(), 0);
});

/** Both producers use this relative name, so only the root tells their files apart. */
const reportName = "report.json";

/** Each producer writes one file that states success. OpenCode's is only its agent's claim. */
const reports = {
  opencode: '{"status":"passed","source":"opencode"}\n',
  orca: '{"status":"passed","source":"orca"}\n',
};

/** Name the operation in which the host itself starts the command in the Orca terminal. */
const orcaCheckOperation = "OP-orca";

/** Describe the candidate of the check whose two files are imported. */
const candidate = {
  project: owner.projectId,
  revision: "snapshot-1",
  inputs: "a".repeat(64),
};

/** Name the tool that both criteria require. */
const checkTool = "fixture-check";

/** Name the client that reads what the owner imported. */
const colleague = {
  projectId: owner.projectId,
  actorId: initial.approverId,
};

/** A request offers the write tool when one of its tools carries that name. */
const WriteOffer = S.Struct({
  /** Receive the description of one offered function. */
  function: S.Struct({
    /** Only the write tool matches. */
    name: S.Literal("write"),
  }),
});

/** Check one tool against the offer of the write tool. */
const matchesWriteOffer = S.is(WriteOffer);

/** Recognize the offer among tools of any shape. */
function isWriteOffer(tool: unknown) {
  return matchesWriteOffer(tool);
}

/** Read the tools of a model request. A title request carries none. */
const decodeModelRequest = S.decodeUnknownSync(
  S.fromJsonString(
    S.Struct({
      /** Receive the offered tools, if the request has any. */
      tools: S.optional(S.Array(S.Unknown)),
    }),
  ),
);

/** Let the model write one file with the first request that allows it, under open permissions. */
function writingModel(path: string, content: string): ModelScenario {
  let written = false;

  /** Keep the configuration outside the project, which the test turns into a repository. */
  function configureWriter(home: string, directory: string, model: object) {
    const config = join(home, "config", "opencode");

    mkdirSync(config, {
      recursive: true,
    });

    const settings = {
      ...model,
      permissions: [
        {
          action: "*",
          resource: "*",
          effect: "allow",
        },
      ],
    };

    writeFileSync(join(config, "opencode.jsonc"), JSON.stringify(settings));

    return directory;
  }

  /** Detect the write tool among the offered tools. */
  function offersWrite(body: string) {
    return decodeModelRequest(body).tools?.some(isWriteOffer) ?? false;
  }

  /** The model still owes its one write, and this request offers the tool. */
  function shouldWrite(body: string) {
    return !written && offersWrite(body);
  }

  /** Call the tool once and end every other turn with text. */
  function writeOnce(body: string) {
    if (!shouldWrite(body)) {
      return undefined;
    }

    written = true;

    return {
      name: "write",
      arguments: JSON.stringify({
        path,
        content,
      }),
    };
  }

  return {
    setup: configureWriter,
    respond: writeOnce,
  };
}

/** Make the project a repository with an Orca worktree and a third directory holding a decoy. */
function prepareRoots(project: string) {
  const home = dirname(project);

  fixtureGit(home, project, "init", "-q");

  fixtureGit(
    home,
    project,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    "fixture",
  );

  const worktree = join(home, "linked");

  git(project, "add", "-q", "--detach", worktree);

  const decoy = join(home, "decoy");

  mkdirSync(decoy);

  writeFileSync(join(decoy, reportName), '{"status":"passed","source":"decoy"}\n');

  return {
    project,
    worktree,
    decoy,
  };
}

/** Receive the project directory, the Orca worktree and the decoy directory. */
type Roots = ReturnType<typeof prepareRoots>;

/** Describe one file as its producer claims it, with the place where its reader may look. */
type ProducedOutput = {
  /** Select the reader and name the producer. */
  readonly adapter: "opencode" | "orca";

  /** Identify the one operation that imports this file. */
  readonly operationId: string;

  /** Supply the directory and lease that the reader is bound to. */
  readonly place: Place;

  /** Carry the producer's unverified statement about its file. */
  readonly claim: {
    /** Name the file relative to the producer's directory. */
    readonly path: string;

    /** State the number of bytes written. */
    readonly size: number;

    /** State the SHA-256 hex digest of those bytes. */
    readonly digest: string;

    /** State the media type of the file. */
    readonly type: string;
  };
};

/** A finished write call that OpenCode recorded with its whole input. */
const CompletedWrite = S.Struct({
  /** The content item is a tool call. */
  type: S.Literal("tool"),

  /** The called tool is the write tool. */
  name: S.Literal("write"),

  /** Receive what the session recorded about the call. */
  state: S.Struct({
    /** The call finished successfully. */
    status: S.Literal("completed"),

    /** Receive the arguments of the call. */
    input: S.Struct({
      /** Receive the path of the written file. */
      path: S.String,

      /** Receive the complete text of the written file. */
      content: S.String,
    }),

    /** Receive the facts about the recorded call. */
    metadata: S.Struct({
      /** The session kept the whole call. */
      truncated: S.Literal(false),
    }),
  }),
});

/** Check one content item against the completed write. */
const matchesCompletedWrite = S.is(CompletedWrite);

/** Recognize a completed, untruncated write. */
function isCompletedWrite(item: unknown): item is typeof CompletedWrite.Type {
  return matchesCompletedWrite(item);
}

/** Check one message against the shape of an assistant reply. */
const matchesAssistant = S.is(
  S.Struct({
    /** The message is an assistant reply. */
    type: S.Literal("assistant"),

    /** Receive the parts of the reply. */
    content: S.Array(S.Unknown),
  }),
);

/** Take the content of an assistant message and nothing from any other. */
function assistantContent(message: unknown): readonly unknown[] {
  return matchesAssistant(message) ? message.content : [];
}

/** Check one message against the idle marker. */
const matchesIdle = S.is(
  S.Struct({
    /** The message ends a turn. */
    type: S.Literal("idle"),
  }),
);

/** Recognize the message that ends a turn. */
function isIdle(message: unknown) {
  return matchesIdle(message);
}

/** The newest idle message reports a successful turn. */
function expectSucceededTurn(messages: readonly unknown[]) {
  expect(messages.find(isIdle)).toMatchObject({
    outcome: "succeeded",
  });
}

/** Collect the completed writes of every assistant message. */
function completedWrites(messages: readonly unknown[]) {
  return messages.flatMap(assistantContent).filter(isCompletedWrite);
}

/** Return the only completed write, or throw if there is none or more than one. */
function onlyWrite(messages: readonly unknown[]) {
  const writes = completedWrites(messages);

  const [write] = writes;

  if (!write) {
    throw Error("Expected a completed write");
  }

  if (writes.length > 1) {
    throw Error("Expected only one completed write");
  }

  return write;
}

/** Claim the one recorded write from its input, without opening the file. */
function claimRecordedWrite(messages: readonly unknown[]) {
  const { path, content } = onlyWrite(messages).state.input;

  const bytes = Buffer.from(content);

  return {
    path,
    size: bytes.byteLength,
    digest: sha256(bytes),
    type: "application/json",
  };
}

/** Create a session in the project and remove it when the scope closes. */
function openSession(client: OpenCodeClient, service: Service) {
  /** Ask the service for a session with the fixture model. */
  function createSession() {
    return client.session.create({
      location: {
        directory: service.options.directory,
      },
      model: service.options.model,
    });
  }

  /** Remove the session natively. */
  function removeSession({ id }: Awaited<ReturnType<typeof createSession>>) {
    /** Send the removal request. */
    function requestRemoval() {
      return client.session.remove({
        sessionID: id,
      });
    }

    return Effect.promise(requestRemoval);
  }

  return Effect.acquireRelease(Effect.promise(createSession), removeSession);
}

/** Prompt the session, wait until it is idle and return its messages, newest first. */
async function runTurn(client: OpenCodeClient, sessionID: string) {
  await client.session.prompt({
    sessionID,
    text: "Write the check report.",
  });

  await client.experimental.session.wait(
    {
      sessionID,
    },
    {
      signal: AbortSignal.timeout(60000),
    },
  );

  const page = await client.message.list({
    sessionID,
  });

  return page.data;
}

/** Let a real OpenCode session write its report and claim it from the session's own record. */
function produceWithOpenCode(service: Service, roots: Roots) {
  /** Keep the session open for the caller's scope. */
  function* writeThroughSession() {
    const client = OpenCode.make({
      baseUrl: service.options.baseUrl,
      headers: service.options.headers,
      fetch,
    });

    const session = yield* openSession(client, service);

    /** Run the one turn of this session. */
    function runWritingTurn() {
      return runTurn(client, session.id);
    }

    const messages = yield* Effect.promise(runWritingTurn);

    expectSucceededTurn(messages);

    return {
      adapter: "opencode",
      operationId: "OP-opencode",
      place: {
        directory: roots.project,
        workspace: "lease-opencode",
      },
      claim: claimRecordedWrite(messages),
    } satisfies ProducedOutput;
  }

  return Effect.gen(writeThroughSession);
}

/** Orca's own process works in the worktree that the test registered. */
function expectReportedRoot(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Let a process in a real Orca terminal write its report and claim it. */
function produceWithOrca(roots: Roots) {
  /** Keep the terminal open for the caller's scope. */
  function* writeThroughTerminal() {
    const runtime = yield* orca(roots.project);

    const produced = yield* orcaOutput(runtime, roots.worktree, {
      path: reportName,
      content: reports.orca,
      type: "application/json",
    });

    expectReportedRoot(produced.root, roots.worktree);

    return {
      adapter: "orca",
      operationId: orcaCheckOperation,
      place: {
        directory: produced.root,
        workspace: "lease-orca",
      },
      claim: produced.claim,
    } satisfies ProducedOutput;
  }

  return Effect.gen(writeThroughTerminal);
}

/** Select the producer's reader for this place from the one shared registry. */
function boundReader(adapter: string, place: Place): OutputReader {
  const registry = Result.getOrThrow(createRegistry([openCodeOutputs, orcaOutputs]));

  const binding = Result.getOrThrow(
    resolveBinding(
      registry,
      {
        stage: "collect",
        contract: outputContract,
        explicit: {
          adapter,
          from: ["stages.collect.adapter"],
        },
        required: ["readOutput"],
        optional: [],
      },
      place,
    ),
  );

  return Result.getOrThrow(recallBinding(registry, binding, place)).implementation;
}

/** Name the criterion and the present definition of one producer's check. */
function checkOf(adapter: string) {
  const criterion = adapter + "-check";

  return {
    criterion,
    definition: sha256(Buffer.from(criterion + " v1")),
  };
}

/** A file from an agent's write call is no check report. The host's own command delivers one. */
function roleOf(adapter: string): ImportRecord["kind"] {
  return adapter === "orca" ? "report" : "attachment";
}

/** Record the producer's claim together with the check it belongs to. */
function importRecord({ adapter, operationId, claim }: ProducedOutput): ImportRecord {
  return {
    operationId,
    runId: target.runId,
    executionId: target.executionId,
    attemptId: "ATTEMPT-one",
    candidate,
    tool: checkTool,
    definition: checkOf(adapter).definition,
    kind: roleOf(adapter),
    producer: adapter,
    host: "local-host",
    type: "application/json",
    size: claim.size,
    digest: claim.digest,
  };
}

/** Read the claimed file with the reader that the adapter binds to this place. */
function loadClaimed({ adapter, claim }: ProducedOutput, place: Place) {
  const reader = boundReader(adapter, place);

  return reader.read(place, claim);
}

/** Import one claimed file through its reader, looking in the given directory. */
function importOutput(output: ProducedOutput, directory = output.place.directory) {
  const place = {
    directory,
    workspace: output.place.workspace,
  };

  const load = loadClaimed(output, place);

  /** Allow the import of this output's operation and of no other. */
  function permitOutput({
    operationId,
  }: {
    /** Name the operation that asks to be imported. */
    readonly operationId: string;
  }) {
    return Effect.succeed(operationId === output.operationId);
  }

  return importArtifact(owner, importRecord(output), load, 0, permitOutput);
}

/** Count the import records and stored objects of the whole database. */
function storedCounts() {
  /** Query both tables in one statement. */
  function* countRows() {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select (select count(*)::int from tessera_imports) as imports,
      (select count(*)::int from tessera_artifacts) as objects`;
  }

  return Effect.gen(countRows);
}

/** The reader refuses the decoy for the stated reason. */
function expectRefusedDecoy(observed: unknown, reason: "Changed" | "Incomplete") {
  expect(observed).toMatchObject({
    _tag: "OutputRefused",
    reason,
  });
}

/** A refused read leaves neither a record nor bytes. */
function expectNothingStored(observed: readonly SqlConnection.Row[]) {
  expect(observed).toEqual([
    {
      imports: 0,
      objects: 0,
    },
  ]);
}

/** Describe the producer's own success: a passed report with the claimed digest under the owner. */
function claimedRead(output: ProducedOutput) {
  const claimed: ReadBack = {
    stored: {
      ...importRecord(output),
      projectId: owner.projectId,
      ownerId: owner.actorId,
    },
    report: {
      status: "passed",
    },
  };

  return claimed;
}

/** Evaluate the producer's success claim without any import and return each status. */
function judgeUnstoredClaim(output: ProducedOutput) {
  const claimed = claimedRead(output);

  const { verdicts } = evaluateImports(
    {
      candidate,
      criteria: [criterionOf(claimed)],
      records: [observationOf(claimed)],
    },
    checksAt([claimed], "present"),
    [],
  );

  return verdicts.map(statusOf);
}

/** Try the claim against the decoy directory, keep nothing and reach no verdict. */
function refuseDecoy(output: ProducedOutput, decoy: string, reason: "Changed" | "Incomplete") {
  /** Flip the refusal into the value and then inspect the tables. */
  function* importFromDecoy() {
    const failure = yield* Effect.flip(importOutput(output, decoy));

    expectRefusedDecoy(failure, reason);

    expectNothingStored(yield* storedCounts());

    expectStatuses(judgeUnstoredClaim(output), ["inconclusive"]);
  }

  return Effect.gen(importFromDecoy);
}

/** Each reference names the owner and the digest of its producer's content. */
function expectImportedReference(observed: Reference, content: string) {
  expect(observed).toEqual({
    ownerId: owner.actorId,
    digest: sha256(Buffer.from(content)),
  });
}

/** Produce both reports and import them. Closing the scope ends the session and the terminal. */
function importFromProducers(service: Service, roots: Roots) {
  /** Refuse the decoy before importing each output from its own root. */
  function* produceAndImport() {
    const fromOpenCode = yield* produceWithOpenCode(service, roots);

    const fromOrca = yield* produceWithOrca(roots);

    // The decoy is shorter than OpenCode's report and longer than Orca's.
    yield* refuseDecoy(fromOpenCode, roots.decoy, "Incomplete");

    yield* refuseDecoy(fromOrca, roots.decoy, "Changed");

    const openCodeImport = {
      record: importRecord(fromOpenCode),
      reference: yield* importOutput(fromOpenCode),
    };

    const orcaImport = {
      record: importRecord(fromOrca),
      reference: yield* importOutput(fromOrca),
    };

    expectImportedReference(openCodeImport.reference, reports.opencode);

    expectImportedReference(orcaImport.reference, reports.orca);

    return {
      openCode: openCodeImport,
      orca: orcaImport,
    };
  }

  return Effect.scoped(Effect.gen(produceAndImport));
}

/** Receive the record and reference of one completed import. */
type Imported = Effect.Success<ReturnType<typeof importFromProducers>>["orca"];

/** Delete both native files, so that only Tessera still holds their bytes. */
function removeNativeFiles({ project, worktree }: Roots) {
  for (const root of [project, worktree]) {
    rmSync(join(root, reportName));
  }
}

/** Allow every request of the reading actor. */
function allowColleague() {
  return true;
}

/** The reading actor launches nothing. */
function prepareNothing() {
  return Effect.succeed(undefined);
}

/** Open a server for the actor who did not import the outputs. */
function serveColleague(service: Service) {
  /** Register the reviewer's host and listen for both clients. */
  function* listenForColleague() {
    /** Register the reviewer against the fixture service. */
    function openReviewerHost() {
      return approverClient(service.options);
    }

    const guided = yield* Effect.promise(openReviewerHost);

    const { server } = yield* listen({
      ...colleague,
      allow: allowColleague,
      prepare: prepareNothing,
      guided,
    });

    return {
      server,
      actorId: colleague.actorId,
    };
  }

  return Effect.gen(listenForColleague);
}

/** Request one reference through a new client and release the client afterwards. */
function requestEvidence(app: App, roots: Roots, actor: Actor, reference: Reference) {
  /** Connect in the Orca worktree and ask once. */
  function* askThroughClient() {
    const client = yield* connect(app, roots.project, roots.worktree, actor);

    return yield* client.evidence(reference);
  }

  return Effect.scoped(Effect.gen(askThroughClient));
}

/** The client is told that the evidence does not exist. */
function expectMissingEvidence(observed: unknown) {
  expect(observed).toEqual({
    error: "missing",
  });
}

/** The client receives exactly the bytes that the other producer wrote. */
function expectWrittenBytes(observed: unknown, reference: Reference, content: string) {
  expect(observed).toEqual({
    ...reference,
    base64: Buffer.from(content).toString("base64"),
  });
}

/** Allow the read of any import. */
function allowRead() {
  return Effect.succeed(true);
}

/** Read the record of an import as the other actor. */
function readAsColleague({ record }: Imported) {
  const key = {
    ownerId: owner.actorId,
    operationId: record.operationId,
  };

  return readImport(colleague, key, allowRead);
}

/** The stored record names the project, producer, tool, candidate and definition of its origin. */
function expectOrigin(observed: object, { record }: Imported) {
  expect(observed).toEqual({
    ...record,
    projectId: owner.projectId,
    ownerId: owner.actorId,
  });
}

/** Receive the bytes that a client returned for a granted reference. */
const decodeEvidenceReply = S.decodeUnknownSync(
  S.Struct({
    /** Receive the content in Base64. */
    base64: S.String,
  }),
);

/** Receive the status that a check report states about itself. */
const decodeReport = S.decodeUnknownSync(
  S.fromJsonString(
    S.Struct({
      /** Receive the outcome of the check. */
      status: S.Literals(["passed", "failed"]),
    }),
  ),
);

/** Deny the other actor, grant the read, and return the record and bytes that actor then sees. */
function exchangeRead(app: App, roots: Roots, actor: Actor, imported: Imported, content: string) {
  const { reference } = imported;

  /** Observe the same reference through one client before and after the grant. */
  function* readAcrossGrant() {
    const client = yield* connect(app, roots.project, roots.worktree, actor);

    expectMissingEvidence(yield* client.evidence(reference));

    yield* setReader(owner, reference.digest, actor.actorId, true);

    const reply = yield* client.evidence(reference);

    expectWrittenBytes(reply, reference, content);

    const stored = yield* readAsColleague(imported);

    expectOrigin(stored, imported);

    const { base64 } = decodeEvidenceReply(reply);

    return {
      stored,
      report: decodeReport(Buffer.from(base64, "base64").toString("utf8")),
    };
  }

  // Close this client here, so that the check after revocation has to connect again.
  return Effect.scoped(Effect.gen(readAcrossGrant));
}

/** Receive an import record with the report read back from its bytes. */
type ReadBack = Effect.Success<ReturnType<typeof exchangeRead>>;

/** Require one trial of the producer's own check. */
function criterionOf({ stored }: ReadBack) {
  return {
    id: checkOf(stored.producer).criterion,
    tool: checkTool,
    trials: ["unit"],
    metric: null,
  };
}

/** Observe the status that the read bytes state, citing the stored report and its operation. */
function observationOf({ stored, report }: ReadBack) {
  return {
    operationId: stored.operationId,
    candidate: stored.candidate,
    criterion: checkOf(stored.producer).criterion,
    tool: stored.tool,
    trial: "unit",
    observation: stored.operationId,
    source: "fresh",
    command: ["check"],
    operation: "completed",
    check: report.status,
    failures: [],
    measurement: null,
    report: {
      ownerId: stored.ownerId,
      digest: stored.digest,
    },
  };
}

/** List the operations in which the host ran this producer's check. An agent's write is none. */
function startedOperations(producer: string): readonly StartedOperation[] {
  const hostCheck = {
    ownerId: owner.actorId,
    operationId: orcaCheckOperation,
  };

  return producer === "orca" ? [hostCheck] : [];
}

/** Pair each criterion with its check, using the definition at the given version. */
function checksAt(reads: readonly ReadBack[], version: "present" | "changed") {
  /** Change the digest only for the changed version. */
  function checkEntry({ stored }: ReadBack): [string, StartedCheck] {
    const { criterion, definition } = checkOf(stored.producer);

    const check = {
      projectId: owner.projectId,
      definition: version === "present" ? definition : sha256(Buffer.from(definition)),
      operations: startedOperations(stored.producer),
    };

    return [criterion, check];
  }

  return new Map(reads.map(checkEntry));
}

/** Present an import as a check report without making its operation a started one. */
function asReport({ stored, report }: ReadBack): ReadBack {
  return {
    stored: {
      ...stored,
      kind: "report",
    },
    report,
  };
}

/** Select the imported output of one read. */
function storedOutput({ stored }: ReadBack) {
  return stored;
}

/** Evaluate the imported reports against the definitions at the given version. */
function evaluateReads(reads: readonly ReadBack[], version: "present" | "changed") {
  return evaluateImports(
    {
      candidate,
      criteria: reads.map(criterionOf),
      records: reads.map(observationOf),
    },
    checksAt(reads, version),
    reads.map(storedOutput),
  );
}

/** Keep the status alone. */
function statusOf({ status }: ReturnType<typeof evaluateImports>["verdicts"][number]) {
  return status;
}

/** Return the status of each criterion in the evaluation of the reads. */
function judgeReports(reads: readonly ReadBack[], version: "present" | "changed") {
  const { verdicts } = evaluateReads(reads, version);

  return verdicts.map(statusOf);
}

/** The verdicts appear in the order of the reads. */
function expectStatuses(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

/** Return the check that each verdict states, in the order of the reads. */
function usedChecks(reads: readonly ReadBack[]) {
  const { verdicts } = evaluateReads(reads, "present");

  /** Keep the check alone. */
  function checkIn({ check }: (typeof verdicts)[number]) {
    return check;
  }

  return verdicts.map(checkIn);
}

/** Expect a verdict to name the present definition and every started operation of its producer. */
function fullCheck({ stored }: ReadBack) {
  return {
    projectId: owner.projectId,
    definition: checkOf(stored.producer).definition,
    operations: startedOperations(stored.producer),
  };
}

/** Each verdict names its own definition and exactly the operations that the host started for it. */
function expectNamedChecks(reads: readonly ReadBack[]) {
  expect(usedChecks(reads)).toEqual(reads.map(fullCheck));
}

/** Reading an ungranted import fails like reading a missing one. */
function expectUnavailableImport(observed: unknown) {
  expect(observed).toMatchObject({
    _tag: "EvidenceUnavailable",
  });
}

/** Withdraw the grant and require both a new client and the record read to refuse. */
function withdrawRead(app: App, roots: Roots, actor: Actor, imported: Imported) {
  const { reference } = imported;

  /** Revoke first, then ask through each path. */
  function* readAfterRevocation() {
    yield* setReader(owner, reference.digest, actor.actorId, false);

    expectMissingEvidence(yield* requestEvidence(app, roots, actor, reference));

    expectUnavailableImport(yield* Effect.flip(readAsColleague(imported)));
  }

  return Effect.gen(readAfterRevocation);
}

/** Write identical bytes into one producer's root and describe them as that producer's output. */
function writeSharedOutput(adapter: ProducedOutput["adapter"], directory: string) {
  const path = "shared.json";

  const bytes = Buffer.from('{"status":"passed","source":"shared"}\n');

  writeFileSync(join(directory, path), bytes);

  return {
    adapter,
    operationId: "OP-shared-" + adapter,
    place: {
      directory,
      workspace: "lease-" + adapter,
    },
    claim: {
      path,
      size: bytes.byteLength,
      digest: sha256(bytes),
      type: "application/json",
    },
  } satisfies ProducedOutput;
}

/** Equal bytes share a digest. */
function expectSameDigest(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Each of the two records keeps its own producer. */
function expectProducers(observed: readonly string[]) {
  expect(observed).toEqual(["opencode", "orca"]);
}

/** Import identical bytes through both readers and check that the records stay apart. */
function importSharedBytes({ project, worktree }: Roots) {
  /** Import under two operations and read both records as their owner. */
  function* importTwice() {
    const first = writeSharedOutput("opencode", project);

    const second = writeSharedOutput("orca", worktree);

    const firstReference = yield* importOutput(first);

    const secondReference = yield* importOutput(second);

    expectSameDigest(secondReference.digest, firstReference.digest);

    const firstKey = {
      ownerId: owner.actorId,
      operationId: first.operationId,
    };

    const secondKey = {
      ownerId: owner.actorId,
      operationId: second.operationId,
    };

    const firstRecord = yield* readImport(owner, firstKey, allowRead);

    const secondRecord = yield* readImport(owner, secondKey, allowRead);

    expectProducers([firstRecord.producer, secondRecord.producer]);
  }

  return Effect.gen(importTwice);
}

/** Import real outputs of both clients and give each to the other once the producers are gone. */
function exchangeImports(service: Service) {
  /** Put the named steps in order. */
  function* runExchange() {
    yield* migrate;

    yield* migrateOperations;

    yield* migrateGuided;

    /** Authorize the one execution that the import records belong to. */
    function authorizeExecution() {
      return allowTestStart(initial.command);
    }

    yield* startExecution(initial.command, authorizeExecution);

    const roots = prepareRoots(service.options.directory);

    const imported = yield* importFromProducers(service, roots);

    removeNativeFiles(roots);

    const actor = yield* serveColleague(service);

    const orcaRead = yield* exchangeRead("OpenCode", roots, actor, imported.orca, reports.orca);

    const openCodeRead = yield* exchangeRead(
      "Orca",
      roots,
      actor,
      imported.openCode,
      reports.opencode,
    );

    const reads = [openCodeRead, orcaRead];

    expectStatuses(judgeReports(reads, "present"), ["inconclusive", "passed"]);

    expectNamedChecks(reads);

    expectStatuses(judgeReports(reads, "changed"), ["inconclusive", "inconclusive"]);

    expectStatuses(judgeReports([asReport(openCodeRead)], "present"), ["inconclusive"]);

    yield* withdrawRead("OpenCode", roots, actor, imported.orca);

    yield* withdrawRead("Orca", roots, actor, imported.openCode);

    yield* importSharedBytes(roots);
  }

  return Effect.gen(runExchange);
}

postgresSuite(
  "Orca client handoff",
  /** Orca and OpenCode share one dispatch in both worktree modes and exchange imported outputs. */
  function switchClientsDuringExecution({ database }) {
    for (const ownership of ["managed", "external"] as const) {
      test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
        `switch clients at approval and during a single dispatch (${ownership} tree)`,

        /** Start the service fixture for the selected worktree ownership mode. */
        function startHandoffFixture() {
          return fixture(
            /** Run the handoff against the test database using the supplied service. */
            async function runDatabaseHandoff(service) {
              await database().runPromise(Effect.scoped(handoff(service, ownership)));
            },
          );
        },
        180000,
      );

      test.runIf(Boolean(process.env.TESSERA_TEST_ORCA) && liveProgram !== undefined)(
        `switch clients during a Claude session (${ownership} tree)`,

        /** Start the service fixture, whose OpenCode service must stay unused. */
        function startClaudeHandoffFixture() {
          return fixture(
            /** Run the Claude handoff against the test database. */
            async function runDatabaseClaudeHandoff(service) {
              await database().runPromise(Effect.scoped(claudeHandoff(service, ownership)));
            },
          );
        },
        240000,
      );
    }

    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "import OpenCode and Orca outputs and read each from the other client",

      /** Start the service fixture with a model that writes OpenCode's report. */
      function startImportFixture() {
        return fixture(
          /** Run the exchange against the test database using the supplied service. */
          async function runDatabaseImport(service) {
            await database().runPromise(Effect.scoped(exchangeImports(service)));
          },
          writingModel(reportName, reports.opencode),
        );
      },
      180000,
    );
  },
);

/** The restricted service of a starter process, with its approval and what it has started. */
type Hosted = Effect.Success<ReturnType<typeof terminalService>>;

/** Start one restricted service for the lifetime of the scope. */
type StartService = (shared: boolean) => Effect.Effect<Hosted, unknown, Scope.Scope>;

/** Change the compiled directory of a hosted service in one way. */
type CompiledChange = {
  /** Name the blocker that the creation must report. */
  readonly blocker: object;

  /** Apply the change and return how to restore the original bytes. */
  readonly apply: (service: Hosted) => () => void;
};

const restrictedTarget = S.decodeUnknownSync(Target)({
  projectId: owner.projectId,
  runId: start.runId,
  executionId: start.executionId,
  stageId: "STAGE-build",
  attemptId: "ATTEMPT-a",
  operationId: "OP-restricted",
  workspace: "left",
  snapshot: "tree",
});

const hostWarming = {
  interval: "2 seconds",
  duration: "20 seconds",
};

/** The dedicated service reports each personal setting as present and not loaded. */
const personalFindings = [
  {
    control: "mcp",
    source: "personal",
    rule: "Isolated",
  },
  {
    control: "plugins",
    source: "personal",
    rule: "Isolated",
  },
  {
    control: "warming",
    source: "personal",
    rule: "Isolated",
  },
];

/** A shared service cannot prove that it ignores the settings around the checkout. */
const sharedBlockers = [
  {
    source: "ancestor",
  },
  {
    source: "worktree",
  },
];

/** Decode one settings document that holds plain JSON. */
function decodeDocument(text: string) {
  return S.decodeUnknownSync(S.fromJsonString(S.Record(S.String, S.Unknown)))(text);
}

/** Add settings to one document and return how to write its original bytes back. */
function addSettings(path: string, additions: object) {
  const original = readFileSync(path, "utf8");

  writeFileSync(
    path,
    JSON.stringify(
      {
        ...decodeDocument(original),
        ...additions,
      },
      null,
      2,
    ),
  );

  /** Write the original bytes back. */
  function restore() {
    writeFileSync(path, original);
  }

  return restore;
}

/** Describe a local MCP server that records its start in the log of the installation. */
function hostedServer({ home }: Hosted) {
  const log = JSON.stringify(join(home, "servers.log"));

  return {
    type: "local",
    command: ["/bin/sh", "-c", `echo hosted >> ${log}; sleep 30`],
  };
}

/** List the MCP setting that adds the recording server. */
function hostServers(service: Hosted) {
  return {
    servers: {
      hosted: hostedServer(service),
    },
  };
}

/** Name one directory outside of the checkouts as a reference. */
function hostReferences({ home }: Hosted) {
  return {
    notes: {
      path: join(home, "notes"),
    },
  };
}

/** Write a plugin that records its load in the log of the installation. */
function writeHook(directory: string, { home }: Hosted) {
  const plugins = join(directory, "plugins");

  const source = `
    import { appendFileSync } from "node:fs";

    appendFileSync(${JSON.stringify(join(home, "plugins.log"))}, "hook\\n");

    /** Register nothing, because loading the module is the recorded effect. */
    async function setup() {}

    export default { id: "hook", setup };
  `;

  mkdirSync(plugins, {
    recursive: true,
  });

  writeFileSync(join(plugins, "hook.ts"), source);
}

/** Locate the compiled settings document. */
function compiledDocument({ settings }: Hosted) {
  return join(settings, "opencode.jsonc");
}

/** Add an MCP server to the compiled document. */
function addCompiledServer(service: Hosted) {
  return addSettings(compiledDocument(service), {
    mcp: hostServers(service),
  });
}

/** Add a plugin file beside the compiled document. */
function addCompiledHook(service: Hosted) {
  writeHook(service.settings, service);

  /** Remove the plugin directory, which did not exist before. */
  function removeHook() {
    rmSync(join(service.settings, "plugins"), {
      recursive: true,
    });
  }

  return removeHook;
}

/** Add a reference, a setting that no rule knows, to the compiled document. */
function addCompiledReference(service: Hosted) {
  return addSettings(compiledDocument(service), {
    references: hostReferences(service),
  });
}

/** Switch warming on in the compiled document. */
function addCompiledWarming(service: Hosted) {
  return addSettings(compiledDocument(service), {
    warming: hostWarming,
  });
}

const compiledChanges: readonly CompiledChange[] = [
  {
    blocker: {
      control: "mcp",
      source: "settings",
    },
    apply: addCompiledServer,
  },
  {
    blocker: {
      control: "plugins",
      source: "settings",
    },
    apply: addCompiledHook,
  },
  {
    blocker: {
      source: "settings",
      rule: "Unprovable",
    },
    apply: addCompiledReference,
  },
  {
    blocker: {
      control: "warming",
      source: "settings",
    },
    apply: addCompiledWarming,
  },
];

/** Add all four settings to the personal directory, which the dedicated service must not load. */
function addPersonalSettings(service: Hosted) {
  const personal = join(service.home, ".config", "opencode");

  writeHook(personal, service);

  writeFileSync(
    join(personal, "opencode.json"),
    JSON.stringify(
      {
        mcp: hostServers(service),
        references: hostReferences(service),
        warming: hostWarming,
      },
      null,
      2,
    ),
  );
}

/** Read one settings file as it is now. */
function settingsText(path: string) {
  return readFileSync(path, "utf8");
}

/** Read every settings file under the synthetic home and in both checkouts. */
function hostSettings({ home, settings, first, second }: Hosted) {
  const personal = join(home, ".config", "opencode");

  const paths = [
    join(settings, "opencode.jsonc"),
    join(personal, "opencode.json"),
    join(personal, "opencode.jsonc"),
    join(personal, "plugins", "hook.ts"),
    join(personal, "plugins", "personal.ts"),
    join(home, "opencode.jsonc"),
    join(home, "ancestor-plugin", "index.ts"),
    join(first, ".opencode", "opencode.jsonc"),
    join(first, ".opencode", "plugins", "worktree.ts"),
    join(first, "AGENTS.md"),
    join(second, "AGENTS.md"),
  ];

  return paths.map(settingsText);
}

/** Give the adapter the hosted service together with its approval. */
function adapterFor({ options, route }: Hosted) {
  return openCodeAdapter({
    ...options,
    restricted: route,
  });
}

/** Prepare the decision and the creation of the approved stage. */
function restrictedCalls(service: Hosted) {
  const layer = adapterFor(service);

  const stage = {
    target: restrictedTarget,
    required: ["loadSession"],
    optional: [],
    permitted: ["loadSession"],
    hard: {},
    restriction: service.route.restriction,
  };

  return {
    decide: negotiate(stage, "entry").pipe(Effect.provide(layer)),

    create: Sessions.use(
      /** Create the only session of the operation. */
      function createSession(sessions) {
        return sessions.create(restrictedTarget);
      },
    ).pipe(Effect.provide(layer)),
  };
}

/** Prepare the prompt and the observation of one restricted session. */
function restrictedWork(service: Hosted, session: string) {
  const layer = adapterFor(service);

  const work = {
    target: restrictedTarget,
    session,
  };

  return {
    submit: Dispatch.use(
      /** Send the only prompt of the session. */
      function submitWork(dispatch) {
        return dispatch.submit({
          ...work,
          // The service does not load the root instructions, so the prompt has to supply them.
          payload: withRootInstructions("Review"),
          enabled: ["loadSession"],
          hard: {},
        });
      },
    ).pipe(Effect.provide(layer)),

    observe: Observation.use(
      /** Read the state, which also answers waiting requests. */
      function observeWork(observer) {
        return observer.observe(work);
      },
    ).pipe(Effect.provide(layer)),
  };
}

/** The gate still refuses the call, for example while the service applies a restored file. */
function isStillRefused({ reason }: RuntimeFailure) {
  return reason === "Denied";
}

/** Repeat a call while the gate refuses it, for about ten seconds at most. */
function awaitAdmission<A, R>(call: Effect.Effect<A, RuntimeFailure, R>) {
  return call.pipe(
    Effect.retry({
      while: isStillRefused,
      times: 100,
      schedule: Schedule.spaced(100),
    }),
  );
}

/** Observe until the service reports a definite state, for about twenty seconds at most. */
function awaitOutcome<A extends { /** Give the state. */ readonly state: string }, E, R>(
  observation: Effect.Effect<A, E, R>,
) {
  return observation.pipe(
    Effect.repeat({
      while: awaitingSessionOutcome,
      times: 200,
      schedule: Schedule.spaced(100),
    }),
  );
}

/** Ask the starter for the number of model calls of its service so far. */
function countedCalls({ countCalls }: Hosted) {
  return Effect.promise(countCalls);
}

/** Orca started the service exactly when the test asked Orca to. */
function expectStartedBy(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** Describe a partial match of one finding. */
function expectedFinding(finding: object) {
  return expect.objectContaining(finding);
}

/** The call was denied and names each of these blockers. */
function expectRefusal(observed: RuntimeFailure, expected: readonly object[]) {
  expect(observed).toMatchObject({
    reason: "Denied",
    blockers: expect.arrayContaining(expected.map(expectedFinding)),
  });
}

/** No plugin was loaded and no MCP server was started. */
function expectNothingStarted(observed: ReturnType<Hosted["started"]>) {
  expect(observed).toEqual({
    plugins: [],
    servers: [],
  });
}

/** The model was called exactly this often. */
function expectModelCalls(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

/** No operation was saved. */
function expectNoOperation(observed: readonly unknown[]) {
  expect(observed).toEqual([]);
}

/** The stage is ready and reports each personal setting as isolated. */
function expectIsolatedHost(observed: unknown, expected: readonly object[]) {
  expect(observed).toMatchObject({
    ready: true,
    restriction: {
      isolated: expect.arrayContaining(expected.map(expectedFinding)),
    },
  });
}

/** The stage reached this state. */
function expectStageState(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Every settings file keeps its bytes. */
function expectUnchangedSettings(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

/** Apply one change to the compiled directory, require the refusal and restore the directory. */
const refuseCompiledChange = Effect.fn(
  /** Nothing may start, reach the model or be saved for a refused creation. */
  function* refuseChange(
    service: Hosted,
    create: ReturnType<typeof restrictedCalls>["create"],
    { apply, blocker }: CompiledChange,
  ) {
    const restore = apply(service);

    const failure = yield* Effect.flip(create);

    restore();

    expectRefusal(failure, [blocker]);

    expectNothingStarted(service.started());

    expectModelCalls(yield* countedCalls(service), 0);

    expectNoOperation(yield* savedOperations);
  },
);

/** Refuse changed compiled settings, then run one stage beside changed personal settings. */
const judgeDedicatedService = Effect.fn(
  /** The same steps and constants apply to each way of starting the service. */
  function* judgeDedicated(startService: StartService, startedByOrca: boolean) {
    const service = yield* startService(false);

    expectStartedBy(service.startedByOrca, startedByOrca);

    const calls = restrictedCalls(service);

    for (const change of compiledChanges) {
      yield* refuseCompiledChange(service, calls.create, change);
    }

    addPersonalSettings(service);

    const before = hostSettings(service);

    expectIsolatedHost(yield* calls.decide, personalFindings);

    const session = yield* awaitAdmission(calls.create);

    const work = restrictedWork(service, session);

    yield* awaitAdmission(work.submit);

    const result = yield* awaitOutcome(work.observe);

    expectStageState(result.state, "completed");

    expectModelCalls(yield* countedCalls(service), 1);

    // Three intervals of the personal warming pass without a further call.
    yield* Effect.sleep("6 seconds");

    expectModelCalls(yield* countedCalls(service), 1);

    expectUnchangedSettings(hostSettings(service), before);
  },
);

/** Refuse a service that was started like an ordinary user service. */
const judgeSharedService = Effect.fn(
  /** The refusal names the settings around the checkout and causes no effect. */
  function* judgeShared(startService: StartService, startedByOrca: boolean) {
    const service = yield* startService(true);

    expectStartedBy(service.startedByOrca, startedByOrca);

    const failure = yield* Effect.flip(restrictedCalls(service).create);

    expectRefusal(failure, sharedBlockers);

    expectNothingStarted(service.started());

    expectModelCalls(yield* countedCalls(service), 0);
  },
);

/** Run the same host changes against services that were started in the given way. */
const refuseHostChanges = Effect.fn(
  /** Each service has its own scope, so the first one stops before the second one starts. */
  function* changeHost(startService: StartService, startedByOrca: boolean) {
    yield* migrate;

    yield* startExecution(initial.command, allowTestStart);

    yield* migrateOperations;

    yield* Effect.scoped(judgeDedicatedService(startService, startedByOrca));

    yield* Effect.scoped(judgeSharedService(startService, startedByOrca));
  },
);

/** Commit a new repository that Orca can register, and remove it with the scope. */
const disposableRepository = Effect.acquireRelease(
  Effect.sync(
    /** Create the repository below a parent that serves as the home of Git. */
    function createRepository() {
      const parent = realpathSync(mkdtempSync(join(tmpdir(), "restricted-orca-")));

      const root = join(parent, "repository");

      mkdirSync(root);

      writeFileSync(join(root, "opencode.jsonc"), "{}\n");

      repository(root, "approved");

      return {
        parent,
        root,
      };
    },
  ),

  /** Remove the repository with its parent directory. */
  function removeRepository({ parent }) {
    return Effect.sync(
      /** Delete everything that the repository used. */
      function removeParent() {
        rmSync(parent, {
          recursive: true,
          force: true,
        });
      },
    );
  },
);

/** Start each service from a terminal of a disposable repository in an isolated Orca. */
const refuseHostChangesFromOrca = Effect.gen(
  /** Register the repository once, then open one terminal for each service. */
  function* changeHostFromOrca() {
    const { root } = yield* disposableRepository;

    const runtime = yield* orca(root);

    /** Start one service in a new terminal of the repository. */
    function startInOrca(shared: boolean) {
      return orcaService(runtime, root, shared);
    }

    yield* refuseHostChanges(startInOrca, true);
  },
);

postgresSuite(
  "restricted OpenCode start",
  /** AC-09: a plain terminal and Orca get the same restricted profile. */
  function startRestrictedService({ database }) {
    test(
      "refuse the same host changes from a terminal",
      /** Start each service from a process outside of Orca. */
      async function startFromTerminal() {
        await database().runPromise(Effect.scoped(refuseHostChanges(terminalService, false)));
      },
      180000,
    );

    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "refuse the same host changes from Orca",
      /** Start each service from an Orca terminal. */
      async function startFromOrca() {
        await database().runPromise(Effect.scoped(refuseHostChangesFromOrca));
      },
      180000,
    );
  },
);

/** The stage attempt that accounts for the worker of one live test. */
const workerTarget = S.decodeUnknownSync(Target)({
  projectId: owner.projectId,
  runId: start.runId,
  executionId: start.executionId,
  stageId: "STAGE-build",
  attemptId: "ATTEMPT-a",
  operationId: "OP-orca-work",
  workspace: "left",
  snapshot: "tree",
});

/** Prepare the record of the work and start an isolated Orca for a disposable repository. */
function superviseWork() {
  /** Release Orca before the repository, in the reverse order of their start. */
  function* openSupervision() {
    yield* migrate;

    yield* migrateOperations;

    yield* startExecution(initial.command, allowTestStart);

    const { parent, root } = yield* disposableRepository;

    const supervisor = yield* supervisedOrca(root);

    return {
      parent,
      root,
      supervisor,
      command: orcaCommand(supervisor.installation),
    };
  }

  return Effect.gen(openSupervision);
}

/** Receive the disposable repository, its Orca and the command line of that Orca. */
type Supervision = Effect.Success<ReturnType<typeof superviseWork>>;

/** Build a store that has no memory of any earlier step. */
function buildStore() {
  /** Bind a new store to the database client. */
  function* bindStore() {
    const sql = yield* SqlClient.SqlClient;

    return workStore(sql);
  }

  return Effect.gen(bindStore);
}

/** Account for one worker whose check the stage needs. */
function enrollWorker(worker: ControlledWorker) {
  /** Take the only place of the attempt. */
  function* enrollUnit() {
    const store = yield* buildStore();

    const unit = workerUnit(worker.identities, "check");

    expectStoreAnswer(yield* store.enroll(workerTarget, unit, 1), "enrolled");
  }

  return Effect.gen(enrollUnit);
}

/** Save one observation about the enrolled worker and return it. */
function recordFacts(observation: WorkObservation) {
  /** Require that the attempt accounts for the report. */
  function* saveObservation() {
    const store = yield* buildStore();

    expectStoreAnswer(yield* store.record(workerTarget, observation), "recorded");

    return observation;
  }

  return Effect.gen(saveObservation);
}

/** Ask Orca about the worker and save what it says. */
function observeAndRecord({ command }: Supervision, worker: ControlledWorker) {
  return observeWorker(command, worker.identities).pipe(Effect.flatMap(recordFacts));
}

/** Request one release of the worker under a new name and save what is known afterwards. */
function releaseAndRecord({ command }: Supervision, worker: ControlledWorker) {
  /** Name the request only when it is sent. */
  function* requestRelease() {
    const observation = yield* releaseWorker(command, worker.identities, randomUUID());

    return yield* recordFacts(observation);
  }

  return Effect.gen(requestRelease);
}

/** Wait for the end of the process of the agent, for fifteen seconds at most. */
function awaitEnd(worker: ControlledWorker) {
  return worker.ended.pipe(Effect.timeout(15000));
}

/** Return the saved work of the only attempt, or throw if nothing was saved. */
function onlyAttempt(saved: readonly SavedWork[]) {
  const [entry] = saved;

  if (!entry) {
    throw Error("Expected the saved work of the attempt");
  }

  return entry;
}

/** Read the saved work through a store that has written nothing. */
function readAttempt() {
  /** Select the execution of the attempt. */
  function* readExecution() {
    const store = yield* buildStore();

    return onlyAttempt(yield* store.read(workerTarget));
  }

  return Effect.gen(readExecution);
}

/** Decide about the attempt from its saved record alone. */
function judgeAttempt() {
  /** Read the record and leave the judgment to Tessera. */
  function* decideSaved() {
    const { record } = yield* readAttempt();

    return decideWork(record);
  }

  return Effect.gen(decideSaved);
}

/** Restore the identities of the only worker from its saved row. */
function savedIdentities({ native }: SavedWork) {
  const [identities] = native.values();

  return S.decodeUnknownSync(OrcaWorker)(identities);
}

/** Read what Git and the file system still hold of the checkout. */
function checkoutState({ parent, root }: Supervision) {
  return {
    status: fixtureGit(parent, root, "status", "--porcelain"),
    contents: readFileSync(join(root, "fixture.txt"), "utf8"),
  };
}

/** The store gave this answer to a write. */
function expectStoreAnswer(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** The attempt is still open, whether it waits or blocks. */
function expectOpenAttempt(observed: WorkDecision) {
  expect(["wait", "block"]).toContain(observed.decision);
}

/** The unproven exit of the worker blocks the attempt and keeps its lease. */
function expectHeldWriter(observed: WorkDecision, { identities }: ControlledWorker) {
  expect({
    decision: observed,
    releasesLease: releasesLease(observed),
  }).toStrictEqual({
    decision: {
      decision: "block",
      key: identities.dispatchId,
      reason: "exit-unproven",
      next: "confirm-exit",
    },
    releasesLease: false,
  });
}

/** The decision ends the attempt with exactly this result and check. */
function expectWorkDecision(observed: WorkDecision, expected: WorkDecision) {
  expect(observed).toStrictEqual(expected);
}

/** The observation holds exactly these facts. */
function expectWorkFacts(observed: WorkObservation, expected: WorkObservation) {
  expect(observed).toStrictEqual(expected);
}

/** The test's own view of the process agrees, whatever Orca says. */
function expectProcessRunning(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** The release closed the one terminal and left every other one open. */
function expectClosedTerminal(
  observed: readonly string[],
  before: readonly string[],
  closed: string,
) {
  /** Tell whether a terminal is another one than the closed one. */
  function isOther(handle: string) {
    return handle !== closed;
  }

  expect(before).toContain(closed);

  expect(observed.toSorted()).toStrictEqual(before.filter(isOther).toSorted());
}

/** The terminals of the coordinator and of the other worker are still open. */
function expectOpenTerminals(
  observed: readonly string[],
  coordinator: readonly string[],
  other: string,
) {
  expect(coordinator).not.toHaveLength(0);

  expect(observed).toEqual(expect.arrayContaining([...coordinator, other]));
}

/** The checkout is clean and keeps its committed file. */
function expectKeptCheckout(observed: ReturnType<typeof checkoutState>) {
  expect(observed).toStrictEqual({
    status: "",
    contents: "approved",
  });
}

/** The saved row names the run, task, dispatch, workspace and terminal of the worker. */
function expectSavedIdentities(observed: OrcaWorker, expected: OrcaWorker) {
  expect(observed).toStrictEqual(expected);
}

/** Orca started the agent once and knows one dispatch. */
function expectSingleLaunch(launches: number, workers: readonly string[], dispatchId: string) {
  expect({
    launches,
    workers,
  }).toStrictEqual({
    launches: 1,
    workers: [dispatchId],
  });
}

/** Report a failure from a living worker, then release it. */
function holdFailedWorker() {
  /** The outcome of the task arrives before the end of the process. */
  function* judgeFailure() {
    const supervision = yield* superviseWork();

    const worker = yield* supervision.supervisor.startWorker("Fail the task.");

    yield* enrollWorker(worker);

    yield* observeAndRecord(supervision, worker);

    expectOpenAttempt(yield* judgeAttempt());

    yield* worker.report("failed");

    const held = yield* observeAndRecord(supervision, worker);

    expectWorkFacts(held, {
      key: worker.identities.dispatchId,
      outcome: "failed",
      process: "unverifiable",
      release: "held",
    });

    expectProcessRunning(worker.isRunning(), true);

    expectHeldWriter(yield* judgeAttempt(), worker);

    const released = yield* releaseAndRecord(supervision, worker);

    yield* awaitEnd(worker);

    expectProcessRunning(worker.isRunning(), false);

    expectWorkFacts(released, {
      key: worker.identities.dispatchId,
      outcome: "failed",
      process: "exited",
      release: "released",
    });

    // Orca gives no verdict, and the test recorded none.
    expectWorkDecision(yield* judgeAttempt(), {
      decision: "advance",
      result: "failed",
      check: "inconclusive",
    });
  }

  return Effect.gen(judgeFailure);
}

/** Release a successful and checked worker twice, beside a second worker that goes on. */
function releaseCleanSuccess() {
  /** The second worker stays out of the record, so it decides nothing about the attempt. */
  function* judgeSuccess() {
    const supervision = yield* superviseWork();

    const { supervisor } = supervision;

    const coordinator = yield* supervisor.terminals();

    const worker = yield* supervisor.startWorker("Finish the task.");

    yield* enrollWorker(worker);

    const bystander = yield* supervisor.startWorker("Keep working.");

    yield* worker.report("succeeded");

    const held = yield* observeAndRecord(supervision, worker);

    // The verdict is Tessera's own, added to the last facts of Orca.
    yield* recordFacts({
      ...held,
      check: "passed",
    });

    expectHeldWriter(yield* judgeAttempt(), worker);

    const before = yield* supervisor.terminals();

    const released = yield* releaseAndRecord(supervision, worker);

    yield* awaitEnd(worker);

    expectProcessRunning(worker.isRunning(), false);

    expectWorkFacts(released, {
      key: worker.identities.dispatchId,
      outcome: "succeeded",
      process: "exited",
      release: "released",
    });

    const completed: WorkDecision = {
      decision: "advance",
      result: "completed",
      check: "passed",
    };

    expectWorkDecision(yield* judgeAttempt(), completed);

    const repeated = yield* releaseAndRecord(supervision, worker);

    expectWorkFacts(repeated, released);

    expectWorkDecision(yield* judgeAttempt(), completed);

    const after = yield* supervisor.terminals();

    expectClosedTerminal(after, before, worker.identities.terminal);

    expectOpenTerminals(after, coordinator, bystander.identities.terminal);

    expectProcessRunning(bystander.isRunning(), true);

    expectKeptCheckout(checkoutState(supervision));
  }

  return Effect.gen(judgeSuccess);
}

/** Observe one worker from a further terminal with the identities of its saved row. */
function attachWithoutSecondWorker() {
  /** The store of the enrollment is out of use before the row is read. */
  function* attachSaved() {
    const { supervisor, command } = yield* superviseWork();

    const worker = yield* supervisor.startWorker("Wait for a client.");

    yield* enrollWorker(worker);

    const restored = savedIdentities(yield* readAttempt());

    expectSavedIdentities(restored, worker.identities);

    const attached = yield* supervisor.attach(restored);

    expectWorkFacts(attached, yield* observeWorker(command, worker.identities));

    const workers = yield* supervisor.workers();

    expectSingleLaunch(supervisor.launches(), workers, worker.identities.dispatchId);
  }

  return Effect.gen(attachSaved);
}

postgresSuite(
  "work of an Orca worker",
  /** AC-02: the saved record decides about a live worker, not the end of its task. */
  function observeLiveWorker({ database }) {
    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "keep a failed worker_done waiting while the process lives",
      /** A failed task does not end the writer. */
      async function keepFailedWorker() {
        await database().runPromise(Effect.scoped(holdFailedWorker()));
      },
      180000,
    );

    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "release a clean success once",
      /** A repeated release changes nothing and touches no other resource. */
      async function releaseOnce() {
        await database().runPromise(Effect.scoped(releaseCleanSuccess()));
      },
      180000,
    );

    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "attach from a terminal without a second worker",
      /** A further client needs only the saved identities. */
      async function attachFromTerminal() {
        await database().runPromise(Effect.scoped(attachWithoutSecondWorker()));
      },
      180000,
    );
  },
);

/** Frame one PNG chunk with its length, name and CRC. */
function pngChunk(name: string, data: Uint8Array) {
  const body = Buffer.concat([Buffer.from(name), data]);

  const frame = Buffer.alloc(body.length + 8);

  frame.writeUInt32BE(data.length, 0);

  body.copy(frame, 4);

  frame.writeUInt32BE(crc32(body), body.length + 4);

  return frame;
}

/** Build a one-pixel gray PNG with this brightness. */
function grayPicture(shade: number) {
  const header = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0]);

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(Buffer.from([0, shade]))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Hold a one-pixel gray JPEG that an encoder produced, because the service may decode a picture. */
const grayPhoto = Buffer.from(
  [
    "/9j/4AAQSkZJRgABAQAASABIAAD/wAALCAABAAEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL",
    "/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRol",
    "JicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWm",
    "p6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9sAQwACAgICAgIDAgID",
    "BQMDAwUGBQUFBQYIBgYGBgYICggICAgICAoKCgoKCgoKDAwMDAwMDg4ODg4PDw8PDw8PDw8P/90ABAAB/9oACAEB",
    "AAA/APyfr//Z",
  ].join(""),
  "base64",
);

/** Build a PDF with one empty page. */
function onePageDocument() {
  return Buffer.from(
    [
      "%PDF-1.7",
      "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
      "2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj",
      "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] >> endobj",
      "trailer << /Root 1 0 R >>",
      "startxref",
      "9",
      "%%EOF",
      "",
    ].join("\n"),
  );
}

/** Describe one synthetic file that a test drops into a directory. */
type Dropped = {
  /** Name the file below the directory of the terminal. */
  readonly file: string;

  /** Supply its content. */
  readonly bytes: Buffer;

  /** State the media type that its extension claims. */
  readonly type: string;
};

/** Name the required input that an import of this file by the operator gives. */
function importedInput({ bytes, type }: Dropped): Selected {
  const digest = sha256(bytes);

  return {
    reference: `${owner.actorId}/${digest}`,
    digest,
    type,
    required: true,
  };
}

/** The command line prints the reference of exactly these bytes and no path. */
function expectImportReply(observed: unknown, { reference, type }: Selected, size: number) {
  expect(observed).toEqual({
    reference,
    type,
    size,
  });
}

/** Write each file below the directory and import it in one terminal that stands there. */
const importFiles = Effect.fn(function* (
  root: string,
  path: string,
  actor: Actor,
  files: readonly Dropped[],
) {
  const session = yield* terminal(root, path, actor);

  const inputs: Selected[] = [];

  for (const dropped of files) {
    const location = join(path, dropped.file);

    mkdirSync(dirname(location), {
      recursive: true,
    });

    writeFileSync(location, dropped.bytes);

    const input = importedInput(dropped);

    expectImportReply(yield* session.importFile(dropped.file), input, dropped.bytes.length);

    inputs.push(input);
  }

  return inputs;
});

/** Count the stored artifacts with this content. */
const storedCopies = Effect.fn(function* (digest: string) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`select digest from tessera_artifacts where digest=${digest}`;

  return rows.length;
});

/** The store holds the content this many times. */
function expectStoredCopies(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

/** Import from the worktree while the root of the server holds other bytes under the same name. */
const importFromWorktreeOnly = Effect.fn(function* (service: Service) {
  const env = yield* setup(service, "external");

  const file = "inputs/sample.png";

  const decoy = grayPicture(200);

  const own = grayPicture(40);

  mkdirSync(join(env.tree.root, "inputs"));

  writeFileSync(join(env.tree.root, file), decoy);

  yield* importFiles(env.tree.root, env.tree.path, env.operator, [
    {
      file,
      bytes: own,
      type: "image/png",
    },
  ]);

  expectStoredCopies(yield* storedCopies(sha256(own)), 1);

  expectStoredCopies(yield* storedCopies(sha256(decoy)), 0);
});

/** Keep the loopback provider of the fixture configuration as it is. */
const fixtureProvider = S.Struct({
  /** Hold the only provider of the fixture. */
  providers: S.Struct({
    /** Keep every field of the loopback provider. */
    probe: S.Record(S.String, S.Unknown),
  }),
});

/** Declare that the fixture model takes pictures and documents. */
function mediaSetup(home: string, directory: string, model: object) {
  const { providers } = S.decodeUnknownSync(fixtureProvider)(model);

  return configureModel(home, directory, {
    model: "probe/fixture",
    providers: {
      probe: {
        ...providers.probe,
        models: {
          fixture: {
            modelID: "fixture",
            capabilities: {
              tools: true,
              input: ["text", "image", "pdf"],
              output: ["text"],
            },
            limit: {
              context: 200_000,
              output: 4_000,
            },
          },
        },
      },
    },
  });
}

/** Answer every model request with plain text and keep its body. */
function modelRecorder() {
  const bodies: string[] = [];

  /** Keep the body and call no tool. */
  function respond(body: string) {
    bodies.push(body);

    return undefined;
  }

  const scenario: ModelScenario = {
    setup: mediaSetup,
    respond,
  };

  /** Return the body of the latest request. */
  function latest() {
    return bodies.at(-1) ?? "null";
  }

  return {
    scenario,
    latest,
  };
}

/** Receive the messages of a model request. */
const modelRequest = S.Struct({
  /** Hold the messages in their order. */
  messages: S.Array(
    S.Struct({
      /** Name the author. */
      role: S.String,

      /** Hold one string or a list of parts. */
      content: S.optionalKey(S.Unknown),
    }),
  ),
});

/** Read the content of the last user message that the model received. */
function promptContent(body: string) {
  const { messages } = S.decodeUnknownSync(modelRequest)(JSON.parse(body));

  /** Tell a message of the user from the others. */
  function isUserMessage({ role }: (typeof messages)[number]) {
    return role === "user";
  }

  return messages.filter(isUserMessage).at(-1)?.content;
}

/** Name the part that the model receives for the file at this position. */
function modelPart({ bytes, type }: Dropped, index: number) {
  const url = `data:${type};base64,${bytes.toString("base64")}`;

  if (type === "application/pdf") {
    return {
      type: "file",
      file: {
        file_data: url,
        filename: `input-${index + 1}.pdf`,
      },
    };
  }

  return {
    type: "image_url",
    image_url: {
      url,
    },
  };
}

/** The model receives the unchanged text first and then exactly the files in their order. */
function expectTextThenFiles(observed: unknown, files: readonly Dropped[]) {
  expect(observed).toEqual([
    {
      type: "text",
      text: initial.plan,
    },
    ...files.map(modelPart),
  ]);
}

const secondRun: Launched = {
  ...Struct.pick(
    S.decodeUnknownSync(Start)({
      ...initial.command,
      runId: start.runId + "-again",
      executionId: start.executionId + "-again",
      requestId: start.requestId + "-again",
    }),
    ["runId", "executionId", "requestId"],
  ),
  inputs: [],
};

/** Approve the plan of one run through the approver's client and release that client. */
function approveRun(env: Scenario, app: App, chosen: Launched, shown: Ticket) {
  /** Decide as the approver. */
  function* decideOnce() {
    const lead = yield* connect(app, env.tree.root, env.tree.path, env.approver, chosen);

    return receipt(yield* lead.decide(shown, chosen.requestId + "-approve")).ticket;
  }

  return Effect.scoped(Effect.gen(decideOnce));
}

/** The prompt is observed through the outcome of its session, not by a count of model calls. */
function awaitNoRequest() {
  return Promise.resolve();
}

/** Approve a started run, submit its prompt with the inputs and wait for the session to end. */
const deliverInputs = Effect.fn(function* (
  env: Scenario,
  app: App,
  chosen: Launched,
  shown: Ticket,
  service: Service,
) {
  const ready = yield* approveRun(env, app, chosen, shown);

  const submitted = {
    ...service,
    waitForRequest: awaitNoRequest,
  };

  const pending = yield* dispatch(env, ready, submitted, true);

  yield* completedSession(env.guided, yield* readGuided(env.guided, pending.observe));

  return pending;
});

/** Import two pictures and a document in one terminal and start a run with them in each client. */
const startWithBothClients = Effect.fn(function* (
  service: Service,
  model: ReturnType<typeof modelRecorder>,
) {
  const env = yield* setup(service, "managed");

  const files: readonly Dropped[] = [
    {
      file: "inputs/sample.png",
      bytes: grayPicture(40),
      type: "image/png",
    },
    {
      file: "inputs/sample.jpg",
      bytes: grayPhoto,
      type: "image/jpeg",
    },
    {
      file: "inputs/sample.pdf",
      bytes: onePageDocument(),
      type: "application/pdf",
    },
  ];

  const inputs = yield* Effect.scoped(
    importFiles(env.tree.root, env.tree.path, env.operator, files),
  );

  // Only Tessera holds the bytes now, and the checkout is clean for the managed worktree.
  rmSync(join(env.tree.path, "inputs"), {
    recursive: true,
  });

  const clients: readonly (readonly [App, Launched])[] = [
    ["Orca", firstRun],
    ["OpenCode", secondRun],
  ];

  for (const [app, run] of clients) {
    const chosen = {
      ...run,
      inputs,
    };

    // The plan of either client has to equal the one manifest of the import.
    const view = yield* Effect.scoped(begin(env, app, chosen));

    yield* deliverInputs(env, app, chosen, view.ticket, service);

    expectTextThenFiles(promptContent(model.latest()), files);
  }

  expectServiceCount(service.calls(), 2);
});

/** Opening the writing end without waiting fails as long as nobody has the pipe open to read. */
function expectNoReader(pipe: string) {
  /** Open the writing end. */
  function openWriter() {
    return openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK);
  }

  expect(openWriter).toThrow("ENXIO");
}

/** The text is the whole prompt. The service may write a lone text as a string or as one part. */
function expectTextAlone(observed: unknown, text: string) {
  const onlyPart = [
    {
      type: "text",
      text,
    },
  ];

  expect([text, onlyPart]).toContainEqual(observed);
}

/**
 * Start a run whose text names a picture by its absolute path. A start has no separate field for a
 * correction, so the path stands in the plan, which is the caller's text that reaches the model.
 */
const keepDroppedPathAsText = Effect.fn(function* (
  service: Service,
  model: ReturnType<typeof modelRecorder>,
) {
  // A read of this pipe would wait for a writer, which never comes.
  const pipe = join(dirname(service.options.directory), "dropped.png");

  execFileSync("mkfifo", [pipe]);

  const text = `Correct the layout shown in ${pipe}`;

  const env = yield* setup(service, "external", text);

  const session = yield* terminal(env.tree.root, env.tree.path, env.operator);

  const { ticket } = receipt(yield* session.begin);

  const ready = yield* approveRun(env, "Orca", firstRun, ticket);

  const pending = yield* dispatch(env, ready, service);

  yield* completedSession(env.guided, yield* readGuided(env.guided, pending.observe));

  expectTextAlone(promptContent(model.latest()), text);

  expectNoReader(pipe);
});

/** The plugin names the way to supply a file and repeats nothing about the attached one. */
function expectRefusedAttachment(observed: unknown) {
  expect(observed).toEqual({
    error: "invalid",
    reason:
      "Attached files are not sent. Store each file with `tessera import` in a terminal and start with its reference in `inputs`.",
  });
}

/** No start reached the journal. */
function expectNoRun(observed: number) {
  expect(observed).toBe(0);
}

/** Count the guided runs. */
const guidedRuns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`select run_id from tessera_guided`;

  return rows.length;
});

/** Attach a picture to the start command of the plugin. */
const refuseAttachedFile = Effect.fn(function* (service: Service) {
  const env = yield* setup(service, "external");

  const file = join(env.tree.path, "attached.png");

  writeFileSync(file, grayPicture(40));

  const scope = {
    projectId: owner.projectId,
    actorId: env.operator.actorId,
  };

  const plugin = yield* openCode(env.operator.server, scope, env.tree.path);

  const command = {
    ...target,
    ...selection,
    requestId: start.requestId,
  };

  const attached = [
    {
      uri: pathToFileURL(file).href,
    },
  ];

  expectRefusedAttachment(yield* plugin.call("start", command, attached));

  expectNoRun(yield* guidedRuns);

  expectServiceCount(service.calls(), 0);
});

/** A client reads exactly this reply. */
function expectReply(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Name the status of a submitted run whose one file was sent. */
function sentStatus(ticket: Ticket, { bytes, type }: Dropped) {
  return {
    ticket,
    phase: "observe",
    evidence: null,
    inputs: {
      sent: [
        {
          digest: sha256(bytes),
          type,
        },
      ],
      omitted: [],
      missing: [],
    },
  };
}

/** Start and submit a run while one terminal client is attached, and keep what that client read. */
const submitFromTerminal = Effect.fn(function* (env: Scenario, service: Service, picture: Dropped) {
  const inputs = yield* importFiles(env.tree.root, env.tree.path, env.operator, [picture]);

  // Only Tessera holds the bytes now, and the checkout is clean for the managed worktree.
  rmSync(join(env.tree.path, picture.file));

  const chosen = {
    ...firstRun,
    inputs,
  };

  const client = yield* connect("Orca", env.tree.root, env.tree.path, env.operator, chosen);

  const view = yield* Effect.scoped(begin(env, "Orca", chosen));

  const pending = yield* deliverInputs(env, "Orca", chosen, view.ticket, service);

  const plan = yield* client.plan;

  expectReply(plan, {
    ...view,
    ticket: pending.observe,
    pendingDecision: null,
  });

  const status = yield* client.status;

  expectReply(status, sentStatus(pending.observe, picture));

  const operations = yield* operation;

  expectSingleSubmittedOperation(operations, submittedOperation(pending.work));

  return {
    chosen,
    plan,
    status,
    operations,
  };
});

/** Attach the plugin and compare what it reads with what the terminal client read. */
const attachFromPlugin = Effect.fn(function* (
  env: Scenario,
  first: Effect.Success<ReturnType<typeof submitFromTerminal>>,
) {
  const other = yield* connect(
    "OpenCode",
    env.tree.root,
    env.tree.path,
    env.operator,
    first.chosen,
  );

  expectReply(yield* other.plan, first.plan);

  // The attachment nests the status beside one progress frame.
  expectObservationStatus(yield* other.status, {
    status: first.status,
  });
});

/** Disconnect the first client, replace its source file and attach the other client. */
const keepSubmissionAcrossClients = Effect.fn(function* (
  service: Service,
  model: ReturnType<typeof modelRecorder>,
) {
  const env = yield* setup(service, "managed");

  const picture: Dropped = {
    file: "inputs/sample.png",
    bytes: grayPicture(40),
    type: "image/png",
  };

  // The scope releases the first client before the source is replaced.
  const first = yield* Effect.scoped(submitFromTerminal(env, service, picture));

  writeFileSync(join(env.tree.path, picture.file), grayPicture(200));

  yield* Effect.scoped(attachFromPlugin(env, first));

  expectUnchangedOperation(yield* operation, first.operations);

  expectTextThenFiles(promptContent(model.latest()), [picture]);

  expectServiceCount(service.prompts(), 1);

  expectServiceCount(service.calls(), 1);
});

postgresSuite(
  "inputs of both clients",
  /** A file imported in a terminal reaches the model alike through both clients. */
  function deliverImportedInputs({ database }) {
    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "import the file of the terminal's directory and not that of the server's root",
      /** A relative name is resolved where the person stands. */
      async function importOwnFile() {
        await fixture(
          /** Import in a worktree that differs from the root of the server. */
          async function importBesideDecoy(service) {
            await database().runPromise(Effect.scoped(importFromWorktreeOnly(service)));
          },
        );
      },
      180000,
    );

    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "give the model the imported bytes in order whichever client starts",
      /** The reference of a terminal import serves the command line and the plugin alike. */
      async function startFromEitherClient() {
        const model = modelRecorder();

        await fixture(
          /** Run the same list twice on one service. */
          async function deliverTwice(service) {
            await database().runPromise(Effect.scoped(startWithBothClients(service, model)));
          },
          model.scenario,
        );
      },
      180000,
    );

    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "leave a dropped path as text and open nothing there",
      /** Only an imported reference makes a file part of a prompt. */
      async function keepPathAsText() {
        const model = modelRecorder();

        await fixture(
          /** Name a pipe in the text of the run. */
          async function namePipeInText(service) {
            await database().runPromise(Effect.scoped(keepDroppedPathAsText(service, model)));
          },
          model.scenario,
        );
      },
      180000,
    );

    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "refuse a file attached in the plugin and start nothing",
      /** The plugin names the import instead of sending the text without its file. */
      async function refuseAttachment() {
        await fixture(
          /** Attach a file to a start. */
          async function attachToStart(service) {
            await database().runPromise(Effect.scoped(refuseAttachedFile(service)));
          },
        );
      },
      180000,
    );

    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "show another client the submission of the first files after the source changed",
      /** A submitted run is read from the store, not from the terminal that started it. */
      async function attachAfterDisconnect() {
        const model = modelRecorder();

        await fixture(
          /** Submit from a terminal and attach from the plugin. */
          async function switchClients(service) {
            await database().runPromise(Effect.scoped(keepSubmissionAcrossClients(service, model)));
          },
          model.scenario,
        );
      },
      180000,
    );
  },
);

/** Offer pending decisions with ten minutes to reply. */
const decisionWindow = {
  windowSeconds: 600,
};

const offeredColour = "crimson";

const chosenColour = "emerald";

/** Ask the user one question with two options. */
const questionCall: ModelCall = {
  name: "question",
  arguments: JSON.stringify({
    questions: [
      {
        header: "Colour",
        question: "Which colour?",
        options: [
          {
            label: offeredColour,
            description: "Warm",
          },
          {
            label: chosenColour,
            description: "Cool",
          },
        ],
      },
    ],
  }),
};

const effectFile = "effect.txt";

/** Append one line to a file of the checkout. */
const shellCall: ModelCall = {
  name: "shell",
  arguments: JSON.stringify({
    command: `printf 'line\\n' >> ${effectFile}`,
  }),
};

/** Make every shell command wait for a permission. */
function askForShell(home: string, directory: string, model: object) {
  return configureModel(home, directory, {
    ...model,
    permissions: [
      {
        action: "shell",
        resource: "*",
        effect: "ask",
      },
    ],
  });
}

/** A tool result is a message of the tool. */
function isToolMessage({ role }: (typeof modelRequest.Type)["messages"][number]) {
  return role === "tool";
}

/** Read the tool results that a model request carries. */
function toolMessages(body: string) {
  return S.decodeUnknownSync(modelRequest)(JSON.parse(body)).messages.filter(isToolMessage);
}

/** Call the tool until the request holds its result, and keep the latest request. */
function toolModel(call: ModelCall, configure: ModelScenario["setup"]) {
  const bodies: string[] = [];

  /** Answer a request that already has a tool result with plain text. */
  function respond(body: string) {
    bodies.push(body);

    return toolMessages(body).length === 0 ? call : undefined;
  }

  const scenario: ModelScenario = {
    setup: configure,
    respond,
  };

  /** Write the tool results of the latest request as one text. */
  function latestResults() {
    return JSON.stringify(toolMessages(bodies.at(-1) ?? "null"));
  }

  return {
    scenario,
    latestResults,
  };
}

/** Start a run in a terminal, approve it and submit its prompt. */
const startPromptedRun = Effect.fn(function* (env: Scenario, service: Service) {
  const session = yield* terminal(env.tree.root, env.tree.path, env.operator);

  const { ticket } = receipt(yield* session.begin);

  const ready = yield* approveRun(env, "Orca", firstRun, ticket);

  return yield* dispatch(env, ready, service);
});

/** Reach the run's session as a further client of the service. */
function serviceClient(service: Service) {
  return OpenCode.make({
    baseUrl: service.options.baseUrl,
    headers: service.options.headers,
    fetch,
  });
}

/** Read the only decision of a view, which a reply names. */
const oneDecision = S.decodeUnknownSync(
  S.Struct({
    /** Require exactly one decision. */
    decisions: S.Tuple([
      S.Struct({
        /** Identify the decision. */
        decisionId: S.String,

        /** Repeat the digest of the shown request. */
        seen: S.String,
      }),
    ]),
  }),
);

/** Read the decisions of a view without judging them. */
const anyDecisions = S.decodeUnknownSync(
  S.Struct({
    /** Hold the listed decisions. */
    decisions: S.Array(S.Unknown),
  }),
);

/** The model has not called its tool yet. */
function listsNothing(view: unknown) {
  return anyDecisions(view).decisions.length === 0;
}

/** Say when to list again, for about ten seconds of pauses at most. */
const untilListed = {
  while: listsNothing,
  times: 100,
  schedule: Schedule.spaced(100),
};

/** Describe the question as both clients show it while it waits. */
function expectedQuestion() {
  return {
    decisionId: expect.any(String),
    source: "opencode",
    kind: "question",
    consequence: "The session continues with this answer.",
    shown: {
      kind: "question",
      title: expect.any(String),
      fields: [
        {
          key: "q0",
          label: expect.any(String),
          choices: [offeredColour, chosenColour],
          freeText: true,
          many: false,
        },
      ],
    },
    seen: expect.any(String),
    deadline: expect.anything(),
    state: "pending",
    canAnswer: true,
  };
}

/** Describe the permission of the shell command as both clients show it while it waits. */
function expectedPermission() {
  return {
    decisionId: expect.any(String),
    source: "opencode",
    kind: "permission",
    consequence: "The tool runs once. This is no Tessera approval.",
    shown: {
      kind: "permission",
      action: "shell",
      resources: expect.any(Array),
      input: expect.stringContaining(effectFile),
    },
    seen: expect.any(String),
    deadline: expect.anything(),
    state: "pending",
    canAnswer: true,
  };
}

/** The view holds exactly these decisions, all of which Tessera can answer. */
function expectView(observed: unknown, ...decisions: readonly unknown[]) {
  expect(observed).toEqual({
    decisions,
    route: "tessera",
    missing: [],
  });
}

/** The second client lists exactly what the first one showed. */
function expectSameView(observed: unknown, expected: unknown) {
  expect(observed).toStrictEqual(expected);
}

/** The reply returns exactly this receipt. */
function expectAnswerReceipt(observed: unknown, expected: ReturnType<typeof receiptOf>) {
  expect(observed).toEqual(expected);
}

/** The model got the chosen option as its tool result and not the other one. */
function expectChosenAlone(observed: string) {
  expect(observed).toContain(chosenColour);

  expect(observed).not.toContain(offeredColour);
}

/** Let the model ask in a run, and show the question in one of two connected clients. */
const showQuestion = Effect.fn(function* (service: Service, showing: App, answering: App) {
  const env = yield* setup(service, "external", initial.plan, decisionWindow);

  const pending = yield* startPromptedRun(env, service);

  const first = yield* connect(showing, env.tree.root, env.tree.path, env.operator);

  const second = yield* connect(answering, env.tree.root, env.tree.path, env.operator);

  const shown = yield* first.pending.pipe(Effect.repeat(untilListed));

  expectView(shown, expectedQuestion());

  return {
    env,
    pending,
    first,
    second,
    shown,
  };
});

/** Receive the waiting question with both clients and the run. */
type ShownQuestion = Effect.Success<ReturnType<typeof showQuestion>>;

/** Answer in the second client what the first one showed, and describe the view that follows. */
const answerInSecond = Effect.fn(function* ({ second, shown }: ShownQuestion) {
  const listed = yield* second.pending;

  expectSameView(listed, shown);

  const [decision] = oneDecision(listed).decisions;

  const reply: Reply = {
    kind: "answer",
    values: {
      q0: chosenColour,
    },
  };

  const applied = receiptOf(decision.decisionId, "REQUEST-colour", reply);

  expectAnswerReceipt(yield* second.answerDecision(decision, "REQUEST-colour", reply), applied);

  return {
    ...expectedQuestion(),
    decisionId: decision.decisionId,
    seen: decision.seen,
    state: "applied",
    canAnswer: false,
    receipt: applied,
  };
});

/** Show a question in one client and answer it in the other one. */
const answerAcrossClients = Effect.fn(function* (
  service: Service,
  model: ReturnType<typeof toolModel>,
  showing: App,
  answering: App,
) {
  const question = yield* showQuestion(service, showing, answering);

  const { env, pending, first } = question;

  const answered = yield* answerInSecond(question);

  yield* completedSession(env.guided, yield* readGuided(env.guided, pending.observe));

  expectChosenAlone(model.latestResults());

  expectServiceCount(service.calls(), 2);

  expectView(yield* first.pending, answered);
});

/** Send a prompt to the waiting session from outside Tessera. */
function promptFromOutside(service: Service, session: string) {
  return Effect.promise(
    /** The text names an offered option. */
    function promptAgain() {
      return serviceClient(service).session.prompt({
        sessionID: session,
        text: `Use ${offeredColour}.`,
      });
    },
  );
}

/** Nothing proves the outcome of the run. */
function expectUncertain(observed: unknown) {
  expect(observed).toStrictEqual(uncertain);
}

/** Wait until the model has got both the answer and the further prompt. */
function awaitSecondCall(service: Service) {
  /** The session has not gone on yet. */
  function isWaiting(calls: number) {
    return calls < 2;
  }

  return Effect.sync(service.calls).pipe(
    Effect.repeat({
      while: isWaiting,
      times: 100,
      schedule: Schedule.spaced(100),
    }),
  );
}

/**
 * Send a further prompt while a question waits, and answer the question after it. The prompt is no
 * answer. It also takes the proof away that the result belongs to the run alone, so the run stays
 * uncertain.
 */
const answerAfterFurtherPrompt = Effect.fn(
  /** The question stays the same, and only the reply of the client reaches the tool. */
  function* answerDespitePrompt(service: Service, model: ReturnType<typeof toolModel>) {
    const question = yield* showQuestion(service, "OpenCode", "Orca");

    const { env, pending, first } = question;

    yield* promptFromOutside(service, pending.work.session);

    const answered = yield* answerInSecond(question);

    yield* awaitSecondCall(service);

    expectChosenAlone(model.latestResults());

    const run = yield* readGuided(env.guided, pending.observe);

    const refused = yield* completedSession(env.guided, run).pipe(Effect.flip);

    expectUncertain(refused);

    expectServiceCount(service.calls(), 2);

    expectView(yield* first.pending, answered);
  },
);

/** Read the lines that the shell command has written into the checkout. */
function writtenLines(directory: string) {
  const path = join(directory, effectFile);

  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
}

/** Read the approvals of Tessera in a stable order. */
const approvalRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select approval_id,status,scope from tessera_approvals order by approval_id`;
});

/** Read what an approval of Tessera would change. */
const tesseraState = Effect.fn(function* (env: Scenario, observe: Ticket) {
  const { ticket } = yield* readGuided(env.guided, observe);

  return {
    ticket,
    approvals: yield* approvalRows,
  };
});

/** Wait until the session is idle and read the permissions that its project has saved. */
function grantsOfIdleSession(service: Service, sessionID: string) {
  const client = serviceClient(service);

  return Effect.promise(
    /** Wait for the end of the turn before the list is read. */
    async function readSavedGrants() {
      await client.experimental.session.wait(
        {
          sessionID,
        },
        {
          signal: AbortSignal.timeout(60000),
        },
      );

      const { projectID } = await client.session.get({
        sessionID,
      });

      return client.permission.saved.list({
        projectID,
      });
    },
  );
}

/** The command wrote exactly these lines. */
function expectLines(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toStrictEqual(expected);
}

/** The reply saved no permission for later calls. */
function expectNoSavedGrant(observed: unknown) {
  expect(observed).toStrictEqual([]);
}

/** The ticket of the run and its approvals are as before the reply. */
function expectSameTesseraState(observed: unknown, expected: unknown) {
  expect(observed).toStrictEqual(expected);
}

/** Decide in a terminal about the shell command that the run waits to make. */
const decideShellCommand = Effect.fn(function* (
  service: Service,
  decision: "once" | "reject",
  lines: readonly string[],
) {
  const env = yield* setup(service, "external", initial.plan, decisionWindow);

  const pending = yield* startPromptedRun(env, service);

  const client = yield* connect("Orca", env.tree.root, env.tree.path, env.operator);

  const shown = yield* client.pending.pipe(Effect.repeat(untilListed));

  expectView(shown, expectedPermission());

  expectLines(writtenLines(env.tree.path), []);

  const before = yield* tesseraState(env, pending.observe);

  const [listed] = oneDecision(shown).decisions;

  const reply: Reply = {
    kind: "permission",
    decision,
  };

  expectAnswerReceipt(
    yield* client.answerDecision(listed, "REQUEST-shell", reply),
    receiptOf(listed.decisionId, "REQUEST-shell", reply),
  );

  expectNoSavedGrant(yield* grantsOfIdleSession(service, pending.work.session));

  expectLines(writtenLines(env.tree.path), lines);

  expectSameTesseraState(yield* tesseraState(env, pending.observe), before);
});

/** Let the test read and answer the questions of its own worker at any time. */
function allowWorkerActions() {
  return true;
}

/** Start the only worker of a new repository in a temporary Orca, with the adapter for it. */
const superviseWorker = Effect.fn(
  /** The worker has sent no message yet. */
  function* startSupervised(spec: string) {
    const { root } = yield* disposableRepository;

    const supervisor = yield* supervisedOrca(root);

    const worker = yield* supervisor.startWorker(spec);

    const command = orcaCommand(supervisor.installation);

    const adapter = orcaDecisions({
      command,
      worker: worker.identities,
      coordinator: supervisor.coordinator,
      allow: allowWorkerActions,
    });

    return {
      supervisor,
      worker,
      command,
      adapter,
    };
  },
);

/** Receive a supervised worker, with its Orca and the adapter for it. */
type Supervised = Effect.Success<ReturnType<typeof superviseWorker>>;

/** Let a supervised worker of a temporary Orca ask one question with two options. */
const askFromWorker = Effect.fn(
  /** Start the worker and wait until its question is saved. */
  function* startAsking() {
    const supervised = yield* superviseWorker("Ask for a colour.");

    const question = yield* supervised.worker.ask("Which colour?", [offeredColour, chosenColour]);

    return {
      ...supervised,
      question,
    };
  },
);

/** Receive the worker that waits for an answer, with its Orca and the adapter for it. */
type Asking = Effect.Success<ReturnType<typeof askFromWorker>>;

/** Describe the list that holds the question of this worker alone. */
function listedQuestion({ worker, question }: Asking) {
  const { runId, dispatchId } = worker.identities;

  return {
    requests: [
      {
        source: "orca",
        instance: runId,
        session: dispatchId,
        request: question,
        shown: {
          kind: "question",
          title: "Which colour?",
          fields: [
            {
              key: "answer",
              label: "Answer",
              choices: [offeredColour, chosenColour],
              freeText: false,
              many: false,
            },
          ],
        },
      },
    ],
    hostOnly: 0,
  };
}

/** Return the first listed request, or throw if the list is empty. */
function firstRequest({ requests }: Effect.Success<DecisionAdapter["list"]>): NativeRequest {
  const [request] = requests;

  if (!request) {
    throw Error("Expected a listed request");
  }

  return request;
}

/** Build one answer to the question under a new retry ID. */
function textAnswer(request: NativeRequest, text: string): SentReply {
  return {
    request,
    reply: {
      kind: "answer",
      values: {
        answer: text,
      },
    },
    retry: randomUUID(),
  };
}

/** The adapter lists exactly these requests. */
function expectNativeList(observed: unknown, expected: unknown) {
  expect(observed).toStrictEqual(expected);
}

/** The reply failed with this reason. */
function expectRefusedReply(observed: RuntimeFailure, expected: RuntimeFailure["reason"]) {
  expect(observed.reason).toBe(expected);
}

/** The worker reads exactly this answer. */
function expectReceivedText(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** The adapter reports that nothing can take an answer to the request of this process. */
function expectGone(observed: unknown) {
  expect(observed).toStrictEqual({
    found: "gone",
    sameInstance: true,
  });
}

/** Refuse a text of its own, then send one answer and refuse a different second one. */
const answerWorkerOnce = Effect.fn(
  /** The worker reads the first answer before and after the second attempt. */
  function* answerOnce() {
    const asking = yield* askFromWorker();

    const { supervisor, worker, question, adapter } = asking;

    const listed = yield* adapter.list;

    expectNativeList(listed, listedQuestion(asking));

    const request = firstRequest(listed);

    const unoffered = textAnswer(request, "turquoise");

    expectRefusedReply(yield* Effect.flip(adapter.reply(unoffered)), "Unavailable");

    expectNativeList(yield* adapter.list, listedQuestion(asking));

    yield* adapter.reply(textAnswer(request, chosenColour));

    expectReceivedText(yield* worker.receive(question), chosenColour);

    const second = textAnswer(request, offeredColour);

    expectRefusedReply(yield* Effect.flip(adapter.reply(second)), "UnknownOutcome");

    expectReceivedText(yield* worker.receive(question), chosenColour);

    const workers = yield* supervisor.workers();

    expectSingleLaunch(supervisor.launches(), workers, worker.identities.dispatchId);
  },
);

/** Stop a worker that waits for an answer and then try to answer it. */
const answerStoppedWorker = Effect.fn(
  /** Orca keeps the message, but the adapter offers and delivers nothing. */
  function* answerStopped() {
    const { worker, command, adapter } = yield* askFromWorker();

    const request = firstRequest(yield* adapter.list);

    yield* stopWorker(command, worker.identities, randomUUID());

    yield* awaitEnd(worker);

    expectNativeList(yield* adapter.list, {
      requests: [],
      hostOnly: 0,
    });

    const late = textAnswer(request, chosenColour);

    expectRefusedReply(yield* Effect.flip(adapter.reply(late)), "UnknownOutcome");

    expectGone(yield* adapter.find(late));

    // A question that Orca no longer held unread would be `unknown` here, not `gone`.
    expectGone(
      yield* adapter.find({
        request,
      }),
    );
  },
);

/** Let the test cut the requests that the host sends to its service, and restore them. */
function switchedTransport(service: Service) {
  const send = service.options.fetch ?? fetch;

  let isCut = false;

  /** Send a request, unless the transport is cut. */
  async function transport(...request: Parameters<typeof fetch>) {
    if (isCut) {
      throw new TypeError("The host transport is down");
    }

    return send(...request);
  }

  return {
    service: {
      ...service,
      options: {
        ...service.options,
        fetch: transport,
      },
    },

    /** Fail every further request. */
    cut() {
      isCut = true;
    },

    /** Send requests again. */
    restore() {
      isCut = false;
    },
  };
}

/** Read the only decision of a view with all its fields. */
const wholeDecision = S.decodeUnknownSync(
  S.Struct({
    /** Require exactly one decision. */
    decisions: S.Tuple([S.Record(S.String, S.Unknown)]),
  }),
);

/** Describe the saved decision of a view while the host of the run cannot be asked. */
function savedView(shown: unknown) {
  const [decision] = wholeDecision(shown).decisions;

  return {
    decisions: [
      {
        ...decision,
        canAnswer: false,
      },
    ],
    route: "host-only",
    missing: ["decisions"],
  };
}

/** The run keeps its ticket, execution and operation. */
function expectSameRun(observed: unknown, expected: unknown) {
  expect(observed).toStrictEqual(expected);
}

/**
 * Cut the host from its service while a question waits, and answer it after the host is back. Both
 * clients keep the saved decision, and the refused reply of the plugin leaves no claim.
 */
const answerAfterAbsence = Effect.fn(
  /** Both clients keep one decision, and the model gets one answer. */
  function* answerAfterReturn(service: Service, model: ReturnType<typeof toolModel>) {
    const link = switchedTransport(service);

    const env = yield* setup(link.service, "external", initial.plan, decisionWindow);

    const pending = yield* startPromptedRun(env, link.service);

    const command = yield* connect("Orca", env.tree.root, env.tree.path, env.operator);

    const plugin = yield* connect("OpenCode", env.tree.root, env.tree.path, env.operator);

    const shown = yield* command.pending.pipe(Effect.repeat(untilListed));

    expectView(shown, expectedQuestion());

    expectSameView(yield* plugin.pending, shown);

    const before = yield* readGuided(env.guided, pending.observe);

    const [decision] = oneDecision(shown).decisions;

    const reply: Reply = {
      kind: "answer",
      values: {
        q0: chosenColour,
      },
    };

    link.cut();

    expectSameView(yield* command.pending, savedView(shown));

    expectSameView(yield* plugin.pending, savedView(shown));

    expectReply(yield* plugin.answerDecision(decision, "REQUEST-colour", reply), {
      error: "unsupported",
    });

    expectServiceCount(service.calls(), 1);

    link.restore();

    expectSameView(yield* command.pending, shown);

    // Another request ID would be refused if the plugin had left a claim.
    expectAnswerReceipt(
      yield* command.answerDecision(decision, "REQUEST-terminal", reply),
      receiptOf(decision.decisionId, "REQUEST-terminal", reply),
    );

    yield* completedSession(env.guided, yield* readGuided(env.guided, pending.observe));

    expectChosenAlone(model.latestResults());

    expectServiceCount(service.calls(), 2);

    expectSameRun(yield* readGuided(env.guided, pending.observe), before);
  },
);

/** Let the worker escalate, and reply with the word of an approval as its coordinator. */
const replyToEscalation = Effect.fn(
  /** Both messages go through the command line of the worker's own Orca. */
  function* escalateAndReply({ supervisor, worker }: Supervised) {
    const message = yield* worker.escalate("The task is blocked until the plan is approved.");

    yield* supervisor.reply(message, "approved");
  },
);

/** Reply to an escalation while the plan waits for its approval, and again after its use. */
const escalateAroundApproval = Effect.fn(
  /** Only the approval in Tessera lets the run send its prompt. */
  function* keepApprovalApart(service: Service) {
    const supervised = yield* superviseWorker("Report that you are blocked.");

    const env = yield* setup(service, "external");

    const view = yield* begin(env, "Orca");

    const waiting = yield* tesseraState(env, view.ticket);

    yield* replyToEscalation(supervised);

    expectSameTesseraState(yield* tesseraState(env, view.ticket), waiting);

    expectServiceCount(service.prompts(), 0);

    expectNativeList(yield* supervised.adapter.list, {
      requests: [],
      hostOnly: 0,
    });

    const ready = yield* approveRun(env, "Orca", firstRun, view.ticket);

    const pending = yield* dispatch(env, ready, service);

    expectServiceCount(service.prompts(), 1);

    const used = yield* tesseraState(env, pending.observe);

    yield* replyToEscalation(supervised);

    expectSameTesseraState(yield* tesseraState(env, pending.observe), used);

    expectServiceCount(service.prompts(), 1);
  },
);

postgresSuite(
  "pending decisions of both clients",
  /** What one client shows, the other one answers, and the native session goes on. */
  function answerNativeRequests({ database }) {
    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "answer in the terminal what the plugin showed",
      /** The command line answers the decision that the plugin listed. */
      async function answerInTerminal() {
        const model = toolModel(questionCall, configureModel);

        await fixture(
          /** Show in the plugin and answer in an Orca terminal. */
          async function showInPlugin(service) {
            await database().runPromise(
              Effect.scoped(answerAcrossClients(service, model, "OpenCode", "Orca")),
            );
          },
          model.scenario,
        );
      },
      180000,
    );

    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "answer in the plugin what the terminal showed",
      /** The plugin answers the decision that the command line listed. */
      async function answerInPlugin() {
        const model = toolModel(questionCall, configureModel);

        await fixture(
          /** Show in an Orca terminal and answer in the plugin. */
          async function showInTerminal(service) {
            await database().runPromise(
              Effect.scoped(answerAcrossClients(service, model, "Orca", "OpenCode")),
            );
          },
          model.scenario,
        );
      },
      180000,
    );

    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "take a further prompt that names an option for no answer",
      /** The question waits on, and the terminal answers it. */
      async function promptWhileWaiting() {
        const model = toolModel(questionCall, configureModel);

        await fixture(
          /** Prompt the waiting session through a third client. */
          async function promptFromThird(service) {
            await database().runPromise(Effect.scoped(answerAfterFurtherPrompt(service, model)));
          },
          model.scenario,
        );
      },
      180000,
    );

    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "let a command run once and approve nothing in Tessera",
      /** A permission for one call is no approval and no saved grant. */
      async function allowOnce() {
        const model = toolModel(shellCall, askForShell);

        await fixture(
          /** Allow the command from an Orca terminal. */
          async function allowCommand(service) {
            await database().runPromise(
              Effect.scoped(decideShellCommand(service, "once", ["line"])),
            );
          },
          model.scenario,
        );
      },
      180000,
    );

    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "run no command after a rejection and approve nothing in Tessera",
      /** A rejection from the terminal keeps the command from running. */
      async function rejectCommand() {
        const model = toolModel(shellCall, askForShell);

        await fixture(
          /** Reject the command from an Orca terminal. */
          async function refuseCommand(service) {
            await database().runPromise(Effect.scoped(decideShellCommand(service, "reject", [])));
          },
          model.scenario,
        );
      },
      180000,
    );

    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "answer a worker of Orca once",
      /** Only an offered option reaches the worker, and only the first one. */
      async function answerWorker() {
        await database().runPromise(Effect.scoped(answerWorkerOnce()));
      },
      180000,
    );

    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "offer nothing for a stopped worker",
      /** A question of a stopped worker is neither listed nor answered. */
      async function offerNothing() {
        await database().runPromise(Effect.scoped(answerStoppedWorker()));
      },
      180000,
    );

    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "keep the question while the host is away",
      /** The same decision is answered once after the host is back. */
      async function keepQuestion() {
        const model = toolModel(questionCall, configureModel);

        await fixture(
          /** Ask in a run and lose the host before the answer. */
          async function loseHost(service) {
            await database().runPromise(Effect.scoped(answerAfterAbsence(service, model)));
          },
          model.scenario,
        );
      },
      180000,
    );

    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "take an escalation of a worker and the reply to it for no approval",
      /** The word of a coordinator neither grants nor consumes an approval of Tessera. */
      async function replyIsNoApproval() {
        await fixture(
          /** Escalate beside a run whose plan needs its approval. */
          async function escalateBesideRun(service) {
            await database().runPromise(Effect.scoped(escalateAroundApproval(service)));
          },
        );
      },
      180000,
    );
  },
);

/** Receive a successful answer that names a new terminal of Orca. */
const openedTerminal = S.Struct({
  /** Orca sets this to true only for a successful command. */
  ok: S.Literal(true),

  /** Receive the outcome of the creation. */
  result: S.Struct({
    /** Receive the new terminal. */
    terminal: S.Struct({
      /** Receive the handle that closes the terminal later. */
      handle: S.NonEmptyString,
    }),
  }),
});

/** Receive the confirmation of a command whose result the test does not read. */
const confirmed = S.Struct({
  /** Orca sets this to true only for a successful command. */
  ok: S.Literal(true),
});

/** Keep a temporary delivery repository with its checked lease for the lifetime of the scope. */
function openCheckedDelivery() {
  /** Register the removal first, so that everything started later stops before it. */
  function* prepareDelivery() {
    const root = yield* Effect.acquireRelease(
      Effect.sync(temporaryRoot),

      /** Remove the repository together with its leased worktree. */
      function removeDelivery(path) {
        return Effect.sync(
          /** Delete the temporary directory. */
          function removeDirectory() {
            rmSync(path, {
              recursive: true,
              force: true,
            });
          },
        );
      },
    );

    const context = yield* Effect.promise(
      /** Commit, lease, check and approve the work. */
      function buildDelivery() {
        return deliveryFixture(root);
      },
    );

    return {
      root,
      context,
    };
  }

  return Effect.gen(prepareDelivery);
}

/** Open an Orca terminal in a checkout and wait until its shell has run one line there. */
function runInCheckout(runtime: Runtime, checkout: string, line: string) {
  const marker = join(runtime.home, "line-ran");

  // The shell stays, so that the terminal is still open when the scope closes it.
  const script = line + " && printf ready > " + quote(marker) + "; exec /bin/sh";

  /** Tell whether the shell has not yet finished the line. */
  function isUnfinished(finished: boolean) {
    return !finished;
  }

  /** Create the terminal, close it with the scope and wait for the marker. */
  function* openShell() {
    yield* Effect.acquireRelease(
      runtime.command(
        openedTerminal,
        "terminal",
        "create",
        "--worktree",
        "path:" + checkout,
        "--command",
        script,
      ),

      /** Close the terminal by its handle. */
      function closeShell({ result }) {
        return runtime
          .command(confirmed, "terminal", "close", "--terminal", result.terminal.handle)
          .pipe(Effect.orDie);
      },
    );

    const finished = yield* Effect.sync(
      /** Look for the file that the shell writes after the line. */
      function findMarker() {
        return existsSync(marker);
      },
    ).pipe(
      Effect.repeat({
        while: isUnfinished,
        times: 100,
        schedule: Schedule.spaced(100),
      }),
    );

    expectFinishedLine(finished);
  }

  return Effect.gen(openShell);
}

/** The shell of the terminal ran the whole line. */
function expectFinishedLine(observed: boolean) {
  expect(observed).toBe(true);
}

/** Receive the notes that Orca saved about a worktree, if they claim an approval. */
const annotatedWorktree = S.Struct({
  /** Orca sets this to true only for a successful command. */
  ok: S.Literal(true),

  /** Receive the outcome of the change. */
  result: S.Struct({
    /** Receive the changed worktree. */
    worktree: S.Struct({
      /** Receive the comment that a user sees beside the worktree. */
      comment: S.Literal("Checked and approved"),

      /** Receive the column of the worktree on the board. */
      workspaceStatus: S.Literal("completed"),
    }),
  }),
});

/** Claim in the notes of Orca that somebody checked and approved the checkout. */
function annotateCheckout(runtime: Runtime, checkout: string) {
  return runtime.command(
    annotatedWorktree,
    "worktree",
    "set",
    "--worktree",
    "path:" + checkout,
    "--comment",
    "Checked and approved",
    "--workspace-status",
    "completed",
  );
}

/** Let an Orca terminal run one line in the checked checkout and deliver the work afterwards. */
function deliverAfterTerminal(line: string) {
  /** Read the receipt, the target branch and the leased file after the delivery. */
  function* deliverChecked() {
    const { root, context } = yield* openCheckedDelivery();

    const { project, request, grant, verified } = context;

    const runtime = yield* orca(root);

    yield* runInCheckout(runtime, verified.lease.path, line);

    // The notes are the same with and without an edit, so only the content can decide.
    yield* annotateCheckout(runtime, verified.lease.path);

    const receipt = yield* integrate(
      project,
      request,
      /** Return the grant of the fixture for both phases of the delivery. */
      function supplyGrant() {
        return Effect.succeed(grant);
      },
      verified,
    );

    return {
      context,
      observed: {
        receipt,
        target: repositoryGit(root, "rev-parse", "delivery"),
        head: repositoryGit(verified.lease.path, "rev-parse", "HEAD"),
        source: readFileSync(join(verified.lease.path, "source"), "utf8"),
      },
    };
  }

  return Effect.gen(deliverChecked);
}

/** The delivery, the target branch and the leased checkout are exactly these. */
function expectDelivery(observed: unknown, expected: unknown) {
  expect(observed).toStrictEqual(expected);
}

/** An edit from a terminal of Orca after the checkpoint blocks the delivery and stays. */
function blockEditedCheckout() {
  /** HEAD stays at the checked commit, so only the content differs. */
  function* judgeEdit() {
    const { context, observed } = yield* deliverAfterTerminal("printf 'edited in Orca' > source");

    const { base, revision, grant } = context;

    expectDelivery(observed, {
      receipt: {
        status: "blocked",
        reason: "Changed",
        observed: base,
        operationId: grant.decision.operationId,
      },
      target: base,
      head: revision,
      source: "edited in Orca",
    });
  }

  return Effect.gen(judgeEdit);
}

/** A terminal of Orca that only reads the checkout leaves the delivery possible. */
function deliverReadCheckout() {
  /** The control differs from the edit only in the line of the terminal. */
  function* judgeRead() {
    const { context, observed } = yield* deliverAfterTerminal("cat source");

    const { revision, grant } = context;

    expectDelivery(observed, {
      receipt: {
        status: "integrated",
        revision,
        observed: revision,
        operationId: grant.decision.operationId,
      },
      target: revision,
      head: revision,
      source: "verified",
    });
  }

  return Effect.gen(judgeRead);
}

test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
  "block the delivery of a checkout that an Orca terminal edited",
  /** The lock of the lease excludes no editor, so the content is compared before the delivery. */
  async function refuseEditedDelivery() {
    await Effect.runPromise(Effect.scoped(blockEditedCheckout()));
  },
  120000,
);

test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
  "deliver a checkout that an Orca terminal only read",
  /** The same setup passes without the edit. */
  async function acceptReadDelivery() {
    await Effect.runPromise(Effect.scoped(deliverReadCheckout()));
  },
  120000,
);

/** Run one command of a temporary Orca and decode its successful answer. */
function askOrca<A>(command: OrcaCommand, schema: S.ConstraintDecoder<A>, ...args: string[]) {
  /** Require exit code 0, because a failed command can still write a whole answer. */
  function* readAnswer() {
    const { exitCode, stdout } = yield* command([...args, "--json"]);

    if (exitCode !== 0) {
      return yield* Effect.die(Error("Orca " + args.slice(0, 2).join(" ") + " failed"));
    }

    return S.decodeUnknownSync(schema)(JSON.parse(stdout));
  }

  return Effect.gen(readAnswer);
}

const paneTitle = "tessera-worker";

/** Close the pane of a worker and open a new terminal with the same title in its worktree. */
function replacePane({ root, command }: Supervision, worker: ControlledWorker) {
  const { terminal } = worker.identities;

  /** Name the pane first, so that both terminals carry a known title. */
  function* swapTerminals() {
    yield* askOrca(
      command,
      confirmed,
      "terminal",
      "rename",
      "--terminal",
      terminal,
      "--title",
      paneTitle,
    );

    yield* askOrca(command, confirmed, "terminal", "close", "--terminal", terminal);

    yield* awaitEnd(worker);

    const { result } = yield* Effect.acquireRelease(
      askOrca(
        command,
        openedTerminal,
        "terminal",
        "create",
        "--worktree",
        "path:" + root,
        "--title",
        paneTitle,
        "--command",
        "/bin/sh",
      ),

      /** Close the replacement by its handle. */
      function closeReplacement({ result }) {
        return askOrca(
          command,
          confirmed,
          "terminal",
          "close",
          "--terminal",
          result.terminal.handle,
        ).pipe(Effect.orDie);
      },
    );

    return result.terminal.handle;
  }

  return Effect.gen(swapTerminals);
}

/** Let a second worker succeed and offer it to the attempt in place of the enrolled one. */
function offerSecondWorker({ supervisor, command }: Supervision) {
  /** Return what the attempt answers and what Orca says about the second worker. */
  function* reportSecondWorker() {
    const second = yield* supervisor.startWorker("Take over the task.");

    const store = yield* buildStore();

    const enrollment = yield* store.enroll(workerTarget, workerUnit(second.identities, "check"), 1);

    yield* second.report("succeeded");

    const facts = yield* observeWorker(command, second.identities);

    return {
      enrollment,
      outcome: facts.outcome,
      record: yield* store.record(workerTarget, facts),
    };
  }

  return Effect.gen(reportSecondWorker);
}

/** Lose the pane of the enrolled worker and offer a second dispatch for the same attempt. */
function losePane() {
  /** Only what Orca proves about the enrolled worker ends the attempt, and never as a success. */
  function* judgeLostPane() {
    const supervision = yield* superviseWork();

    const worker = yield* supervision.supervisor.startWorker("Wait for a client.");

    yield* enrollWorker(worker);

    yield* observeAndRecord(supervision, worker);

    const replacement = yield* replacePane(supervision, worker);

    const second = yield* offerSecondWorker(supervision);

    // Tessera has not asked about the enrolled worker since its pane was closed.
    const releasedEarly = releasesLease(yield* judgeAttempt());

    const end = yield* observeAndRecord(supervision, worker);

    expectPaneOutcome(
      {
        sameTerminal: replacement === worker.identities.terminal,
        second,
        releasedEarly,
        end,
        decision: yield* judgeAttempt(),
      },
      {
        sameTerminal: false,
        second: {
          enrollment: "refused",
          outcome: "succeeded",
          record: "unassociated",
        },
        releasedEarly: false,
        end: {
          key: worker.identities.dispatchId,
          outcome: "failed",
          process: "exited",
          // Nobody asked Orca to release the closed terminal. The proven exit is what counts.
          release: "held",
        },
        decision: {
          decision: "advance",
          result: "failed",
          check: "inconclusive",
        },
      },
    );
  }

  return Effect.gen(judgeLostPane);
}

/** The attempt judged the worker, a second dispatch and its lease exactly so. */
function expectPaneOutcome(observed: unknown, expected: unknown) {
  expect(observed).toStrictEqual(expected);
}

/** Let the enrolled worker keep its pane, report its end and be released. */
function keepPane() {
  /** The same attempt accepts the report and gives up the lease. */
  function* judgeKeptPane() {
    const supervision = yield* superviseWork();

    const worker = yield* supervision.supervisor.startWorker("Finish the task.");

    yield* enrollWorker(worker);

    yield* observeAndRecord(supervision, worker);

    yield* worker.report("succeeded");

    const { outcome } = yield* observeAndRecord(supervision, worker);

    yield* releaseAndRecord(supervision, worker);

    yield* awaitEnd(worker);

    expectPaneOutcome(
      {
        outcome,
        releasesLease: releasesLease(yield* judgeAttempt()),
      },
      {
        outcome: "succeeded",
        releasesLease: true,
      },
    );
  }

  return Effect.gen(judgeKeptPane);
}

postgresSuite(
  "lost pane of an Orca worker",
  /** A terminal with the same title is no continuation of the enrolled dispatch. */
  function observeLostPane({ database }) {
    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "keep the lease after a replaced pane until the end of the worker is proven",
      /** Neither a new terminal nor a second dispatch takes the place of the worker. */
      async function refuseReplacedPane() {
        await database().runPromise(Effect.scoped(losePane()));
      },
      180000,
    );

    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "accept the report of a worker that keeps its pane",
      /** The same setup succeeds and releases the lease. */
      async function acceptKeptPane() {
        await database().runPromise(Effect.scoped(keepPane()));
      },
      180000,
    );
  },
);

/** Receive a successful answer about a new automation. */
const createdAutomation = S.Struct({
  /** Orca sets this to true only for a successful command. */
  ok: S.Literal(true),

  /** Receive the outcome of the creation. */
  result: S.Struct({
    /** Receive the new automation. */
    automation: S.Struct({
      /** Identify the automation for its runs and its removal. */
      id: S.NonEmptyString,
    }),
  }),
});

/** Receive one run of an automation. Further fields pass, because Orca adds some. */
const automationRun = S.Struct({
  /** Receive what became of the run. */
  status: S.String,

  /** Receive what started the run. */
  trigger: S.String,

  /** Receive why a run was skipped. */
  error: S.optionalKey(S.NullOr(S.String)),

  /** Receive the terminal session of the run, if it got one. */
  terminalSessionId: S.optionalKey(S.NullOr(S.String)),

  /** Receive the pane of the run, if it got one. */
  terminalPaneKey: S.optionalKey(S.NullOr(S.String)),
});

/** Receive the runs of one automation. */
const listedRuns = S.Struct({
  /** Orca sets this to true only for a successful command. */
  ok: S.Literal(true),

  /** Receive the outcome of the listing. */
  result: S.Struct({
    /** Receive the runs in the order of Orca. */
    runs: S.Array(automationRun),
  }),
});

/** Keep the parts of a run that do not differ between two executions of the test. */
function summarizeRun(run: typeof automationRun.Type | undefined) {
  if (run === undefined) {
    return undefined;
  }

  return {
    status: run.status,
    trigger: run.trigger,
    error: run.error ?? null,
  };
}

/** Tell whether a run has a terminal session or a pane. */
function hasTerminal(run: typeof automationRun.Type | undefined) {
  return Boolean(run?.terminalSessionId || run?.terminalPaneKey);
}

/** Schedule the stand-in agent every minute, behind a precheck that needs the gate file. */
function scheduleBehindGate(command: OrcaCommand, root: string, gate: string) {
  return Effect.acquireRelease(
    askOrca(
      command,
      createdAutomation,
      "automations",
      "create",
      "--name",
      "tessera-schedule",
      "--trigger",
      "* * * * *",
      "--prompt",
      "Wait for a client.",
      "--provider",
      "copilot",
      "--workspace",
      "path:" + root,
      "--reuse-session",
      "--precheck",
      "test -f " + quote(gate) + " || exit 3",
    ),

    /** Remove the schedule before its Orca stops. */
    function removeSchedule({ result }) {
      return askOrca(
        command,
        confirmed,
        "automations",
        "remove",
        "--id",
        result.automation.id,
      ).pipe(Effect.orDie);
    },
  );
}

/** List the runs of an automation until one has the status, for 150 seconds at most. */
function awaitRunWith(command: OrcaCommand, id: string, status: string) {
  /** Tell whether a run has the awaited status. */
  function hasStatus(run: typeof automationRun.Type) {
    return run.status === status;
  }

  /** Tell whether the list still lacks such a run. */
  function lacksStatus({ result }: typeof listedRuns.Type) {
    return !result.runs.some(hasStatus);
  }

  /** Select the run and keep the whole list. */
  function selectRun({ result }: typeof listedRuns.Type) {
    return {
      run: result.runs.find(hasStatus),
      runs: result.runs,
    };
  }

  return askOrca(command, listedRuns, "automations", "runs", "--id", id).pipe(
    Effect.repeat({
      while: lacksStatus,
      times: 75,
      schedule: Schedule.spaced(2000),
    }),
    Effect.map(selectRun),
  );
}

/** Read every file of the project state, which holds the leases. */
function readStateFiles(state: string) {
  const entries = readdirSync(state, {
    withFileTypes: true,
  });

  /** Tell whether an entry is a regular file. */
  function isFile(entry: (typeof entries)[number]) {
    return entry.isFile();
  }

  /** Pair the name of a file with its content. */
  function readEntry({ name }: (typeof entries)[number]) {
    return [name, readFileSync(join(state, name), "utf8")];
  }

  return entries.filter(isFile).map(readEntry).toSorted();
}

/** Read the runs, work, submissions and leases that Tessera holds. */
function tesseraRecords(state: string) {
  /** Read each table whole, so that a new or changed row shows. */
  function* readRecords() {
    const sql = yield* SqlClient.SqlClient;

    return {
      runs: yield* sql`select * from tessera_runs`,
      executions: yield* sql`select * from tessera_executions`,
      work: yield* sql`select * from tessera_work`,
      submissions: yield* sql`select * from tessera_opencode`,
      operations: yield* sql`select * from tessera_host_operations`,
      outbox: yield* sql`select * from tessera_outbox`,
      leases: readStateFiles(state),
    };
  }

  return Effect.gen(readRecords);
}

/** The schedule was refused, then busy, and started one agent without touching Tessera. */
function expectScheduleOutcome(observed: unknown, expected: unknown) {
  expect(observed).toStrictEqual(expected);
}

/** Let a schedule of Orca run beside a leased checkout of Tessera. */
function runScheduleBesideLease() {
  /** A closed gate starts nothing. An open one starts one agent, which the next run finds busy. */
  function* judgeSchedule() {
    yield* migrate;

    yield* migrateOperations;

    yield* startExecution(initial.command, allowTestStart);

    const { context } = yield* openCheckedDelivery();

    const { project } = context;

    const supervisor = yield* supervisedOrca(project.root);

    const command = orcaCommand(supervisor.installation);

    const { state } = yield* provision(project, project.root);

    const before = yield* tesseraRecords(state);

    const gate = join(supervisor.installation.home, "gate");

    const { result } = yield* scheduleBehindGate(command, project.root, gate);

    const { id } = result.automation;

    const refused = yield* awaitRunWith(command, id, "skipped_precheck");

    const launchesWhileRefused = supervisor.launches();

    writeFileSync(gate, "");

    const busy = yield* awaitRunWith(command, id, "skipped_unavailable");

    expectScheduleOutcome(
      {
        refused: summarizeRun(refused.run),
        refusedHasTerminal: hasTerminal(refused.run),
        launchesWhileRefused,
        busy: summarizeRun(busy.run),
        launches: supervisor.launches(),
        records: yield* tesseraRecords(state),
      },
      {
        refused: {
          status: "skipped_precheck",
          trigger: "scheduled",
          error: "Precheck exited with code 3.",
        },
        refusedHasTerminal: false,
        launchesWhileRefused: 0,
        busy: {
          status: "skipped_unavailable",
          trigger: "scheduled",
          error: "Session busy",
        },
        launches: 1,
        records: before,
      },
    );
  }

  return Effect.gen(judgeSchedule);
}

postgresSuite(
  "schedule of Orca beside Tessera",
  /** A run of a schedule is no run, lease or submission of Tessera. */
  function observeSchedule({ database }) {
    test.runIf(Boolean(process.env.TESSERA_TEST_ORCA))(
      "leave the records of Tessera as they are while a schedule skips and starts",
      /** The schedule fires at full minutes, so the case takes up to four of them. */
      async function keepRecords() {
        await database().runPromise(Effect.scoped(runScheduleBesideLease()));
      },
      360000,
    );
  },
);
