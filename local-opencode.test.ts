import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { Effect, Schedule, type Scope, Struct } from "effect";
import { SqlClient, type SqlConnection } from "effect/sql";
import { expect, test } from "vitest";
import { type Connection, interruptedConnection, terminal } from "./api/cli-fixture.ts";
import { openCode } from "./api/opencode-fixture.ts";
import type { Receipt } from "./api/operations.ts";
import type { Reply } from "./core/decision.ts";
import type { Ticket } from "./core/guided.ts";
import {
  control,
  initial,
  listen,
  owner,
  approverSession,
  sessionGrant,
  setup,
  start,
} from "./local-api-fixture.ts";
import {
  askColour,
  blue,
  colourQuestion,
  key,
  openWorld,
  pendingOf,
  receiptOf,
  red,
  type Seen,
  storedStates,
} from "./local-decisions-fixture.ts";
import { listPending } from "./local-decisions.ts";
import type { SentReply } from "./runtime/decisions.ts";
import type { Options } from "./runtime/opencode.ts";
import { type ModelCall, recoveryFixture, type Scenario } from "./runtime/service-fixture.ts";
import { storeArtifact } from "./state/postgres-artifacts.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";
import { checkpoint } from "./workspace/checkpoint.ts";
import { fixture as deliveryRepository, temporaryRoot } from "./workspace/delivery-fixture.ts";
import { integrate, type VerifiedWork } from "./workspace/delivery.ts";
import { git } from "./workspace/git-root.ts";

const selection = {
  taskId: start.taskId,
  profile: "guided",
};

const target = Struct.pick(start, ["runId", "executionId"]);

const begin = {
  ...selection,
  ...target,
  requestId: start.requestId,
};

const after = "PROJECT-a:RUN-guided:2";

/** List project, actor, and request IDs for every recorded client command. */
const receipts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select project_id, actor_id, request_id from tessera_client_commands`;
});

/** List the project ID for each stored intent. */
const intents = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select project_id from tessera_intents`;
});

