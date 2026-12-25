import { Effect, type Scope, Struct } from "effect";
import { SqlClient, type SqlConnection } from "effect/sql";
import { expect, test } from "vitest";
import { type Connection, interruptedConnection, terminal } from "./api/cli-fixture.ts";
import { openCode } from "./api/opencode-fixture.ts";
import type { Receipt } from "./api/operations.ts";
import type { Ticket } from "./core/guided.ts";
import {
  control,
  initial,
  listen,
  owner,
  approverSession,
  setup,
  start,
} from "./local-api-fixture.ts";
import { storeArtifact } from "./state/postgres-artifacts.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";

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
  },
);
