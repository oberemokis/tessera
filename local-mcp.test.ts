import { Effect, Schema as S, type Scope, Struct } from "effect";
import { SqlClient, type SqlConnection } from "effect/sql";
import { expect, test } from "vitest";
import { type Connection, interruptedConnection, terminal } from "./api/cli-fixture.ts";
import { adapter, connect } from "./api/mcp-fixture.ts";
import {
  answer,
  initial,
  listen,
  owner,
  approverSession,
  setup,
  start,
  waitForQuery,
} from "./local-api-fixture.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";

const target = Struct.pick(start, ["runId", "executionId"]);

const selection = {
  taskId: start.taskId,
  profile: "guided",
};

const input = {
  ...target,
  ...selection,
  requestId: start.requestId,
};

const scope = {
  ...owner,
  tools: ["status", "start"],
};

const clean = {
  code: 0,
  signal: null,
  diagnostics: "",
  extra: [],
};

/** Callers receive an MCP peer when the connection succeeds. */
type Peer = Effect.Success<ReturnType<typeof connect>>;

/** Diagnostics and extra frames collected when the adapter closes. */
type AdapterExit = Effect.Success<Peer["finish"]>;

/** Exit status and diagnostics collected after the CLI closes its output. */
type CliExit = Effect.Success<Effect.Success<ReturnType<typeof terminal>>["exit"]>;

/**
 * Format the same tool value for structured and text clients.
 * @param value - Payload before MCP encoding.
 * @returns Both public representations of the payload.
 */
function toolContent(value: unknown) {
  return {
    structuredContent: value,
    content: [
      {
        type: "text",
        text: JSON.stringify(value),
      },
    ],
  };
}

/**
 * Describe the tool response for a completed call.
 * @param value - Expected receipt or status.
 * @returns A successful MCP result in both representations.
 */
function toolSuccess(value: unknown) {
  return {
    ...toolContent(value),
    isError: false,
  };
}

/**
 * Describe a tool failure returned over a working RPC connection.
 * @param error - Public error code.
 * @returns An MCP error result with the same code in text and structured content.
 */
function toolFailure(error: string) {
  return {
    ...toolContent({
      error,
    }),
    isError: true,
  };
}

/**
 * Check the complete MCP result, including both payload representations.
 * @param observed - The result received from the adapter.
 * @param expected - The full success or failure response for this call.
 * @returns Nothing; a mismatch fails the scenario.
 */