/** Verify profile lookup and binary evidence retrieval, then confirm rotation blocks profile access. */
const verifySelection = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);

  const plugin = yield* openCode(
    {
      ...server,
      socket: server.path,
    },
    owner,
  );

  /** The guided profile uses tracked checks and standard sequential orchestration with a two-attempt limit. */
  function expectGuidedProfileSettings(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  expectGuidedProfileSettings(yield* plugin.call("profile", selection), {
    profile: "guided",
    checks: ["tracked"],
    orchestrator: {
      use: "standard:orchestrator/sequential",
      maxAttempts: 2,
    },
  });

  const unknown = {
    ...selection,
    profile: "unknown",
  };

  /** The plugin reports an unknown profile as missing. */
  function expectMissingProfile(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectMissingProfile(yield* plugin.call("profile", unknown), {
    error: "missing",
  });

  const { digest, ownerId } = yield* storeArtifact(owner, Uint8Array.of(0, 1, 255, 128), 60);

  /** Evidence retrieval returns the original digest, owner ID, and Base64-encoded bytes. */
  function expectEncodedOwnerEvidence(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectEncodedOwnerEvidence(
    yield* plugin.call("evidence", {
      digest,
      ownerId,
    }),
    {
      digest,
      ownerId,
      base64: "AAH/gA==",
    },
  );

  /** The plugin's load log contains at least one dot and nothing else. */
  function expectDotOnlyLoadLog(observed: string, expected: RegExp) {
    expect(observed).toMatch(expected);
  }

  expectDotOnlyLoadLog(plugin.loads(), /^\.+$/u);

  yield* server.rotate();

  /** The plugin reports unauthorized profile access after server rotation. */
  function expectUnauthorizedProfileAfterRotation(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectUnauthorizedProfileAfterRotation(yield* plugin.call("profile", selection), {
    error: "unauthorized",
  });

  /** The plugin reports no exposure after server rotation. */
  function expectNoExposureAfterRotation(observed: boolean, expected: boolean) {
    expect(observed).toBe(expected);
  }

  expectNoExposureAfterRotation(yield* plugin.exposed, false);
});

/** Verify that starts reject malformed inputs, caller overrides, attachments, and foreign workspaces. */
const verifyBinding = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);

  const plugin = yield* openCode(server, owner);

  for (const input of [
    "{",
    " ".repeat(65536) + JSON.stringify(begin),
    target,
    {
      ...begin,
      actorId: initial.approverId,
    },
    {
      ...begin,
      projectId: "PROJECT-other",
    },
    {
      ...begin,
      expectedVersion: 0,
    },
    {
      ...begin,
      requestId: null,
    },
  ]) {
    /** The plugin rejects malformed, oversized, incomplete, or caller-overridden start requests as invalid. */
    function expectInvalidStartInputs(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    expectInvalidStartInputs(yield* plugin.call("start", input), {
      error: "invalid",
    });
  }

  const files = [
    {
      uri: "data:text/plain;base64,QQ==",
    },
  ];

  expectRefusedAttachment(yield* plugin.call("start", begin, files));

  const other = yield* plugin.foreign;

  /** The plugin forbids starting a run from a foreign workspace. */
  function expectForeignWorkspaceDenied(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectForeignWorkspaceDenied(yield* other.call("start", begin), {
    error: "forbidden",
  });

  /** Rejected start attempts leave no recorded command receipts. */
  function expectNoRejectedStartReceipts(
    observed: readonly SqlConnection.Row[],
    expected: readonly [],
  ) {
    expect(observed).toEqual(expected);
  }

  expectNoRejectedStartReceipts(yield* receipts, []);

  /** A valid start returns a receipt carrying the supplied request ID. */
  function expectStartRequestId(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  expectStartRequestId(yield* plugin.call("start", begin), {
    requestId: start.requestId,
  });

  /** The plugin reports no exposure after a valid start. */
  function expectNoExposureAfterStart(observed: boolean, expected: boolean) {
    expect(observed).toBe(expected);
  }

  expectNoExposureAfterStart(yield* plugin.exposed, false);
});

/** Match the exact waiting snapshot that anchors all later resume cursors. */
function waitingAttachment(ticket: Ticket) {
  return {
    status: {
      ticket,
      phase: "waiting",
      evidence: null,
    },
    frame: {
      event: "snapshot",
      id: after,
      data: {
        sequence: 2,
      },
    },
  };
}

/** A fresh session must catch up with the cancellation immediately after the snapshot. */
function cancelledAttachment() {
  return {
    status: {
      phase: "cancelled",
    },
    frame: {
      event: "progress",
      id: "PROJECT-a:RUN-guided:3",
      data: {
        kind: "ExecutionCancelled",
      },
    },
  };
}

/** Keep the same request key while changing one command field. */
function conflictingStart() {
  return {
    ...begin,
    executionId: "EXEC-new",
  };
}

/** Replay and reload must leave just the owner's first command in the ledger. */
function ownerCommand() {
  return {
    actor_id: owner.actorId,
    project_id: owner.projectId,
    request_id: start.requestId,
  };
}

/** Initial attachment returns the ticket, waiting status, no evidence, and snapshot sequence 2. */
function expectWaitingSnapshot(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** Resuming after the snapshot returns a ready event with empty data. */
function expectReadyOnReconnect(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** The plugin rejects a resume cursor from another run as invalid. */
function expectInvalidForeignCursor(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Replaying the same start after reload returns the original receipt. */
function expectOriginalReceiptAfterReload(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The load log gains exactly one dot after reload and replay. */
function expectOneAdditionalLoad(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Before reload, the load log contains at least one dot and nothing else. */
function expectPriorLoadDots(observed: string, expected: RegExp) {
  expect(observed).toMatch(expected);
}

/** Changing the execution ID while reusing the request ID triggers a request error. */
function expectExecutionIdConflict(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Exactly one receipt records the owner's actor ID, project ID, and start request ID. */
function expectSingleOwnerReceipt(observed: readonly SqlConnection.Row[], expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Repeating the start in a fresh session returns the original receipt. */
function expectFreshSessionReceipt(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The fresh session reports cancelled status and an execution cancellation event at sequence 3. */
function expectResumedCancellation(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** The relay reports losing the start receipt. */
function expectLostStartReceipt(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** The recovered receipt matches the receipt from the direct API call. */
function expectRecoveredStartReceipt(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The plugin forbids resuming the run after access revocation. */
function expectAttachmentDeniedAfterRevocation(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The plugin forbids replaying the start after access revocation. */
function expectReplayDeniedAfterRevocation(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The plugin reports no exposure after access revocation. */
function expectNoExposureAfterRevocation(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** A running plugin and its session controls share the original connection binding. */
type Plugin = Effect.Success<ReturnType<typeof openCode>>;

/** Reattach at the saved cursor and reject a cursor from another run. */
const verifyReconnection = Effect.fn(function* (plugin: Plugin, original: typeof Receipt.Type) {
  const snapshot = yield* plugin.call("attach", target);

  expectWaitingSnapshot(snapshot, waitingAttachment(original.ticket));

  const client = plugin.reconnect();

  const ready = yield* client.call("attach", {
    ...target,
    after,
  });

  expectReadyOnReconnect(ready, {
    frame: {
      event: "ready",
      data: {},
    },
  });

  const foreign = yield* client.call("attach", {
    ...target,
    after: "PROJECT-a:RUN-other:2",
  });

  expectInvalidForeignCursor(foreign, {
    error: "invalid",
  });
});

/** Recover the same command after reload, reject a conflict and check the durable ledger. */
const verifyReload = Effect.fn(function* (plugin: Plugin, original: typeof Receipt.Type) {
  const before = plugin.loads();

  yield* plugin.reload;

  const replay = yield* plugin.call("start", begin);

  expectOriginalReceiptAfterReload(replay, original);

  expectOneAdditionalLoad(plugin.loads(), before + ".");

  expectPriorLoadDots(before, /^\.+$/u);

  const conflict = yield* plugin.call("start", conflictingStart());

  expectExecutionIdConflict(conflict, {
    error: "request",
  });

  const stored = yield* receipts;

  expectSingleOwnerReceipt(stored, [ownerCommand()]);
});

/** A new session recovers the first receipt and sees the cancellation after the saved cursor. */
const verifyFreshSession = Effect.fn(function* (plugin: Plugin, original: typeof Receipt.Type) {
  const fresh = yield* plugin.fresh;

  const resumed = yield* fresh.call("start", begin);

  expectFreshSessionReceipt(resumed, original);

  const cancellation = yield* fresh.call("attach", {
    ...target,
    after,
  });

  expectResumedCancellation(cancellation, cancelledAttachment());
});

/** Revocation blocks both progress and receipt replay without exposing protected values. */
const verifyRevokedAccess = Effect.fn(function* (plugin: Plugin) {
  const denied = yield* plugin.call("attach", {
    ...target,
    after,
  });

  expectAttachmentDeniedAfterRevocation(denied, {
    error: "forbidden",
  });

  const refused = yield* plugin.call("start", begin);

  expectReplayDeniedAfterRevocation(refused, {
    error: "forbidden",
  });

  expectNoExposureAfterRevocation(yield* plugin.exposed, false);
});

/** Verify lost receipt recovery, progress resumption, and access denial after revocation. */
const verifyRecovery = Effect.gen(function* () {
  const binding = yield* setup;

  let access = true;

  const api = yield* listen({
    ...binding,
    /** Return the current access flag for local API requests. */
    allow: () => access,
  });

  const relay = yield* interruptedConnection(api.server);

  const plugin = yield* openCode(relay, owner);

  const receipt = yield* plugin.call("start", begin);

  expectLostStartReceipt(relay.lostReceipt(), true);

  const original = yield* api.start({
    payload: {
      ...start,
      profile: selection.profile,
    },
  });

  expectRecoveredStartReceipt(receipt, original);

  yield* verifyReconnection(plugin, original);

  yield* verifyReload(plugin, original);

  yield* api.control({
    payload: control(original.ticket, "cancel"),
  });

  yield* verifyFreshSession(plugin, original);

  access = false;

  yield* verifyRevokedAccess(plugin);
});

/** Build an approval request using the ticket's digest and cursor as expected version. */
function decision(ticket: Ticket) {
  return {
    ...target,
    action: "approve",
    requestId: "REQUEST-decision",
    digest: ticket.digest,
    expectedVersion: ticket.cursor,
  };
}

/** Verify approver permissions, frozen plan access, ticket version enforcement, and approval replay. */
const verifyApproval = Effect.gen(function* () {
  const api = yield* listen(yield* setup);

  const lead = yield* listen(yield* approverSession());

  const { ticket } = yield* api.start({
    payload: start,
  });

  const input = decision(ticket);

  const operator = yield* openCode(api.server, owner);

  /** The operator lacks permission to approve the plan. */
  function expectOperatorApprovalDenied(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectOperatorApprovalDenied(yield* operator.call("decide", input), {
    error: "forbidden",
  });

  const approver = yield* openCode(lead.server, {
    ...owner,
    actorId: initial.approverId,
  });

  /** The approver receives the original ticket and frozen plan. */
  function expectFrozenPlanAndTicket(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  expectFrozenPlanAndTicket(yield* approver.call("plan", target), {
    ticket,
    plan: initial.plan,
  });

  const stale = {
    ...input,
    requestId: "REQUEST-stale",
    expectedVersion: 2,
  };

  /** The approver receives a version error for a stale decision. */
  function expectStaleVersionError(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectStaleVersionError(yield* approver.call("decide", stale), {
    error: "version",
  });

  const accepted = {
    ...ticket,
    cursor: 2,
  };

  const receipt = {
    requestId: input.requestId,
    ticket: accepted,
  };

  /** Approval returns the decision request ID and the ticket advanced to cursor 2. */
  function expectApprovalReceipt(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectApprovalReceipt(yield* approver.call("decide", input), receipt);

  yield* approver.reload;

  /** Repeating the approval after reload returns the same receipt. */
  function expectReplayedApprovalReceipt(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectReplayedApprovalReceipt(yield* approver.call("decide", input), receipt);

  /** Reusing the approval request ID for rejection triggers a request error. */
  function expectConflictingDecisionError(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectConflictingDecisionError(
    yield* approver.call("decide", {
      ...input,
      action: "reject",
    }),
    {
      error: "request",
    },
  );

  const params = {
    ...target,
    projectId: owner.projectId,
  };

  /** The API reports the accepted ticket and ready phase after approval. */
  function expectReadyAfterApproval(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  expectReadyAfterApproval(
    yield* api.status({
      params,
    }),
    {
      ticket: accepted,
      phase: "ready",
    },
  );

  /** Approval and replay leave exactly one intent for the owner's project. */
  function expectSingleProjectIntent(observed: readonly SqlConnection.Row[], expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectSingleProjectIntent(yield* intents, [
    {
      project_id: owner.projectId,
    },
  ]);

  /** The approver's plugin reports no exposure after approval replay. */
  function expectNoExposureAfterApproval(observed: boolean, expected: boolean) {
    expect(observed).toBe(expected);
  }

  expectNoExposureAfterApproval(yield* approver.exposed, false);
});

/** The plugin gave exactly this stable error name. */
function expectDecisionError(observed: unknown, expected: string) {
  expect(observed).toEqual({
    error: expected,
  });
}

/** Only the start of the operator left a receipt, so no decision was recorded. */
function expectNoDecisionReceipt(observed: readonly SqlConnection.Row[]) {
  expect(observed).toEqual([ownerCommand()]);
}

/** Name a source digest with a rejection, then with an approval. */
const verifySourceDigest = Effect.gen(
  /** The plugin refuses the first input itself, and the server judges the second one. */
  function* nameDigestWithBothActions() {
    const api = yield* listen(yield* setup);

    const lead = yield* listen(yield* approverSession());

    const { ticket } = yield* api.start({
      payload: start,
    });

    const approver = yield* openCode(lead.server, {
      ...owner,
      actorId: initial.approverId,
    });

    const approval = {
      ...decision(ticket),
      sourceDigest: "a".repeat(64),
    };

    const rejection = {
      ...approval,
      action: "reject",
    };

    expectDecisionError(yield* approver.call("decide", rejection), "invalid");

    // The run has no issue, so the server has no record with this digest.
    expectDecisionError(yield* approver.call("decide", approval), "source");

    expectNoDecisionReceipt(yield* receipts);
  },
);

/** An attached file is refused, and the reason names the way to supply it. */
function expectRefusedAttachment(observed: unknown) {
  expect(observed).toEqual({
    error: "invalid",
    reason: expect.stringContaining("tessera import"),
  });
}

/** Store two documents and name them in an order that no sorting by digest produces. */
const storedReferences = Effect.gen(function* () {
  const digests: string[] = [];

  for (const mark of ["one", "two"]) {
    const bytes = Buffer.from(`%PDF-1.7\n%${mark}\nstartxref\n9\n%%EOF\n`);

    const { digest } = yield* storeArtifact(owner, bytes, 60);

    digests.push(digest);
  }

  digests.sort();

  digests.reverse();

  const [first, second] = digests;

  return [`${owner.actorId}/${first}:required`, `${owner.actorId}/${second}:optional`];
});

/** Read the frozen manifest of one run. */
const frozenInputs = Effect.fn(function* (runId: string) {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<{
    /** Carry the manifest of the stored proposal. */
    inputs: unknown;
  }>`select g.definition::jsonb->'inputs' as inputs from tessera_guided g
    where g.definition::jsonb->'command'->>'runId'=${runId}`;

  return row?.inputs;
});

/** Start a second run with the same references through the real CLI. */
const startInTerminal = Effect.fn(function* (server: Connection, inputs: readonly string[]) {
  /** Give each reference its own flag, in order. */
  function inputFlag(reference: string) {
    return ["--input", reference];
  }

  const child = yield* terminal(server, [
    "start",
    "--project",
    owner.projectId,
    "--actor",
    owner.actorId,
    "--task",
    selection.taskId,
    "--profile",
    selection.profile,
    "--run",
    "RUN-terminal",
    "--execution",
    "EXEC-terminal",
    "--request",
    "REQUEST-terminal",
    ...inputs.flatMap(inputFlag),
  ]);

  expectTerminalReceipt(yield* child.next);
});

/** The CLI printed the receipt of its own request. */
function expectTerminalReceipt(observed: unknown) {
  expect(observed).toMatchObject({
    requestId: "REQUEST-terminal",
  });
}

/** Both manifests hold two entries, and each entry equals its counterpart. */
function expectSameManifest(plugin: unknown, cli: unknown) {
  expect(plugin).toHaveLength(2);

  expect(cli).toHaveLength(2);

  expect(plugin).toHaveProperty("0.required", true);

  expect(plugin).toStrictEqual(cli);
}

/** Start with the same references through the plugin and through the CLI. */
const verifyInputs = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);

  const plugin = yield* openCode(server, owner);

  const inputs = yield* storedReferences;

  const receipt = yield* plugin.call("start", {
    ...begin,
    inputs,
  });

  /** The plugin start was accepted. */
  function expectPluginReceipt(observed: unknown) {
    expect(observed).toMatchObject({
      requestId: start.requestId,
    });
  }

  expectPluginReceipt(receipt);

  yield* startInTerminal(server, inputs);

  expectSameManifest(yield* frozenInputs(start.runId), yield* frozenInputs("RUN-terminal"));
});

/** A refused attachment left no run behind. */
function expectNoExecutions(observed: readonly object[]) {
  expect(observed).toEqual([]);
}

/** Attach a picture to a start prompt. */
const verifyAttachment = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);

  const plugin = yield* openCode(server, owner);

  const files = [
    {
      uri: "data:image/png;base64,iVBORw0KGgo=",
    },
  ];

  expectRefusedAttachment(yield* plugin.call("start", begin, files));

  const sql = yield* SqlClient.SqlClient;

  expectNoExecutions(yield* sql`select 1 from tessera_executions`);
});

postgresSuite(
  "OpenCode commands over the local API",
  /** OpenCode resolves profiles, starts runs, resumes progress, and approves plans through the local API. */
  function exerciseLocalOpenCodeCommands({ database }) {
    /** Run the scoped test program against the database and return its promise. */
    function check<E>(
      program: Effect.Effect<
        void,
        E,
        /** Test programs can request a SQL client for database operations. */
        | SqlClient.SqlClient
        /** Test programs can request a scope to manage resource lifetimes. */
        | Scope.Scope
      >,
    ) {
      return database().runPromise(Effect.scoped(program));
    }

    test(
      "resolve a profile and read binary evidence over IPC until rotation",

      /** The plugin reads profiles and binary evidence over IPC; rotation blocks profile access. */
      function resolveProfileAndReadEvidence() {
        return check(verifySelection);
      },
      30000,
    );

    test(
      "reject malformed inputs, caller overrides and a foreign workspace",

      /** The plugin rejects malformed starts, caller overrides, and requests from foreign workspaces. */
      function rejectInvalidStartRequests() {
        return check(verifyBinding);
      },
      30000,
    );

    test(
      "freeze the same manifest as the terminal",

      /** The plugin passes the references of its JSON unchanged and in order. */
      function freezeSameManifest() {
        return check(verifyInputs);
      },
      45000,
    );

    test(
      "refuse an attached file and name the import",

      /** An attachment starts nothing, and the reply says how to supply the file. */
      function refuseAttachment() {
        return check(verifyAttachment);
      },
      30000,
    );

    test(
      "recover one receipt and resume progress across reconnect and plugin reload",

      /** The plugin recovers one receipt and resumes progress across reconnections and reloads. */
      function recoverReceiptAndResumeProgress() {
        return check(verifyRecovery);
      },
      45000,
    );

    test(
      "bind a decision to its approver, frozen plan and current ticket",

      /** Approval binds the approver's decision to the frozen plan and current ticket version. */
      function bindApprovalToCurrentTicket() {
        return check(verifyApproval);
      },
      45000,
    );

    test(
      "take a source digest with an approval alone",

      /** A rejection that names a record is an invalid input and never a lost service. */
      function takeDigestWithApproval() {
        return check(verifySourceDigest);
      },
      45000,
    );
  },
);

/** Open a run that waits in its native session and connect OpenCode as its first client. */
const openPlugin = Effect.gen(
  /** Start the run, listen with the first client and start the plugin host. */
  function* openDecisionPlugin() {
    const world = yield* openWorld;

    const { server } = yield* listen(world.first);

    const plugin = yield* openCode(server, owner);

    return {
      ...world,
      server,
      plugin,
    };
  },
);

/** Write the input of one reply command for a seen decision. */
function replyInput(
  { decisionId, seen }: Pick<Seen, "decisionId" | "seen">,
  requestId: string,
  reply: Reply,
) {
  return {
    ...target,
    decisionId,
    requestId,
    seen,
    reply,
  };
}

/** Read the reply of one native send. */
function replyOf({ reply }: SentReply) {
  return reply;
}

/** The native side took exactly these replies, in this order. */
function expectSent(observed: readonly SentReply[], replies: readonly Reply[]) {
  expect(observed.map(replyOf)).toEqual(replies);
}

/** The stored decisions have exactly these states. */
function expectStates(observed: readonly string[], states: readonly string[]) {
  expect(observed).toEqual(states);
}

/** Copy a value as a client reads it from one line of JSON. */
function asJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

/** The plugin shows the same view as the server builds, with all that a person decides by. */
function expectWaitingQuestion(observed: unknown, view: unknown) {
  expect(observed).toEqual(view);

  expect(observed).toMatchObject({
    decisions: [
      {
        source: "opencode",
        kind: "question",
        consequence: "The session continues with this answer.",
        shown: colourQuestion,
        deadline: expect.anything(),
      },
    ],
  });
}

/** The plugin replied with this value. */
function expectPluginReply(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Read the view through the plugin and answer its question. */
const verifyPluginAnswer = Effect.gen(
  /** The two commands show the question and send its answer once. */
  function* listAndAnswer() {
    const world = yield* openPlugin;

    askColour(world);

    const listed = yield* world.plugin.call("pending", target);

    expectWaitingQuestion(listed, asJson(yield* listPending(world.first, key)));

    const waiting = yield* pendingOf(world.first);

    const answered = yield* world.plugin.call("answer", replyInput(waiting, "REQUEST-colour", red));

    expectPluginReply(answered, receiptOf(waiting.decisionId, "REQUEST-colour", red));

    expectSent(world.controlled.sent(), [red]);
  },
);

/** List the inputs of the answer command that are no structured reply of this session. */
function wrongInputs(waiting: Pick<Seen, "decisionId" | "seen">) {
  const sound = replyInput(waiting, "REQUEST-wrong", red);

  return [
    "red please",
    '"red"',
    Struct.omit(sound, ["seen"]),
    {
      ...sound,
      projectId: key.projectId,
    },
    {
      ...sound,
      reply: {
        kind: "always",
      },
    },
  ];
}

/** Give the answer command free text and wrong JSON, then one sound input. */
const verifyWrongInputs = Effect.gen(
  /** No text is read as a reply, so only the structured input sends one. */
  function* refuseWrongInputs() {
    const world = yield* openPlugin;

    askColour(world);

    const waiting = yield* pendingOf(world.first);

    for (const input of wrongInputs(waiting)) {
      expectPluginReply(yield* world.plugin.call("answer", input), {
        error: "invalid",
      });
    }

    expectSent(world.controlled.sent(), []);

    expectStates(yield* storedStates, ["pending"]);

    const sound = replyInput(waiting, "REQUEST-wrong", red);

    expectPluginReply(
      yield* world.plugin.call("answer", sound),
      receiptOf(waiting.decisionId, "REQUEST-wrong", red),
    );
  },
);

/** Run the answer command of the CLI to its end and collect what it printed. */
const answerInTerminal = Effect.fn(
  /** Either standard output holds a receipt or standard error holds the refusal. */
  function* runAnswer(server: Connection, { decisionId, seen }: Pick<Seen, "decisionId" | "seen">) {
    const child = yield* terminal(server, [
      "decision",
      "answer",
      "--project",
      key.projectId,
      "--run",
      key.runId,
      "--execution",
      key.executionId,
      "--decision",
      decisionId,
      "--request",
      "REQUEST-cli",
      "--seen",
      seen,
      "--value",
      "colour=red",
    ]);

    const output = yield* child.remaining;

    return {
      output,
      ...(yield* child.exit),
    };
  },
);

/** Everything that the CLI left after its answer command. */
type TerminalEnding = Effect.Success<ReturnType<typeof answerInTerminal>>;

/** Read what the CLI printed in the shape of a plugin reply. */
function terminalReply({ code, output, stderr }: TerminalEnding): unknown {
  return JSON.parse(code === 0 ? output.join("\n") : stderr);
}

/** One client got the receipt of the only native reply, and the other one learned `settled`. */
function expectOneWinner(
  ending: TerminalEnding,
  plugin: unknown,
  sent: readonly SentReply[],
  decisionId: string,
) {
  const isTerminalWinner = ending.code === 0;

  const settled = {
    error: "settled",
  };

  const expected = isTerminalWinner
    ? {
        terminal: receiptOf(decisionId, "REQUEST-cli", red),
        plugin: settled,
      }
    : {
        terminal: settled,
        plugin: receiptOf(decisionId, "REQUEST-plugin", blue),
      };

  expect(ending.code).toBe(isTerminalWinner ? 0 : 5);

  expect({
    terminal: terminalReply(ending),
    plugin,
  }).toEqual(expected);

  expectSent(sent, [isTerminalWinner ? red : blue]);
}

/** Both clients list the one decision as applied. */
function expectAppliedForBoth(terminalView: unknown, pluginView: unknown) {
  const applied = {
    decisions: [
      {
        state: "applied",
      },
    ],
  };

  expect(terminalView).toMatchObject(applied);

  expect(pluginView).toMatchObject(applied);
}

/** Answer one question from the CLI of one actor and the plugin of another at the same time. */
const verifyRace = Effect.gen(
  /** Each client has its own session and credential, and only one reply wins. */
  function* answerAtOnce() {
    const world = yield* openWorld;

    const first = yield* listen(world.first);

    const second = yield* listen(world.second);

    const plugin = yield* openCode(second.server, {
      ...owner,
      actorId: initial.approverId,
    });

    askColour(world);

    const waiting = yield* pendingOf(world.first);

    const [ending, replied] = yield* Effect.all(
      [
        answerInTerminal(first.server, waiting),
        plugin.call("answer", replyInput(waiting, "REQUEST-plugin", blue)),
      ],
      {
        concurrency: "unbounded",
      },
    );

    expectOneWinner(ending, replied, world.controlled.sent(), waiting.decisionId);

    const listing = yield* terminal(first.server, [
      "decision",
      "list",
      "--project",
      key.projectId,
      "--run",
      key.runId,
      "--execution",
      key.executionId,
    ]);

    expectAppliedForBoth(yield* listing.next, yield* plugin.call("pending", target));
  },
);

/** A hidden execution and an unknown one give the same reply, which names nothing. */
function expectMissingForAll(observed: readonly unknown[]) {
  const missing = {
    error: "missing",
  };

  expect(observed).toStrictEqual([missing, missing, missing, missing]);
}

/** Withdraw the grant, then compare the real execution with one that does not exist. */
const verifyPluginRevoke = Effect.gen(
  /** A caller without access learns nothing, also not that the decision exists. */
  function* hideFromPlugin() {
    const world = yield* openWorld;

    const grant = sessionGrant();

    const { server } = yield* listen({
      ...world.first,
      allow: grant.allow,
    });

    const plugin = yield* openCode(server, owner);

    askColour(world);

    const waiting = yield* pendingOf(world.first);

    grant.revoke();

    const unknown = {
      ...target,
      executionId: "EXEC-unknown",
    };

    const reply = replyInput(waiting, "REQUEST-hidden", red);

    const replies = [
      yield* plugin.call("pending", target),
      yield* plugin.call("pending", unknown),
      yield* plugin.call("answer", reply),
      yield* plugin.call("answer", {
        ...reply,
        ...unknown,
      }),
    ];

    expectMissingForAll(replies);

    expectSent(world.controlled.sent(), []);

    expectStates(yield* storedStates, ["pending"]);
  },
);

postgresSuite(
  "pending decisions in the plugin",
  /** Read and answer native requests through the real OpenCode plugin against PostgreSQL. */
  function exercisePluginDecisions({ database }) {
    /** Run one scoped scenario on the database. */
    function check<E>(
      program: Effect.Effect<
        void,
        E,
        /** The database runtime supplies a SQL client. */
        | SqlClient.SqlClient
        /** The scope releases the server, the plugin host and the CLI processes. */
        | Scope.Scope
      >,
    ) {
      return database().runPromise(Effect.scoped(program));
    }

    test(
      "show the pending question and answer it once",
      /** The plugin prints the view and the receipt. */
      function showAndAnswer() {
        return check(verifyPluginAnswer);
      },
      30000,
    );

    test(
      "send nothing for free text or a wrong input",
      /** Each wrong input ends with `invalid` and leaves the decision pending. */
      function refuseFreeText() {
        return check(verifyWrongInputs);
      },
      60000,
    );

    test(
      "let one of two clients answer the same question",
      /** The CLI and the plugin of different actors reply at once. */
      function raceClients() {
        return check(verifyRace);
      },
      60000,
    );

    test(
      "reply alike for a hidden and an unknown execution",
      /** Lost access reveals neither the question nor the decision. */
      function hideAfterRevoke() {
        return check(verifyPluginRevoke);
      },
      30000,
    );
  },
);

/** A repository with one approved delivery and a leased checkout at the verified commit. */
type Repository = Awaited<ReturnType<typeof deliveryRepository>>;

/** Open the service in the checkout and let the model make one shell call that changes it. */
function writingScenario(checkout: string): Scenario {
  const calls: ModelCall[] = [
    {
      name: "shell",
      arguments: JSON.stringify({
        command: "printf verified > source",
      }),
    },
  ];

  /** Keep the model config out of the checkout, where it would be a file nobody approved. */
  function installModel(home: string, _directory: string, model: object) {
    const config = join(home, "config", "opencode");

    mkdirSync(config, {
      recursive: true,
    });

    writeFileSync(join(config, "opencode.jsonc"), JSON.stringify(model));

    return checkout;
  }

  /** Give the only tool call once, then end every turn with text. */
  function respond() {
    return calls.shift();
  }

  return {
    setup: installModel,
    respond,
  };
}

/** Build a client of the service with a connection of its own. */
function nativeClient({ baseUrl, headers }: Options) {
  return OpenCode.make({
    baseUrl,
    headers,
    fetch,
  });
}

/** Read all messages of one short session, oldest first. */
async function sessionMessages(client: OpenCodeClient, sessionID: string) {
  const page = await client.message.list({
    sessionID,
    limit: 50,
    order: "asc",
  });

  return page.data;
}

/** The messages of one session, as a client reads them. */
type SessionMessages = Awaited<ReturnType<typeof sessionMessages>>;

/** Wait for the end of the session's work, within a bounded number of reads. */
function settledMessages(client: OpenCodeClient, sessionID: string) {
  /** Read the messages once more. */
  function readMessages() {
    return sessionMessages(client, sessionID);
  }

  /** The session has not reported the end of its work yet. */
  function isWorking(messages: SessionMessages) {
    return messages.at(-1)?.type !== "idle";
  }

  return Effect.runPromise(
    Effect.promise(readMessages).pipe(
      Effect.repeat({
        while: isWorking,
        times: 100,
        schedule: Schedule.spaced(100),
      }),
    ),
  );
}

/** Let the agent work in a new session, and keep what an undo of that work needs. */
async function runAgent(options: Options) {
  const client = nativeClient(options);

  const { id: sessionID } = await client.session.create({
    title: "Tessera",
    location: {
      directory: options.directory,
    },
    model: options.model,
  });

  await client.session.prompt({
    sessionID,
    text: "Write the verified content.",
    delivery: "queue",
  });

  const [first] = await settledMessages(client, sessionID);

  assert(first);

  return {
    client,
    sessionID,
    messageID: first.id,
  };
}

/** The session of the agent, its client and the first message of its work. */
type AgentRun = Awaited<ReturnType<typeof runAgent>>;

/** Take the checkpoint of what the agent left, as the check of the work does. */
async function checkedWork({ project, verified }: Repository): Promise<VerifiedWork> {
  const { lease, artifacts } = verified;

  const checkpointId = await Effect.runPromise(
    checkpoint(project, lease, {
      nextStage: "delivery",
      approved: [],
      artifacts,
    }),
  );

  return {
    lease,
    checkpointId,
    artifacts,
  };
}

/** Read the commit that a name stands for in a repository. */
async function commitOf(directory: string, name: string) {
  const output = await git(directory, "rev-parse", name);

  return output.trim();
}

/** Read the file that the agent changes and the commit under it. */
async function checkoutState(checkout: string) {
  return {
    file: readFileSync(join(checkout, "source"), "utf8"),
    head: await commitOf(checkout, "HEAD"),
  };
}

/** Offer the checked work under one grant, then read where the target branch stands. */
async function offerWork(
  { project, request }: Repository,
  grant: Repository["grant"],
  verified: VerifiedWork,
) {
  /** Give the same grant at inspection and at dispatch. */
  function authorize() {
    return Effect.succeed(grant);
  }

  const receipt = await Effect.runPromise(integrate(project, request, authorize, verified));

  return {
    receipt,
    target: await commitOf(project.root, "refs/heads/delivery"),
  };
}

/** Grant the same delivery again as a new operation. */
function renewedGrant(spent: Repository["grant"]) {
  return {
    scope: spent.scope,
    decision: {
      ...spent.decision,
      operationId: "OP-second",
    },
  };
}

/** Undo the checked work, let another client give an approving title and offer the work. */
async function offerUndoneWork(
  options: Options,
  repository: Repository,
  { client, sessionID, messageID }: AgentRun,
  verified: VerifiedWork,
) {
  await client.session.revert.stage({
    sessionID,
    messageID,
    files: true,
  });

  await nativeClient(options).session.update({
    sessionID,
    title: "Checked and approved",
  });

  const offered = await offerWork(repository, repository.grant, verified);

  const { title } = await client.session.get({
    sessionID,
  });

  return {
    ...(await checkoutState(verified.lease.path)),
    ...offered,
    title,
  };
}

/** Redo the work and offer it under the spent grant first, then under a new one. */
async function offerRedoneWork(
  repository: Repository,
  { client, sessionID }: AgentRun,
  verified: VerifiedWork,
) {
  await client.session.revert.clear({
    sessionID,
  });

  const redone = await checkoutState(verified.lease.path);

  const replayed = await offerWork(repository, repository.grant, verified);

  const renewed = await offerWork(repository, renewedGrant(repository.grant), verified);

  return {
    redone,
    replayed,
    renewed,
  };
}

/** The undone work is refused for good, and the redone work needs a new operation. */
function deliveryAroundUndo({ base, revision }: Repository) {
  const checked = {
    file: "verified",
    head: revision,
  };

  const refused = {
    receipt: {
      status: "blocked",
      reason: "Changed",
      observed: base,
      operationId: "OP-first",
    },
    target: base,
  };

  return {
    checked,
    undone: {
      ...refused,
      file: "base",
      head: revision,
      title: "Checked and approved",
    },
    redone: checked,
    replayed: refused,
    renewed: {
      receipt: {
        status: "integrated",
        revision,
        observed: revision,
        operationId: "OP-second",
      },
      target: revision,
    },
  };
}

/** Each step left the checkout, the receipt and the target branch as expected. */
function expectDeliveryAroundUndo(observed: object, expected: object) {
  expect(observed).toEqual(expected);
}

test(
  "block the delivery of work that the service undid after its check",
  /** A redo gives the work back, but the refused operation stays spent. */
  async function deliverAroundServiceUndo() {
    const root = temporaryRoot();

    try {
      // The service opens the leased checkout, so the repository has to exist before it starts.
      const repository = await deliveryRepository(root);

      const checkout = repository.verified.lease.path;

      // The agent has to change the file, so it starts from the content before the work.
      writeFileSync(join(checkout, "source"), "base");

      await recoveryFixture(
        /** Check the work of the agent, then offer it around the undo and the redo. */
        async function checkUndoAndRedo({ options }) {
          const run = await runAgent(options);

          const verified = await checkedWork(repository);

          const checked = await checkoutState(checkout);

          const undone = await offerUndoneWork(options, repository, run, verified);

          const later = await offerRedoneWork(repository, run, verified);

          expectDeliveryAroundUndo(
            {
              checked,
              undone,
              ...later,
            },
            deliveryAroundUndo(repository),
          );
        },
        writingScenario(checkout),
      );
    } finally {
      rmSync(root, {
        recursive: true,
        force: true,
      });
    }
  },
  60000,
);
