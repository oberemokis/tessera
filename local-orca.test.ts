import { fixtureGit } from "./workspace/git-fixture.ts";
import { basename, dirname, join } from "node:path";
import { Effect, Schema as S, Struct } from "effect";
import { SqlClient, type SqlConnection } from "effect/sql";
import { expect, test } from "vitest";
import type { Connection } from "./api/cli-fixture.ts";
import { openCode } from "./api/opencode-fixture.ts";
import { Plan, Receipt } from "./api/operations.ts";
import { orca, orcaTerminal } from "./api/orca-fixture.ts";
import type { Ticket } from "./core/guided.ts";
import {
  approverClient,
  operatorClient,
  completedSession,
  launch,
  repository,
} from "./guided-fixture.ts";
import { readGuided, stepGuided } from "./guided.ts";
import { initial, listen, owner, start } from "./local-api-fixture.ts";
import { migrateOperations } from "./runtime/operations.ts";
import { expectServiceCount } from "./runtime/service-assertions.ts";
import { fixture } from "./runtime/service-fixture.ts";
import { migrate } from "./state/migrations.ts";
import { setReader, storeArtifact, type Reference } from "./state/postgres-artifacts.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";
import { migrateGuided } from "./state/postgres-guided.ts";

/** The fixture supplies a service for tracking requests and controlling completion. */
type Service = Parameters<Parameters<typeof fixture>[0]>[0];

/** Callers choose between Orca terminal commands and OpenCode client requests. */
type App =
  /** Orca routes the actor's requests through the terminal. */
  | "Orca"
  /** OpenCode scopes client requests to the project and actor. */
  | "OpenCode";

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

/** Migrate storage and prepare the checkout, evidence, and operator and approver servers. */
const setup = Effect.fn(function* (service: Service, ownership: Ownership) {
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
    },
  });

  let allowed = true;
  let current = proposed;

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
      return operatorClient(service.options);
    },
  );

  const lead = yield* Effect.promise(
    /** Create the approver's guided client using the fixture's service options. */
    function openApproverClient() {
      return approverClient(service.options);
    },
  );

  const binding = {
    ...owner,
    /** Report whether the shared access setting currently permits requests. */
    allow: () => allowed,
    prepare,
  };

  const operator = yield* listen({
    ...binding,
    guided,
  });

  const approver = yield* listen({
    ...binding,
    guided: lead,
    actorId: initial.approverId,
  });

  return {
    tree,
    reference,
    guided,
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

const execution = [...project, "--run", target.runId, "--execution", target.executionId];

const profile = ["--task", selection.taskId, "--profile", selection.profile];

/** Build execution arguments with the actor, request ID, ticket cursor, and digest. */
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

/** Prepare Orca terminal commands for an actor at the supplied checkout path. */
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

    /** Request project evidence through Orca using its owner ID and digest. */
    evidence: ({ ownerId, digest }: Reference) =>
      call(server, ["evidence", ...project, "--owner", ownerId, "--digest", digest]),

    /** Request plan approval through Orca using the ticket and request ID. */
    decide: (ticket: Ticket, id: string) =>
      call(server, ["decide", ...change(ticket, actorId, id), "--action", "approve"]),

    /** Request a pause or resume using the ticket and an action-specific request ID. */
    control: (
      action:
        /** The operator asks Orca to pause the current execution. */
        | "pause"
        /** The operator asks Orca to resume the paused execution. */
        | "resume",
      ticket: Ticket,
    ) => call(server, [action, ...change(ticket, actorId, "REQUEST-" + action)]),
  };
});

/** Connect the actor through Orca or OpenCode at the selected workspace path. */
const connect = Effect.fn(function* (app: App, root: string, path: string, actor: Actor) {
  if (app === "Orca") {
    return yield* terminal(root, path, actor);
  }

  const scope = {
    projectId: owner.projectId,
    actorId: actor.actorId,
  };

  const { call } = yield* openCode(actor.server, scope, path);

  return {
    profile: call("profile", selection),
    begin: call("start", {
      ...target,
      ...selection,
      requestId: start.requestId,
    }),
    plan: call("plan", target),
    status: call("attach", target),

    /** Request evidence from OpenCode using the supplied artifact reference. */
    evidence: (ref: Reference) => call("evidence", ref),

    /** Submit approval through OpenCode with the ticket digest, expected version, and request ID. */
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

/** Start the guided execution, verify its settings and evidence, and return the plan. */
const begin = Effect.fn(function* (env: Scenario, app: App) {
  const { tree, operator, reference } = env;

  const first = yield* connect(app, tree.root, tree.path, operator);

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
const dispatch = Effect.fn(function* (env: Scenario, ready: Ticket, service: Service) {
  const { guided } = env;

  const open = yield* stepGuided(guided, ready);

  const send = yield* stepGuided(guided, open);

  const observe = yield* stepGuided(guided, send);

  yield* Effect.promise(service.waitForRequest);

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

  expectObservationStatus(reconnected, app === "Orca" ? status : attachmentStatus(status));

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
) {
  const { observe, work } = pending;

  const view = {
    ...review,
    ticket: observe,
    pendingDecision: null,
  };

  const initial = yield* operation;

  expectSingleSubmittedOperation(initial, submittedOperation(work));

  for (const app of apps) {
    // Close the client before replay: a surviving connection could mask lost durable state.
    yield* Effect.scoped(visitPendingExecution(env, app, work.lease.path, view));

    yield* verifyPendingReplay(env, pending);

    const record = yield* operation;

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

postgresSuite(
  "Orca client handoff",
  /** Orca and OpenCode share one dispatch across handoffs for both worktree ownership modes. */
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
    }
  },
);