function expectToolResult(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Read project, actor, and request identifiers for every recorded client command. */
const receipts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select project_id, actor_id, request_id from tessera_client_commands`;
});

/**
 * Check that the adapter left the command ledger empty.
 * @param observed - Receipts queried after the call.
 * @param expected - Empty receipt list.
 * @returns Nothing; a mismatch fails the test.
 */
function expectNoCommandReceipts(observed: readonly SqlConnection.Row[], expected: readonly []) {
  expect(observed).toEqual(expected);
}

/**
 * Check the exit result, diagnostics and any trailing frames.
 * @param observed - Completed MCP adapter exit.
 * @param expected - Required exit record.
 * @returns Nothing; a mismatch fails the test.
 */
function expectAdapterExit(observed: AdapterExit, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Verify that tool grants restrict listings and apply before discovery. */
const verifyScope = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);

  const ipc = {
    ...server,
    socket: server.path,
  };

  const child = yield* connect(ipc, {
    ...owner,
    tools: ["configuration"],
  });

  // Direct calls must honor the grant even before the first list.

  /** The adapter rejects an ungranted start before discovery with error -32602. */
  function expectEarlyStartDenied(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  expectEarlyStartDenied((yield* child.call(1, "start", input)).error, {
    code: -32602,
  });

  const list = yield* child.request(2, "tools/list");

  /** Only read-only configuration appears, with a required task ID and optional profile. */
  function expectConfigurationOnlyListing(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  expectConfigurationOnlyListing(list.result, {
    tools: [
      {
        name: "configuration",
        annotations: {
          readOnlyHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            taskId: {
              type: "string",
            },
            profile: {
              type: "string",
            },
          },
          required: ["taskId"],
          additionalProperties: false,
        },
      },
    ],
  });

  const selected = yield* child.call(3, "configuration", selection);

  /** The guided configuration lists only the tracked check. */
  function expectGuidedProfileChecks(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  expectGuidedProfileChecks(selected.result, {
    structuredContent: {
      profile: "guided",
      checks: ["tracked"],
    },
  });

  /** The adapter rejects the ungranted decision call with error -32602. */
  function expectDecisionCallDenied(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  expectDecisionCallDenied((yield* child.call(4, "decide", {})).error, {
    code: -32602,
  });

  expectNoCommandReceipts(yield* receipts, []);

  expectAdapterExit(yield* child.finish, clean);
});

/** Detect `ci` as a word of a name, also inside a camel case name. */
function namesCi(name: string) {
  return name
    .split(/[^A-Za-z]+|(?=[A-Z])/u)
    .join(" ")
    .split(" ")
    .some(isCiWord);
}

/** Compare one word without its case. */
function isCiWord(word: string) {
  return word.toLowerCase() === "ci";
}

/** Decode the names of the listed tools. */
const decodeListing = S.decodeUnknownSync(
  S.Struct({
    /** Receive each listed tool. */
    tools: S.Array(
      S.Struct({
        /** Receive the name of the tool. */
        name: S.String,
      }),
    ),
  }),
);

/** Read the name of one listed tool. */
function nameOf({
  name,
}: {
  /** Name the tool. */
  readonly name: string;
}) {
  return name;
}

/** Require that no listed tool has `ci` as a word of its name. */
function expectNoCiTool(listed: unknown) {
  const names = decodeListing(listed).tools.map(nameOf);

  expect(names).toContain("start");

  expect(names.filter(namesCi)).toEqual([]);
}

/** Require the error of an unknown tool. */
function expectUnknownTool(observed: unknown) {
  expect(observed).toMatchObject({
    code: -32602,
  });
}

/** Verify that no grant of tools exposes a CI action. */
const verifyNoCiTools = Effect.gen(
  /** Grant every known tool, then list the tools and call a CI start directly. */
  function* listEveryTool() {
    const { server } = yield* listen(yield* setup);

    const ipc = {
      ...server,
      socket: server.path,
    };

    const child = yield* connect(ipc, {
      ...owner,
      tools: ["configuration", "status", "start"],
    });

    expectUnknownTool((yield* child.call(1, "ciStart", input)).error);

    const list = yield* child.request(2, "tools/list");

    expectNoCiTool(list.result);

    expectNoCommandReceipts(yield* receipts, []);

    expectAdapterExit(yield* child.finish, clean);
  },
);

/** Name what would let an agent read or answer a decision that waits for a person. */
const decisionTools = ["pending", "answer"];

/** Require that the adapter refuses to start with a scope that names the tool. */
const expectRefusedGrant = Effect.fn(
  /** Start an adapter with the tool in its scope and wait for its exit. */
  function* grantTool(server: Connection, tool: string) {
    const child = yield* adapter(server, {
      ...owner,
      tools: ["status", tool],
    });

    expectAdapterExit(yield* child.finish, {
      ...clean,
      code: 2,
    });
  },
);

/** Require that the session lists exactly the three tools that start and read a run. */
function expectOnlyRunTools(listed: unknown) {
  const names = decodeListing(listed).tools.map(nameOf);

  expect(names).toEqual(["configuration", "status", "start"]);
}

/** Verify that an agent can neither be granted nor call a tool that answers for a person. */
const verifyNoDecisionTools = Effect.gen(
  /** Refuse grants of decision tools, then call them in a session that holds every tool. */
  function* withholdDecisionTools() {
    const { server } = yield* listen(yield* setup);

    // The control: a name that no version of the adapter knows ends the same way.
    for (const tool of ["unknownTool", ...decisionTools]) {
      yield* expectRefusedGrant(server, tool);
    }

    const child = yield* connect(server, {
      ...owner,
      tools: ["configuration", "status", "start"],
    });

    for (const [index, tool] of ["unknownTool", ...decisionTools].entries()) {
      expectUnknownTool((yield* child.call(index + 1, tool, target)).error);
    }

    const list = yield* child.request("list", "tools/list");

    expectOnlyRunTools(list.result);

    expectNoCommandReceipts(yield* receipts, []);

    expectAdapterExit(yield* child.finish, clean);
  },
);

const invalidFields = [
  {
    actorId: initial.approverId,
  },
  {
    projectId: "PROJECT-other",
  },
  {
    expectedVersion: 1,
  },
  {
    profile: {
      hidden: "private-marker",
    },
  },
  {
    runId: "../other",
  },
  {
    requestId: undefined,
  },
];

/** Verify that invalid starts return tool errors without exposing the private marker. */
const rejectInvalidStarts = Effect.fn(function* (child: Peer) {
  for (const [index, fields] of invalidFields.entries()) {
    const reply = yield* child.call(index + 2, "start", {
      ...input,
      ...fields,
    });

    // MCP 2025-11-25 reports validation failures as tool errors, not unknown methods.

    /** Each invalid start reports invalid arguments as a tool error. */
    function expectInvalidArgumentToolError(observed: unknown, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    expectInvalidArgumentToolError(reply.result, {
      isError: true,
      content: [
        {
          type: "text",
          text: "Invalid tool arguments",
        },
      ],
    });

    /** No invalid start reply exposes the private profile marker. */
    function expectPrivateMarkerAbsent(observed: string, expected: string) {
      expect(observed).not.toContain(expected);
    }

    expectPrivateMarkerAbsent(JSON.stringify(reply), "private-marker");
  }
});

/** Verify advertised tool restrictions and confirm invalid starts create no receipts. */
const verifyInputs = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);

  const child = yield* connect(server, scope);

  const list = yield* child.request(1, "tools/list");

  /** Status advertises read-only access; start requires four IDs, capping request IDs at 128 characters. */
  function expectReadOnlyStatusWritableStart(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  expectReadOnlyStatusWritableStart(list.result, {
    tools: [
      {
        name: "status",
        annotations: {
          readOnlyHint: true,
        },
      },
      {
        name: "start",
        annotations: {
          readOnlyHint: false,
        },
        inputSchema: {
          properties: {
            requestId: {
              type: "string",
              maxLength: 128,
            },
          },
          required: expect.arrayContaining(["runId", "executionId", "requestId", "taskId"]),
          additionalProperties: false,
        },
      },
    ],
  });

  yield* rejectInvalidStarts(child);

  expectNoCommandReceipts(yield* receipts, []);

  expectAdapterExit(yield* child.finish, clean);
});

/** Send start notifications and malformed requests, then read configuration on the same connection. */
const sendInvalidEnvelopes = Effect.fn(function* (child: Peer) {
  for (const [index, id] of [undefined, null, 0.5].entries()) {
    const args = {
      ...input,
      requestId: `REQUEST-silent-${index}`,
    };

    yield* child.send(
      "tools/call",
      {
        name: "start",
        arguments: args,
      },
      id,
    );
  }

  const params = {
    name: "start",
    arguments: {
      ...input,
      requestId: "REQUEST-array",
    },
  };

  yield* child.write(
    JSON.stringify({
      jsonrpc: "2.0",
      method: ["tools/call"],
      params,
    }) + "\n",
  );

  // Notifications have no reply. Round-trip a read on the same connection.
  const selected = yield* child.call(1, "configuration", selection);

  /** The same connection returns the guided profile after malformed messages. */
  function expectGuidedReadAfterNotifications(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  expectGuidedReadAfterNotifications(selected.result, {
    structuredContent: {
      profile: "guided",
    },
  });
});

/** Verify that only the valid start reaches authorization and creates a receipt. */
const verifyEnvelope = Effect.gen(function* () {
  const commands = new Set<string>();

  const binding = yield* setup;

  const api = yield* listen({
    ...binding,

    /** Allow all operations while recording distinct request IDs for commands. */
    allow(resource) {
      if (resource.operation === "command") {
        commands.add(resource.input.requestId);
      }

      return true;
    },
  });

  const child = yield* connect(api.server, {
    ...owner,
    tools: ["configuration", "start"],
  });

  yield* sendInvalidEnvelopes(child);

  /** Neither start notifications nor malformed calls reach command authorization. */
  function expectNoCommandAuthorization(observed: number, expected: number) {
    expect(observed).toBe(expected);
  }

  expectNoCommandAuthorization(commands.size, 0);

  expectNoCommandReceipts(yield* receipts, []);

  const started = yield* child.call("valid", "start", input);

  /** The next valid start returns its original request ID. */
  function expectValidStartRequestId(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  expectValidStartRequestId(started.result, {
    structuredContent: {
      requestId: input.requestId,
    },
  });

  expectAdapterExit(yield* child.finish, clean);

  /** Authorization records only the valid start's request ID. */
  function expectOnlyValidCommandId(observed: readonly string[], expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectOnlyValidCommandId([...commands], [input.requestId]);

  /** The database holds one receipt bearing the valid start's request ID. */
  function expectSingleValidStartReceipt(
    observed: readonly SqlConnection.Row[],
    expected: unknown,
  ) {
    expect(observed).toEqual(expected);
  }

  expectSingleValidStartReceipt(yield* receipts, [
    expect.objectContaining({
      request_id: input.requestId,
    }),
  ]);
});

/** Split an oversized frame across writes, ending it with a start request. */
const sendOversizedFrame = Effect.fn(function* (child: Peer) {
  // A discarded prefix must not turn its suffix into a new start request.
  const half = " ".repeat(512 * 1024);

  yield* child.write(half);

  yield* child.write(half + " ");

  const args = {
    ...input,
    requestId: "REQUEST-overflow",
  };

  yield* child.send(
    "tools/call",
    {
      name: "start",
      arguments: args,
    },
    "overflow",
  );
});

/** Read configuration with a one-mebibyte request, excluding the trailing newline. */
const readAtLimit = Effect.fn(function* (child: Peer) {
  const request = JSON.stringify({
    jsonrpc: "2.0",
    method: "tools/call",
    params: {
      name: "configuration",
      arguments: selection,
    },
    id: 1,
  });

  yield* child.write(" ".repeat(1024 * 1024 - Buffer.byteLength(request)) + request + "\n");

  const selected = yield* child.receive(1);

  /** A one-mebibyte configuration request returns the guided profile. */
  function expectGuidedProfileAtLimit(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  expectGuidedProfileAtLimit(selected.result, {
    structuredContent: {
      profile: "guided",
    },
  });
});

/** Verify malformed JSON produces a parse error before the next tool listing succeeds. */
const recoverFromParseError = Effect.fn(function* (child: Peer) {
  yield* child.write('{"private-marker":\n');

  yield* child.send("tools/list", {}, 2);

  const malformed = yield* child.receive(null);

  /** Malformed JSON triggers parse error -32700 with a null response ID. */
  function expectJsonParseError(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectJsonParseError(malformed.error, {
    code: -32700,
    message: "Parse error",
  });

  const list = yield* child.receive(2);

  /** The next tool listing returns configuration and start. */
  function expectToolListAfterError(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  expectToolListAfterError(list.result, {
    tools: [
      {
        name: "configuration",
      },
      {
        name: "start",
      },
    ],
  });
});

/** Verify framing limits and recovery from malformed JSON without recording a start. */
const verifyFraming = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);

  const child = yield* connect(server, {
    ...owner,
    tools: ["configuration", "start"],
  });

  yield* sendOversizedFrame(child);

  yield* readAtLimit(child);

  yield* recoverFromParseError(child);

  expectAdapterExit(yield* child.finish, clean);

  expectNoCommandReceipts(yield* receipts, []);
});

/** Verify that invalid tool grants prevent startup and mismatched actors cannot start runs. */
const verifyBinding = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);

  const invalid = yield* adapter(server, {
    ...owner,
    tools: ["start", "approve"],
  });

  expectAdapterExit(yield* invalid.finish, {
    ...clean,
    code: 2,
  });

  const wrong = yield* connect(server, {
    ...scope,
    actorId: initial.approverId,
  });

  expectToolResult((yield* wrong.call(1, "start", input)).result, toolFailure("forbidden"));

  expectNoCommandReceipts(yield* receipts, []);

  expectAdapterExit(yield* wrong.finish, clean);
});

/** Start a run as the owner through the CLI and return its receipt. */
const startFromCli = Effect.fn(function* (server: Connection) {
  const cli = yield* terminal(server, [
    "start",
    "--project",
    owner.projectId,
    "--actor",
    owner.actorId,
    "--task",
    input.taskId,
    "--profile",
    input.profile,
    "--run",
    target.runId,
    "--execution",
    target.executionId,
    "--request",
    input.requestId,
  ]);

  const receipt = yield* cli.next;

  /** The CLI receipt identifies the request, run, and execution with ticket cursor 1. */
  function expectInitialCliTicket(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  expectInitialCliTicket(receipt, {
    requestId: input.requestId,
    ticket: {
      ...target,
      cursor: 1,
    },
  });

  /** The CLI emits no additional output after the start receipt. */
  function expectNoExtraCliOutput(observed: readonly string[], expected: readonly []) {
    expect(observed).toEqual(expected);
  }

  expectNoExtraCliOutput(yield* cli.remaining, []);

  /** The CLI exits with code 0 without a signal or standard error output. */
  function expectSuccessfulCliExit(observed: CliExit, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectSuccessfulCliExit(yield* cli.exit, {
    code: 0,
    signal: null,
    stderr: "",
  });

  return receipt;
});

/** Verify CLI receipt replay across connections, rejection of changed requests, and renewed authorization. */
const verifyReplay = Effect.gen(function* () {
  const binding = yield* setup;

  let granted = true;

  const api = yield* listen({
    ...binding,
    /** Return the current permission setting for each authorization request. */
    allow: () => granted,
  });

  const receipt = yield* startFromCli(api.server);

  const child = yield* connect(api.server, scope);

  expectToolResult((yield* child.call("rpc-1", "start", input)).result, toolSuccess(receipt));

  expectAdapterExit(yield* child.finish, clean);

  const resumed = yield* connect(api.server, scope);

  expectToolResult((yield* resumed.call(7, "start", input)).result, toolSuccess(receipt));

  const changed = yield* resumed.call(8, "start", {
    ...input,
    executionId: "EXEC-new",
  });

  expectToolResult(changed.result, toolFailure("request"));

  const params = {
    projectId: owner.projectId,
    runId: target.runId,
  };

  /** The run snapshot reports sequence 2 after replays and the conflicting start. */
  function expectRunSequenceUnchanged(observed: number, expected: number) {
    expect(observed).toBe(expected);
  }

  expectRunSequenceUnchanged(
    (yield* api.snapshot({
      params,
    })).sequence,
    2,
  );

  granted = false;

  expectToolResult((yield* resumed.call(9, "start", input)).result, toolFailure("forbidden"));

  /** The sole receipt records the owner's project ID, actor ID, and original request ID. */
  function expectSingleOwnerReceipt(observed: readonly SqlConnection.Row[], expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectSingleOwnerReceipt(yield* receipts, [
    {
      project_id: owner.projectId,
      actor_id: owner.actorId,
      request_id: input.requestId,
    },
  ]);

  expectAdapterExit(yield* resumed.finish, clean);
});

/** Verify that the adapter recovers a lost start reply without duplicating the command. */
const verifyRecovery = Effect.gen(function* () {
  const api = yield* listen(yield* setup);

  const proxy = yield* interruptedConnection(api.server);

  const child = yield* connect(proxy, scope);

  const reply = yield* child.call(1, "start", input);

  /** The proxy confirms it lost the original start receipt. */
  function expectLostStartReceipt(observed: boolean, expected: boolean) {
    expect(observed).toBe(expected);
  }

  expectLostStartReceipt(proxy.lostReceipt(), true);

  /** The database retains exactly one command receipt despite the lost reply. */
  function expectSingleRecoveryReceipt(observed: readonly SqlConnection.Row[], expected: number) {
    expect(observed).toHaveLength(expected);
  }

  expectSingleRecoveryReceipt(yield* receipts, 1);

  const { ticket } = yield* api.status({
    params: {
      ...target,
      projectId: owner.projectId,
    },
  });

  expectToolResult(
    reply.result,
    toolSuccess({
      requestId: input.requestId,
      ticket,
    }),
  );

  expectAdapterExit(yield* child.finish, clean);
});

/** Cancel a blocked status read and wait until the database releases the query. */
const cancelPendingRead = Effect.fn(function* (child: Peer) {
  const sql = yield* SqlClient.SqlClient;

  const id = "pending-status";

  yield* sql.withTransaction(
    Effect.gen(
      /** Hold an exclusive table lock while cancelling the blocked status query. */
      function* cancelLockedStatusRead() {
        yield* sql`lock table tessera_guided in access exclusive mode`;

        yield* child.send(
          "tools/call",
          {
            name: "status",
            arguments: target,
          },
          id,
        );

        yield* waitForQuery("blocked");

        yield* child.send("notifications/cancelled", {
          requestId: id,
        });

        yield* waitForQuery("released");
      },
    ),
  );
});

/** Verify runs remain approvable after cancellation and status fails after server rotation. */
const verifyCancellation = Effect.gen(function* () {
  const api = yield* listen(yield* setup);

  const child = yield* connect(api.server, scope);

  const started = yield* child.call(1, "start", input);

  const { ticket, phase } = yield* api.status({
    params: {
      ...target,
      projectId: owner.projectId,
    },
  });

  /** The run enters the waiting phase after start. */
  function expectRunWaiting(observed: string, expected: string) {
    expect(observed).toBe(expected);
  }

  expectRunWaiting(phase, "waiting");

  expectToolResult(
    started.result,
    toolSuccess({
      requestId: input.requestId,
      ticket,
    }),
  );

  yield* cancelPendingRead(child);

  const lead = yield* listen(yield* approverSession());

  const approved = yield* lead.decide({
    payload: answer(ticket, "approve"),
  });

  const next = yield* child.call(2, "status", target);

  expectToolResult(
    next.result,
    toolSuccess({
      ticket: approved.ticket,
      phase: "ready",
      evidence: null,
    }),
  );

  yield* api.server.rotate();

  const expired = yield* child.call(3, "status", target);

  expectToolResult(expired.result, toolFailure("unauthorized"));

  expectAdapterExit(yield* child.finish, clean);
});

/** The published schema of the one listed tool has no argument for inputs. */
function expectNoInputsProperty(observed: unknown) {
  expect(observed).toHaveProperty("tools.0.name", "start");

  expect(observed).toHaveProperty("tools.0.inputSchema.properties.requestId");

  expect(observed).not.toHaveProperty("tools.0.inputSchema.properties.inputs");
}

/** The adapter refused the arguments as a tool error. */
function expectRefusedArguments(observed: unknown) {
  expect(observed).toMatchObject({
    isError: true,
    content: [
      {
        type: "text",
        text: "Invalid tool arguments",
      },
    ],
  });
}

/** The same call without the argument starts the run. */
function expectStarted(observed: unknown) {
  expect(observed).toMatchObject({
    isError: false,
    structuredContent: {
      requestId: input.requestId,
    },
  });
}

/** Offer inputs to the start tool, then call it again without them. */
const verifyNoInputsArgument = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);

  const child = yield* connect(server, {
    ...owner,
    tools: ["start"],
  });

  const list = yield* child.request(1, "tools/list");

  expectNoInputsProperty(list.result);

  const refused = yield* child.call(2, "start", {
    ...input,
    inputs: [`${owner.actorId}/${"a".repeat(64)}:required`],
  });

  expectRefusedArguments(refused.result);

  expectNoCommandReceipts(yield* receipts, []);

  const started = yield* child.call(3, "start", input);

  expectStarted(started.result);

  expectAdapterExit(yield* child.finish, clean);
});

/** Name the tools of the triggers in the order of the grant. */
const triggerTools = ["triggerState", "triggerRefresh"];

/** Supply arguments of a refresh, which name no project. */
const refreshArguments = {
  repository: "app",
  object: "issue/7",
};

/** Require exactly the two trigger tools, of which only the refresh may change something. */
function expectTriggerListing(observed: unknown) {
  expect(observed).toMatchObject({
    tools: [
      {
        name: "triggerState",
        annotations: {
          readOnlyHint: true,
        },
        inputSchema: {
          type: "object",
          additionalProperties: false,
        },
      },
      {
        name: "triggerRefresh",
        annotations: {
          readOnlyHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            repository: {
              type: "string",
            },
            object: {
              type: "string",
            },
          },
          required: expect.arrayContaining(["repository", "object"]),
          additionalProperties: false,
        },
      },
    ],
  });

  for (const index of [0, 1]) {
    expect(observed).not.toHaveProperty(`tools.${index}.inputSchema.properties.projectId`);

    expect(observed).not.toHaveProperty(`tools.${index}.inputSchema.properties.schemaVersion`);
  }
}

/** Verify that the trigger tools exist only in a session that was granted them. */
const verifyTriggerGrants = Effect.gen(
  /** List the tools with the grant, then call them in a session without it. */
  function* compareTriggerGrants() {
    const { server } = yield* listen(yield* setup);

    const granted = yield* connect(server, {
      ...owner,
      tools: triggerTools,
    });

    expectTriggerListing((yield* granted.request(1, "tools/list")).result);

    expectAdapterExit(yield* granted.finish, clean);

    const other = yield* connect(server, {
      ...owner,
      tools: ["configuration", "status", "start"],
    });

    expectUnknownTool((yield* other.call(1, "triggerState", {})).error);

    expectUnknownTool((yield* other.call(2, "triggerRefresh", refreshArguments)).error);

    expectOnlyRunTools((yield* other.request(3, "tools/list")).result);

    expectAdapterExit(yield* other.finish, clean);
  },
);

/** List calls that try to choose what the session or the adapter decides. */
const overridingCalls = [
  [
    "triggerState",
    {
      projectId: owner.projectId,
    },
  ],
  [
    "triggerState",
    {
      projectId: "PROJECT-other",
    },
  ],
  [
    "triggerRefresh",
    {
      ...refreshArguments,
      projectId: owner.projectId,
    },
  ],
  [
    "triggerRefresh",
    {
      ...refreshArguments,
      projectId: "PROJECT-other",
    },
  ],
  [
    "triggerRefresh",
    {
      ...refreshArguments,
      schemaVersion: 1,
    },
  ],
] as const;

/** Verify that a project in the arguments is refused before any request to the API. */
const verifyTriggerArguments = Effect.gen(
  /** Refuse each override, then send the calls without it. */
  function* refuseOverrides() {
    const binding = yield* setup;

    let checks = 0;

    const { server } = yield* listen({
      ...binding,

      /** Count the requests that reach authorization. */
      allow() {
        checks += 1;

        return true;
      },
    });

    const child = yield* connect(server, {
      ...owner,
      tools: triggerTools,
    });

    for (const [index, [tool, args]] of overridingCalls.entries()) {
      expectRefusedArguments((yield* child.call(index + 1, tool, args)).result);
    }

    expect(checks).toBe(0);

    // This session has no triggers, so a call that reaches the API finds nothing.
    const state = yield* child.call("state", "triggerState", {});

    expectToolResult(state.result, toolFailure("missing"));

    const refresh = yield* child.call("refresh", "triggerRefresh", refreshArguments);

    expectToolResult(refresh.result, toolFailure("missing"));

    expect(checks).toBeGreaterThan(0);

    expectNoCommandReceipts(yield* receipts, []);

    expectAdapterExit(yield* child.finish, clean);
  },
);

/** Decode the listed tools with everything that they publish. */
const decodeDescriptors = S.decodeUnknownSync(
  S.Struct({
    /** Receive each listed tool as it is. */
    tools: S.Array(S.Unknown),
  }),
);

/** Require that two sessions answer the same call of another tool in the same way. */
const expectSameAnswer = Effect.fn(
  /** Call the tool in the plain session first. */
  function* compareAnswers(plain: Peer, every: Peer, tool: string, args: unknown) {
    const before = yield* plain.call(tool, tool, args);

    expect(before.result).toMatchObject({
      isError: false,
    });

    expectToolResult((yield* every.call(tool, tool, args)).result, before.result);
  },
);

/** Verify that granting the trigger tools changes no other tool. */
const verifyOtherTools = Effect.gen(
  /** Compare a session without the trigger tools and one with every tool. */
  function* compareSessions() {
    const { server } = yield* listen(yield* setup);

    const others = ["configuration", "status", "start"];

    const plain = yield* connect(server, {
      ...owner,
      tools: others,
    });

    const every = yield* connect(server, {
      ...owner,
      tools: [...others, ...triggerTools],
    });

    const before = decodeDescriptors((yield* plain.request("list", "tools/list")).result);

    const after = decodeDescriptors((yield* every.request("list", "tools/list")).result);

    expect(after.tools).toEqual([
      ...before.tools,
      expect.objectContaining({
        name: "triggerState",
      }),
      expect.objectContaining({
        name: "triggerRefresh",
      }),
    ]);

    yield* expectSameAnswer(plain, every, "configuration", selection);

    yield* expectSameAnswer(plain, every, "start", input);

    yield* expectSameAnswer(plain, every, "status", target);

    expectAdapterExit(yield* plain.finish, clean);

    expectAdapterExit(yield* every.finish, clean);
  },
);

postgresSuite(
  "Incoming stdio MCP",
  /** Test incoming MCP tool calls over standard input and output against PostgreSQL. */
  function exerciseIncomingMcpTools({ database }) {
    /** Run a scoped database test and return a promise for its completion. */
    function check<E>(
      program: Effect.Effect<
        void,
        E,
        /** The SQL client gives tests access to the PostgreSQL database. */
        | SqlClient.SqlClient
        /** The resource scope manages cleanup when the test finishes. */
        | Scope.Scope
      >,
    ) {
      return database().runPromise(Effect.scoped(program));
    }

    test(
      "list only granted tools and deny direct calls before discovery",

      /** The adapter lists only granted tools and denies ungranted calls before discovery. */
      function enforceToolGrantsBeforeDiscovery() {
        return check(verifyScope);
      },
      15000,
    );

    test(
      "reject identity overrides and malformed arguments before start",

      /** The adapter rejects identity overrides and malformed arguments without recording a start. */
      function rejectInvalidStartArguments() {
        return check(verifyInputs);
      },
      15000,
    );

    test(
      "ignore tool notifications and dispatch the next start request",

      /** The adapter ignores tool notifications and dispatches the next valid start. */
      function ignoreStartNotifications() {
        return check(verifyEnvelope);
      },
      15000,
    );

    test(
      "discard oversized frames and report malformed JSON before the next request",

      /** The adapter discards oversized frames, reports malformed JSON, and serves the next request. */
      function recoverFromFramingErrors() {
        return check(verifyFraming);
      },
      15000,
    );

    test(
      "expose no CI tool to a peer with every known tool",

      /** A direct call of a CI start is an unknown tool. */
      function hideCiTools() {
        return check(verifyNoCiTools);
      },
      15000,
    );

    test(
      "expose no tool that reads or answers a pending decision",

      /** A decision tool can be neither granted nor called, so only a person answers. */
      function hideDecisionTools() {
        return check(verifyNoDecisionTools);
      },
      30000,
    );

    test(
      "list and call the trigger tools only with their grant",

      /** Only the refresh of the two trigger tools is able to change something. */
      function grantTriggerTools() {
        return check(verifyTriggerGrants);
      },
      30000,
    );

    test(
      "refuse a project in the arguments of a trigger tool",

      /** The session supplies the project, so no request leaves with another one. */
      function refuseTriggerProject() {
        return check(verifyTriggerArguments);
      },
      15000,
    );

    test(
      "keep the other tools as they are beside the trigger tools",

      /** The descriptors and answers of the earlier tools stay equal. */
      function keepOtherTools() {
        return check(verifyOtherTools);
      },
      30000,
    );

    test(
      "take no inputs through the start tool",

      /** The start tool neither publishes nor accepts an argument for inputs. */
      function refuseInputsArgument() {
        return check(verifyNoInputsArgument);
      },
      15000,
    );

    test(
      "fail closed on invalid tool grants and a mismatched actor",

      /** The adapter rejects invalid grants at startup and forbids starts by mismatched actors. */
      function rejectInvalidToolBindings() {
        return check(verifyBinding);
      },
      15000,
    );

    test(
      "share a CLI receipt across reconnects and reauthorize replay",

      /** MCP reuses the CLI receipt across reconnects but denies replay after access revocation. */
      function reauthorizeStartReplays() {
        return check(verifyReplay);
      },
      20000,
    );

    test(
      "recover a lost start response without repeating the transition",

      /** The adapter recovers a lost start reply without repeating the run transition. */
      function recoverLostStartReply() {
        return check(verifyRecovery);
      },
      15000,
    );

    test(
      "interrupt a blocked request while leaving the run approvable",

      /** Cancellation releases the blocked status query and leaves the run approvable. */
      function cancelBlockedStatusRead() {
        return check(verifyCancellation);
      },
      20000,
    );
  },
);
