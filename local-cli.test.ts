import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { crc32, deflateSync } from "node:zlib";
import { Effect, Redacted, type Scope, Struct } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { childExit, type Connection, interruptedConnection, terminal } from "./api/cli-fixture.ts";
import { fixture } from "./api/local-fixture.ts";
import { serveLocal } from "./api/local-server.ts";
import type { Field, Reply, Shown } from "./core/decision.ts";
import type { Ticket } from "./core/guided.ts";
import { sha256 } from "./digest.ts";
import { launchArguments } from "./launch.ts";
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
  askPush,
  colourQuestion,
  dismiss,
  key,
  once,
  openWorld,
  pendingOf,
  pushPermission,
  receiptOf,
  red,
  type Seen,
  storedStates,
  type World,
} from "./local-decisions-fixture.ts";
import { listPending } from "./local-decisions.ts";
import { issueServers } from "./memory/repository-issue-fixture.ts";
import { issueSource } from "./memory/repository-issue.ts";
import type { SentReply } from "./runtime/decisions.ts";
import { storeArtifact } from "./state/postgres-artifacts.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";

const project = ["--project", start.projectId];

const task = [...project, "--task", start.taskId];

const run = [...project, "--run", start.runId];

const execution = [...run, "--execution", start.executionId];

const operator = ["--actor", start.actorId];

const begin = [
  "start",
  ...execution,
  ...operator,
  "--request",
  start.requestId,
  "--task",
  start.taskId,
  "--profile",
  "guided",
];

/** Verify the exit code and diagnostics with no signal or extra output. */
const stopped = Effect.fn(function* (
  child: Effect.Success<ReturnType<typeof terminal>>,
  code: number,
  error?: string,
) {
  /** The command produces no additional lines of output. */
  function expectNoExtraOutput(observed: readonly string[], expected: readonly []) {
    expect(observed).toEqual(expected);
  }

  expectNoExtraOutput(yield* child.remaining, []);

  /** The command exits with the specified code, no signal, and optional JSON error. */
  function expectExitCodeAndError(observed: CliExit, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectExitCodeAndError(yield* child.exit, {
    code,
    signal: null,
    stderr: error
      ? JSON.stringify({
          error,
        }) + "\n"
      : "",
  });
});

/** Run the command, verify its exit, and return its first output on success. */
const invoke = Effect.fn(function* (server: Connection, args: string[], code = 0, error?: string) {
  const child = yield* terminal(server, args);

  const output = code === 0 ? yield* child.next : undefined;

  yield* stopped(child, code, error);

  return output;
});

/** Construct a missing socket path using a random pipe name on Windows. */
function missingSocket(path: string) {
  if (process.platform === "win32") {
    return "\\\\.\\pipe\\tessera-" + randomUUID();
  }

  return join(dirname(path), "x", basename(path));
}

/** Verify IPC resolves guided settings without TCP fallback and rejects unknown profiles. */
const verifySelection = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);

  const ipc = {
    ...server,
    socket: server.path,
  };

  const config = ["config", ...task, "--profile"];

  /** Guided settings include sequential orchestration, a two-attempt limit, tracked checks, and initial response length. */
  function expectGuidedProfileSettings(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectGuidedProfileSettings(yield* invoke(ipc, [...config, "guided"]), {
    profile: "guided",
    orchestrator: {
      use: "standard:orchestrator/sequential",
      maxAttempts: 2,
    },
    checks: ["tracked"],
    responseLength: initial.snapshot.values["output.responseLength"],
  });

  const absent = {
    ...server,
    socket: missingSocket(server.path),
  };

  yield* invoke(absent, [...config, "guided"], 1, "unavailable");

  yield* invoke(server, [...config, "unknown"], 4, "missing");

  yield* invoke(server, [...begin.slice(0, -1), "unknown"], 4, "missing");
});

/** Verify explicit help succeeds and false-valued help options fail without starting execution. */
const verifyHelp = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);

  const requested = yield* terminal(server, ["start", "--help"]);

  /** The help text names the Tessera start command. */
  function expectStartHelpUsage(observed: string, expected: string) {
    expect(observed).toContain(expected);
  }

  expectStartHelpUsage((yield* requested.remaining).join("\n"), "tessera start");

  /** Start help exits with code zero, no signal, and no error output. */
  function expectCleanHelpExit(observed: CliExit, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectCleanHelpExit(yield* requested.exit, {
    code: 0,
    signal: null,
    stderr: "",
  });

  yield* invoke(server, ["start", "--no-help"], 2, "invalid");

  yield* invoke(server, [...begin, "--help=false"], 2, "invalid");

  yield* invoke(server, [...begin, "-h", "0"], 2, "invalid");
});

/** Verify start reports invalid input when the request body exceeds 64 KiB. */
const verifyRequestLimit = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);

  // Exceed the API's 64 KiB body limit without exceeding the Windows command line limit.
  const profile = "界".repeat(22000);

  yield* invoke(server, [...begin.slice(0, -1), profile], 2, "invalid");
});

/** Verify that start accepts an issue and that both issue reads answer with its run. */
const verifyIssueCommands = Effect.gen(
  /** Start from the sample issue, then read both views through the CLI. */
  function* readIssueViews() {
    const session = yield* setup;

    const servers = yield* issueServers();

    const lookup = servers.lookup(servers.github.alias);

    /** Read issues of the fixture host as the permitted caller. */
    function issues() {
      return issueSource(servers.host(), lookup);
    }

    Object.assign(session.guided, {
      issues,
    });

    const { server } = yield* listen(session);

    yield* invoke(server, [...begin, "--issue", lookup.reference]);

    const listed = yield* invoke(server, ["issue-runs", ...project, "--issue", lookup.reference]);

    const shown = yield* invoke(server, ["source", ...execution]);

    /** The list names the one run, and the source shows the current issue. */
    function expectIssueViews(runs: unknown, source: unknown) {
      expect(runs).toMatchObject({
        runs: [
          {
            runId: start.runId,
            executionId: start.executionId,
          },
        ],
      });

      expect(source).toMatchObject({
        current: true,
        issue: {
          number: 7,
        },
      });
    }

    expectIssueViews(listed, shown);
  },
);

/** Verify malformed arguments and endpoints fail validation while stale credentials fail authentication. */
const verifySession = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);

  yield* invoke(server, ["start", ...execution], 2, "invalid");

  yield* invoke(server, ["status", ...run, "--execution", "../plan"], 2, "invalid");

  yield* invoke(
    {
      ...server,
      origin: server.origin + "/unexpected",
    },
    begin,
    2,
    "invalid",
  );

  yield* invoke(
    {
      ...server,
      socket: "",
    },
    begin,
    2,
    "invalid",
  );

  const stale = {
    ...server,
  };

  yield* server.rotate();

  yield* invoke(stale, ["config", ...task], 3, "unauthorized");
});

/** Callers receive the local server connection and API methods after startup succeeds. */
type Api = Effect.Success<ReturnType<typeof listen>>;

/** Exit status and diagnostics collected after the CLI closes its output. */
type CliExit = Effect.Success<Effect.Success<ReturnType<typeof terminal>>["exit"]>;

/** Recover a lost start receipt, verify the run sequence, and return the original ticket. */
const recoverStart = Effect.fn(function* (api: Api) {
  const relay = yield* interruptedConnection(api.server);

  const receipt = yield* invoke(relay, begin);

  /** The relay confirms that the first start receipt never reached the client. */
  function expectLostStartReceipt(observed: boolean, expected: boolean) {
    expect(observed).toBe(expected);
  }

  expectLostStartReceipt(relay.lostReceipt(), true);

  const original = yield* api.start({
    payload: {
      ...start,
      profile: "guided",
    },
  });

  /** The recovered CLI receipt matches the API receipt for the same start request. */
  function expectOriginalStartReceipt(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectOriginalStartReceipt(receipt, original);

  const runKey = Struct.pick(start, ["projectId", "runId"]);

  /** The run stays at sequence 2 after the repeated start request. */
  function expectUnchangedRunSequence(observed: number, expected: number) {
    expect(observed).toBe(expected);
  }

  expectUnchangedRunSequence(
    (yield* api.snapshot({
      params: runKey,
    })).sequence,
    2,
  );

  return original.ticket;
});

/** Verify the operator sees waiting status and the lead sees the guided plan. */
const inspect = Effect.fn(function* (api: Api, lead: Api, ticket: Ticket) {
  /** The status command returns the original ticket, waiting phase, and no evidence. */
  function expectWaitingExecution(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectWaitingExecution(yield* invoke(api.server, ["status", ...execution]), {
    ticket,
    phase: "waiting",
    evidence: null,
  });

  const plan = yield* invoke(lead.server, ["plan", ...execution]);

  /** The lead receives the original plan, matching ticket, and guided profile. */
  function expectGuidedPlan(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  expectGuidedPlan(plan, {
    ticket,
    plan: initial.plan,
    profile: "guided",
  });
});

/** Build the approver's decision command for the supplied digest at cursor 1. */
function decision(
  digest: string,
  action:
    /** The caller chooses to approve the frozen execution plan. */
    | "approve"
    /** The caller chooses to reject the frozen execution plan. */
    | "reject",
) {
  return [
    "decide",
    ...execution,
    "--digest",
    digest,
    "--cursor",
    "1",
    "--actor",
    initial.approverId,
    "--request",
    "REQUEST-decision",
    "--action",
    action,
  ];
}

/** Verify the operator cannot approve, then return the lead's approval receipt. */
const approve = Effect.fn(function* (api: Api, lead: Api, ticket: Ticket) {
  const args = decision(ticket.digest, "approve");

  yield* invoke(api.server, args, 3, "forbidden");

  const receipt = yield* invoke(lead.server, args);

  /** The approval receipt carries the decision request ID and ticket at cursor 2. */
  function expectApprovalReceipt(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectApprovalReceipt(receipt, {
    requestId: "REQUEST-decision",
    ticket: {
      ...ticket,
      cursor: 2,
    },
  });

  return receipt;
});

/** Verify cancellation rejects cursor 1, accepts cursor 2, and leaves the execution cancelled. */
const cancel = Effect.fn(function* (api: Api, ticket: Ticket) {
  const args = [
    "cancel",
    ...execution,
    ...operator,
    "--request",
    "REQUEST-stop",
    "--digest",
    ticket.digest,
    "--cursor",
  ];

  yield* invoke(api.server, [...args, "1"], 5, "version");

  /** Cancellation at cursor 2 returns the stop request ID and ticket at cursor 3. */
  function expectCancellationReceipt(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectCancellationReceipt(yield* invoke(api.server, [...args, "2"]), {
    requestId: "REQUEST-stop",
    ticket: {
      ...ticket,
      cursor: 3,
    },
  });

  const params = Struct.pick(start, ["projectId", "runId", "executionId"]);

  /** The status API reports the execution as cancelled. */
  function expectCancelledExecution(observed: string, expected: string) {
    expect(observed).toBe(expected);
  }

  expectCancelledExecution(
    (yield* api.status({
      params,
    })).phase,
    "cancelled",
  );
});

/** Report whether the saved definition binds its agent work to OpenCode. */
const savedExecutor = Effect.fn(function* (digest: string) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`
    select definition::jsonb->'bindings' @> '[{"adapter":"opencode"}]' as bound
    from tessera_guided where digest=${digest}`;
});

/** The record under the clients' ticket names the launch's executor. */
function expectSavedExecutor(observed: readonly object[], expected: readonly object[]) {
  expect(observed).toEqual(expected);
}

/** Verify start recovery, approval permissions, cancellation cursors, and decision retries after cancellation. */
const verifyCommands = Effect.gen(function* () {
  const api = yield* listen(yield* setup);

  const lead = yield* listen(yield* approverSession());

  const ticket = yield* recoverStart(api);

  yield* inspect(api, lead, ticket);

  const approved = yield* approve(api, lead, ticket);

  yield* cancel(api, ticket);

  // Both clients acted on the record under this digest, so its executor choice survived the switch.
  expectSavedExecutor(yield* savedExecutor(ticket.digest), [
    {
      bound: true,
    },
  ]);

  // The original approval receipt survives cancellation. A changed action is not a retry.

  /** Repeating the approval after cancellation returns the original approval receipt. */
  function expectOriginalApprovalReceipt(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectOriginalApprovalReceipt(
    yield* invoke(lead.server, decision(ticket.digest, "approve")),
    approved,
  );

  yield* invoke(lead.server, decision(ticket.digest, "reject"), 5, "request");
});

/** Verify plan rejection returns an updated ticket and marks the execution as failed. */
const verifyRejection = Effect.gen(function* () {
  const api = yield* listen(yield* setup);

  const lead = yield* listen(yield* approverSession());

  const { ticket } = yield* api.start({
    payload: start,
  });

  const rejection = yield* invoke(lead.server, decision(ticket.digest, "reject"));

  const rejected = {
    ...ticket,
    cursor: 2,
  };

  /** The rejection receipt carries the decision request ID and ticket at cursor 2. */
  function expectRejectionReceipt(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectRejectionReceipt(rejection, {
    requestId: "REQUEST-decision",
    ticket: rejected,
  });

  /** The operator sees the rejection ticket, failed status, and no evidence. */
  function expectFailedExecution(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectFailedExecution(yield* invoke(api.server, ["status", ...execution]), {
    ticket: rejected,
    phase: "failed",
    evidence: null,
  });
});

const watch = ["watch", ...run];

const id = "PROJECT-a:RUN-guided:2";

const cancelled = {
  event: "progress",
  id: "PROJECT-a:RUN-guided:3",
  data: {
    schemaVersion: 1,
    projectId: start.projectId,
    runId: start.runId,
    executionId: start.executionId,
    sequence: 3,
    kind: "ExecutionCancelled",
  },
};

/** Verify watch reconnects once, supports explicit resumption, and stops when credentials rotate. */
const verifyWatch = Effect.gen(function* () {
  const api = yield* listen(yield* setup);

  const { ticket } = yield* api.start({
    payload: start,
  });

  const relay = yield* interruptedConnection(api.server);

  const stream = yield* terminal(relay, watch);

  /** The initial snapshot and its event ID both identify run sequence 2. */
  function expectInitialWatchSnapshot(observed: unknown, expected: object) {
    expect(observed).toMatchObject(expected);
  }

  expectInitialWatchSnapshot(yield* stream.next, {
    event: "snapshot",
    id,
    data: {
      sequence: 2,
    },
  });

  relay.cut();

  // An attachment at the last printed ID is ready, not a second snapshot.

  /** The reconnected stream signals readiness instead of repeating the snapshot. */
  function expectReadyAfterReconnect(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectReadyAfterReconnect(yield* stream.next, {
    event: "ready",
    data: {},
  });

  yield* api.control({
    payload: control(ticket, "cancel"),
  });

  /** The reconnected watch emits a cancellation progress event at sequence 3. */
  function expectLiveCancellationEvent(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectLiveCancellationEvent(yield* stream.next, cancelled);

  // The automatic reconnect budget has already been spent.
  yield* api.server.rotate();

  yield* stopped(stream, 1, "unavailable");

  const resumed = yield* terminal(api.server, [...watch, "--after", id]);

  /** The resumed watch first replays the cancellation event at sequence 3. */
  function expectReplayedCancellationEvent(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectReplayedCancellationEvent(yield* resumed.next, cancelled);

  yield* api.server.rotate();

  yield* stopped(resumed, 3, "unauthorized");
});

/** Verify watch rejects foreign or future cursors and requires permission for valid ones. */
const verifyResumeGuards = Effect.gen(function* () {
  const binding = yield* setup;

  const api = yield* listen(binding);

  const denied = yield* listen({
    ...binding,
    /** Deny every permission request on this local API server. */
    allow: () => false,
  });

  yield* api.start({
    payload: start,
  });

  const after = [...watch, "--after"];

  yield* invoke(api.server, [...after, "PROJECT-a:RUN-other:2"], 2, "invalid");

  yield* invoke(api.server, [...after, "PROJECT-a:RUN-guided:3"], 2, "invalid");

  yield* invoke(denied.server, [...after, id], 3, "forbidden");
});

/** Verify authorized readers receive Base64 evidence while the lead gets a missing response. */
const verifyEvidence = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);

  const lead = yield* listen(yield* approverSession());

  const { digest, ownerId } = yield* storeArtifact(owner, Uint8Array.of(0, 1, 255, 128), 60);

  const evidence = ["evidence", ...project, "--owner", ownerId, "--digest", digest];

  /** The authorized reader receives the owner ID, digest, and Base64-encoded artifact bytes. */
  function expectEncodedEvidence(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectEncodedEvidence(yield* invoke(server, evidence), {
    ownerId,
    digest,
    base64: "AAH/gA==",
  });

  yield* invoke(lead.server, evidence, 4, "missing");
});

/** Remove the endpoint directory after its server has stopped. */
function removePlace(place: Awaited<ReturnType<typeof fixture>>) {
  return Effect.sync(place.remove);
}

const receipt = {
  requestId: start.requestId,
  ticket: {
    ...Struct.pick(start, ["projectId", "runId", "executionId"]),
    digest: "a".repeat(64),
    cursor: 1,
  },
};

/** Answer every start request with the receipt bytes supplied by the scenario. */
const serveReceipt = Effect.fn(function* (sent: (wire: Buffer) => Buffer) {
  const { settings } = yield* Effect.acquireRelease(Effect.promise(fixture), removePlace);

  const requests: string[] = [];

  const server = yield* serveLocal(
    settings,
    /** Record the request, then declare the whole receipt whatever bytes are sent. */
    async function answerStart(request, response) {
      requests.push(await text(request));

      const wire = Buffer.from(JSON.stringify(receipt));

      response.writeHead(200, {
        "content-type": "application/json",
        "content-length": wire.length,
        connection: "close",
      });

      response.end(sent(wire));
    },
  );

  return {
    server,
    requests,
    ipc: {
      ...server,
      socket: server.path,
    },
  };
});

/** Require the number of start requests that reached the server so far. */
function expectRequestCount(observed: readonly string[], expected: number) {
  expect(observed).toHaveLength(expected);
}

/** Verify a whole IPC receipt needs one request and a missing endpoint never reaches TCP. */
const verifyWholeReceipt = Effect.gen(function* () {
  const { server, requests, ipc } = yield* serveReceipt(
    /** Send the declared receipt in full. */
    function sendWhole(wire) {
      return wire;
    },
  );

  /** The CLI prints the receipt exactly as the server sent it. */
  function expectPrintedReceipt(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectPrintedReceipt(yield* invoke(ipc, begin), receipt);

  expectRequestCount(requests, 1);

  const absent = {
    ...server,
    socket: missingSocket(server.path),
  };

  yield* invoke(absent, begin, 1, "unavailable");

  expectRequestCount(requests, 1);
});

/** Verify a receipt without its last byte fails after one identical retry and prints nothing. */
const verifyTruncatedReceipt = Effect.gen(function* () {
  const { requests, ipc } = yield* serveReceipt(
    /** Withhold one declared byte on every attempt. */
    function withholdLastByte(wire) {
      return wire.subarray(0, -1);
    },
  );

  yield* invoke(ipc, begin, 1, "unavailable");

  expectRequestCount(requests, 2);

  /** The retry repeats the same command identity, so the server can recognize a committed command. */
  function expectSameCommand(observed: unknown, expected: unknown) {
    expect(observed).toBe(expected);
  }

  expectSameCommand(requests[1], requests[0]);
});

/** Name a PDF that the import accepts. The mark keeps its bytes distinct. */
function paper(mark: string) {
  return Buffer.from(
    `%PDF-1.7\n%${mark}\n1 0 obj\n<< /Type /Page >>\nendobj\nstartxref\n9\n%%EOF\n`,
  );
}

/** Create a working directory that the scope removes. */
const workingDirectory = Effect.acquireRelease(
  Effect.promise(
    /** Make a fresh directory under the system temporary directory. */
    function makeDirectory() {
      return mkdtemp(join(tmpdir(), "tessera-cli-import-"));
    },
  ),

  /** Remove the directory with its files. */
  function removeDirectory(directory) {
    return Effect.promise(
      /** Delete the whole tree. */
      function deleteTree() {
        return rm(directory, {
          recursive: true,
          force: true,
        });
      },
    );
  },
);

/** Create a working directory that holds one file. */
const directoryWith = Effect.fn(function* (name: string, bytes: Buffer) {
  const directory = yield* workingDirectory;

  yield* Effect.promise(
    /** Write the file of the scenario. */
    function writeSample() {
      return writeFile(join(directory, name), bytes);
    },
  );

  return directory;
});

/** Run the real CLI in one working directory and collect both streams. */
function runIn(server: Connection, cwd: string, args: readonly string[]) {
  /** Spawn the CLI with the session alone and wait until both streams close. */
  async function collect() {
    // The CLI refuses a working directory whose settings could reach its process.
    const command = [...launchArguments, join(import.meta.dirname, "api/cli.ts"), ...args];

    const child = spawn(process.execPath, command, {
      cwd,
      env: {
        TESSERA_ORIGIN: server.origin,
        TESSERA_TOKEN: Redacted.value(server.token),
      },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15000,
    });

    /** Keep the exit code beside the diagnostics. */
    function describeExit([code]: unknown[], stderr: string) {
      return {
        code,
        stderr,
      };
    }

    const [stdout, exit] = await Promise.all([text(child.stdout), childExit(child, describeExit)]);

    return {
      ...exit,
      stdout,
    };
  }

  return Effect.promise(collect);
}

/** Collect the result of one CLI run. */
type Run = Effect.Success<ReturnType<typeof runIn>>;

/** Import one file of the working directory into the project of the fixture. */
function importIn(server: Connection, cwd: string, path: string) {
  return runIn(server, cwd, ["import", path, ...project]);
}

/** The import printed one line with the reference, type and size of exactly these bytes. */
function expectReference(run: Run, bytes: Buffer) {
  expect(run.stderr).toBe("");

  expect(run.code).toBe(0);

  expect(run.stdout.endsWith("\n")).toBe(true);

  expect(run.stdout.trimEnd()).not.toContain("\n");

  expect(JSON.parse(run.stdout)).toStrictEqual({
    reference: `${start.actorId}/${sha256(bytes)}`,
    type: "application/pdf",
    size: bytes.length,
  });
}

/** The refusal is the usual one and neither stream repeats the path. */
function expectImportRefused(run: Run, path: string) {
  expect(run).toStrictEqual({
    code: 2,
    stderr: '{"error":"invalid"}\n',
    stdout: "",
  });

  expect(run.stderr + run.stdout).not.toContain(path);
}

/** Read every stored artifact and audit entry as text. */
const storedRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const artifacts = yield* sql`select row_to_json(t)::text as row from tessera_artifacts t`;

  const audit = yield* sql`select row_to_json(t)::text as row from tessera_audit t`;

  return JSON.stringify({
    artifacts,
    audit,
  });
});

/** The rows record the content, and no part of the path that named it. */
function expectNoPath(rows: string, digest: string, parts: readonly string[]) {
  expect(rows).toContain(digest);

  for (const part of parts) {
    expect(rows).not.toContain(part);
  }
}

/** Import one relative path from two directories, then refuse a path outside of them. */
const verifyImport = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);

  const name = "private-marker-name.pdf";

  const first = paper("first");

  const second = paper("second");

  const here = yield* directoryWith(name, first);

  const there = yield* directoryWith(name, second);

  expectReference(yield* importIn(server, here, name), first);

  expectReference(yield* importIn(server, there, name), second);

  const outside = join(there, name);

  expectImportRefused(yield* importIn(server, here, outside), outside);

  expectNoPath(yield* storedRows, sha256(first), [name, basename(here), basename(there)]);
});

/** Frame one PNG chunk with its length, name and CRC. */
function pngChunk(name: string, data: Uint8Array) {
  const body = Buffer.concat([Buffer.from(name), data]);

  const frame = Buffer.alloc(body.length + 8);

  frame.writeUInt32BE(data.length, 0);

  body.copy(frame, 4);

  frame.writeUInt32BE(crc32(body), body.length + 4);

  return frame;
}

/** Build a one-pixel gray PNG. */
function picture() {
  const header = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0]);

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(Buffer.from([0, 0]))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Count the stored artifacts, those of the fixture included. */
const artifactRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const artifacts = yield* sql`select digest from tessera_artifacts`;

  return artifacts.length;
});

/** The refused import added nothing, and the accepted one added its file. */
function expectStoredArtifacts(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

/** Pass the check of the client with a name that lies about the content. */
const verifyServerRefusal = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);

  const name = "sample.pdf";

  const lying = yield* directoryWith(name, picture());

  const before = yield* artifactRows;

  expectImportRefused(yield* importIn(server, lying, name), name);

  expectStoredArtifacts(yield* artifactRows, before);

  const document = paper("accepted");

  const honest = yield* directoryWith(name, document);

  expectReference(yield* importIn(server, honest, name), document);

  expectStoredArtifacts(yield* artifactRows, before + 1);
});

/** The plan lists the inputs as the flags named them. */
function expectPlannedInputs(observed: unknown, expected: readonly object[]) {
  expect(observed).toHaveProperty("inputs", expected);
}

/** Start with two references and read their order from the plan. */
const verifyStartInputs = Effect.gen(function* () {
  const { server } = yield* listen(yield* setup);

  const lead = yield* listen(yield* approverSession());

  const samples = [paper("one"), paper("two")];

  /** Order by falling digest, so that a sorted list would differ. */
  function byFallingDigest(left: Buffer, right: Buffer) {
    return sha256(right).localeCompare(sha256(left));
  }

  samples.sort(byFallingDigest);

  const flags: string[] = [];

  const planned: object[] = [];

  for (const [index, bytes] of samples.entries()) {
    const directory = yield* directoryWith("sample.pdf", bytes);

    expectReference(yield* importIn(server, directory, "sample.pdf"), bytes);

    const required = index === 0;

    const mode = required ? "required" : "optional";

    flags.push("--input", `${start.actorId}/${sha256(bytes)}:${mode}`);

    planned.push({
      digest: sha256(bytes),
      type: "application/pdf",
      required,
    });
  }

  yield* invoke(server, [...begin, ...flags]);

  expectPlannedInputs(yield* invoke(lead.server, ["plan", ...execution]), planned);
});

/** Refuse malformed references before any request, and send a well formed one. */
const verifyReferenceForm = Effect.gen(function* () {
  const { requests, ipc } = yield* serveReceipt(
    /** Send the declared receipt in full. */
    function sendWhole(wire) {
      return wire;
    },
  );

  const digest = "a".repeat(64);

  const malformed = [
    digest,
    `${start.actorId}/${digest}`,
    `${start.actorId}/${digest}:maybe`,
    `${start.actorId}/abc:required`,
  ];

  for (const reference of malformed) {
    yield* invoke(ipc, [...begin, "--input", reference], 2, "invalid");
  }

  expectRequestCount(requests, 0);

  yield* invoke(ipc, [...begin, "--input", `${start.actorId}/${digest}:required`]);

  expectRequestCount(requests, 1);
});

test(
  "refuse a malformed input reference before a request",
  /** The CLI judges the form of each reference itself. */
  function refuseMalformedReferences() {
    return Effect.runPromise(Effect.scoped(verifyReferenceForm));
  },
  30000,
);

test(
  "accept a whole IPC receipt after one request and never fall back to TCP",
  /** The CLI finishes on a whole receipt even though the Windows relay then disconnects. */
  function acceptWholeIpcReceipt() {
    return Effect.runPromise(Effect.scoped(verifyWholeReceipt));
  },
  20000,
);

test(
  "fail after one identical retry when an IPC receipt lacks its last byte",
  /** The CLI reports a truncated receipt as unavailable instead of printing part of it. */
  function rejectTruncatedIpcReceipt() {
    return Effect.runPromise(Effect.scoped(verifyTruncatedReceipt));
  },
  20000,
);

postgresSuite(
  "Terminal commands over the local API",
  /** Terminal commands resolve profiles, control executions, stream progress, and retrieve evidence locally. */
  function exerciseLocalApiCommands({ database }) {
    /** Run the scoped test with the database and return its completion promise. */
    function check<E>(
      program: Effect.Effect<
        void,
        E,
        /** The database runtime supplies a SQL client for test queries. */
        | SqlClient.SqlClient
        /** The test runner supplies a scope for releasing resources when the program finishes. */
        | Scope.Scope
      >,
    ) {
      return database().runPromise(Effect.scoped(program));
    }

    test(
      "resolve the selected profile over IPC without falling back to TCP",

      /** The CLI resolves the selected profile over IPC without falling back to TCP. */
      function resolveProfileOverIpc() {
        return check(verifySelection);
      },
      30000,
    );

    test(
      "show help only on request and reject false-valued help without running start",

      /** Explicit help shows start usage, while false-valued help flags fail without starting execution. */
      function rejectFalseHelpFlags() {
        return check(verifyHelp);
      },
      15000,
    );

    test(
      "classify an oversized start payload as invalid input",

      /** The CLI reports invalid input and exits with code 2 for oversized start requests. */
      function rejectOversizedStartRequest() {
        return check(verifyRequestLimit);
      },
      15000,
    );

    test(
      "reject invalid local settings, unsafe arguments and stale credentials",

      /** The CLI rejects invalid connection settings, unsafe arguments, and stale credentials. */
      function rejectInvalidLocalSessions() {
        return check(verifySession);
      },
      20000,
    );

    test(
      "recover a lost receipt and apply only authorized decisions and current cancellations",

      /** The CLI recovers lost start receipts, restricts approvals, and rejects stale cancellation requests. */
      function recoverStartAndEnforcePermissions() {
        return check(verifyCommands);
      },
      30000,
    );

    test(
      "reject the frozen plan and return the terminal ticket to the operator",

      /** After plan rejection, the operator sees failed status and the final ticket. */
      function rejectFrozenPlan() {
        return check(verifyRejection);
      },
      15000,
    );

    test(
      "resume JSON Lines from the last written ID and stop on credential loss",

      /** Watch resumes JSON Lines after the last printed ID and stops on credential loss. */
      function resumeWatchAfterInterruption() {
        return check(verifyWatch);
      },
      20000,
    );

    test(
      "reject foreign and future cursors and require permission even with a valid ID",

      /** Watch rejects foreign and future cursors and requires permission even for valid IDs. */
      function enforceWatchResumePermissions() {
        return check(verifyResumeGuards);
      },
      15000,
    );

    test(
      "return binary evidence as JSON only to its authorized reader",

      /** Only the authorized reader receives binary evidence as Base64 inside JSON. */
      function restrictBinaryEvidenceAccess() {
        return check(verifyEvidence);
      },
      15000,
    );

    test(
      "import a file of the working directory without sending its path",

      /** Each directory gives its own reference, and a refusal names no path. */
      function importWithoutPath() {
        return check(verifyImport);
      },
      30000,
    );

    test(
      "report a file that the server refuses as invalid and store nothing",

      /** The client judges the name alone, so the refusal of the content comes from the server. */
      function refuseContentAtServer() {
        return check(verifyServerRefusal);
      },
      30000,
    );

    test(
      "start with inputs in the order of the flags",

      /** The plan shows the references as the command line gave them. */
      function startWithOrderedInputs() {
        return check(verifyStartInputs);
      },
      30000,
    );

    test(
      "start from an issue, list its runs and show the source",

      /** The CLI carries the issue reference on start and reads both issue views. */
      function startAndReadIssue() {
        return check(verifyIssueCommands);
      },
      20000,
    );
  },
);

/** Open a run that waits in its native session and serve it to the CLI of its first client. */
const openTerminal = Effect.gen(
  /** Start the run, then listen with the session of the first client. */
  function* openDecisionTerminal() {
    const world = yield* openWorld;

    const { server } = yield* listen(world.first);

    return {
      ...world,
      server,
    };
  },
);

const listing = ["decision", "list", ...execution];

/** Name the reply command for one seen decision, without the reply itself. */
function answerCommand(
  { decisionId }: Pick<Seen, "decisionId">,
  requestId: string,
  executionId: string = start.executionId,
) {
  return [
    "decision",
    "answer",
    ...run,
    "--execution",
    executionId,
    "--decision",
    decisionId,
    "--request",
    requestId,
  ];
}

/** Build a whole reply command, which carries the digest that the client has seen. */
function answering(
  seen: Pick<
    Seen,
    /** Name the decision. */
    | "decisionId"
    /** Name the content that the client has read. */
    | "seen"
  >,
  requestId: string,
  flags: readonly string[],
  executionId: string = start.executionId,
) {
  return [...answerCommand(seen, requestId, executionId), "--seen", seen.seen, ...flags];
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

/** The command printed this value. */
function expectPrinted(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Copy a value as a client reads it from one line of JSON. */
function asJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

/** List through the CLI, answer the colour question and repeat the same command. */
const verifyListAndAnswer = Effect.gen(
  /** The CLI shows the view of the client, and a repeat returns the first receipt. */
  function* listThenAnswerTwice() {
    const world = yield* openTerminal;

    askColour(world);

    const listed = yield* invoke(world.server, listing);

    expectPrinted(listed, asJson(yield* listPending(world.first, key)));

    const waiting = yield* pendingOf(world.first);

    const args = answering(waiting, "REQUEST-colour", ["--value", "colour=red"]);

    const answered = yield* invoke(world.server, args);

    const repeated = yield* invoke(world.server, args);

    expectPrinted(answered, receiptOf(waiting.decisionId, "REQUEST-colour", red));

    expectPrinted(repeated, answered);

    expectSent(world.controlled.sent(), [red]);
  },
);

/** Describe a flag that is a whole reply of its own. */
type FlagRow = {
  /** Name the flag. */
  readonly flag: string;

  /** Open the native request that takes this reply. */
  readonly ask: (world: World) => unknown;

  /** Describe what the request shows, so that its decision can be picked. */
  readonly shown: Shown;

  /** Supply the reply that the native side must receive. */
  readonly reply: Reply;
};

const flagRows: readonly FlagRow[] = [
  {
    flag: "--allow-once",
    ask: askPush,
    shown: pushPermission,
    reply: once,
  },
  {
    flag: "--reject",
    ask: askPush,
    shown: pushPermission,
    reply: {
      kind: "permission",
      decision: "reject",
    },
  },
  {
    flag: "--dismiss",
    ask: askColour,
    shown: colourQuestion,
    reply: dismiss,
  },
];

/** Answer one request with a single flag. */
const verifyFlag = Effect.fn(
  /** The flag alone names the kind and the content of the reply. */
  function* sendFlag({ flag, ask, shown, reply }: FlagRow) {
    const world = yield* openTerminal;

    ask(world);

    const waiting = yield* pendingOf(world.first, shown);

    const printed = yield* invoke(world.server, answering(waiting, "REQUEST-flag", [flag]));

    expectPrinted(printed, receiptOf(waiting.decisionId, "REQUEST-flag", reply));

    expectSent(world.controlled.sent(), [reply]);
  },
);

/** Send two entries for a field that takes one choice. */
const verifyEntriesOfSingleField = Effect.gen(
  /** The server judges the list against the request and refuses it without effect. */
  function* refuseList() {
    const world = yield* openTerminal;

    askColour(world);

    const waiting = yield* pendingOf(world.first);

    const flags = ["--item", "colour=red", "--item", "colour=blue"];

    yield* invoke(world.server, answering(waiting, "REQUEST-list", flags), 5, "invalid");

    expectSent(world.controlled.sent(), []);

    expectStates(yield* storedStates, ["pending"]);
  },
);

/** Ask a question with these fields, then answer it with these flags through the CLI. */
const answerOwnQuestion = Effect.fn(
  /** Return what the native side received. */
  function* askThenAnswer(fields: readonly [Field, ...Field[]], flags: readonly string[]) {
    const world = yield* openTerminal;

    const shown: Shown = {
      kind: "question",
      title: "Tell more.",
      fields,
    };

    world.controlled.ask({
      source: "opencode",
      session: "native-session",
      request: "question-own",
      shown,
    });

    const waiting = yield* pendingOf(world.first, shown);

    yield* invoke(world.server, answering(waiting, "REQUEST-own", flags));

    return world.controlled.sent();
  },
);

/** Name a field that takes any text. */
function freeField(key: string, many: boolean): Field {
  return {
    key,
    label: key,
    choices: [],
    freeText: true,
    many,
  };
}

/** Send a text that holds the separator, quotes and a line end. */
const verifyExactText = Effect.gen(
  /** Only the first `=` separates the key, and nothing of the text is changed. */
  function* keepText() {
    const text = "a=b \"double\" 'single'\n  second line ";

    const sent = yield* answerOwnQuestion([freeField("note", false)], ["--value", `note=${text}`]);

    expectSent(sent, [
      {
        kind: "answer",
        values: {
          note: text,
        },
      },
    ]);
  },
);

/** Describe the list flags of one reply and what they stand for. */
type ItemRow = {
  /** Name the situation. */
  readonly name: string;

  /** Supply the flags of the reply. */
  readonly flags: readonly string[];

  /** Supply the values that the native side must receive. */
  readonly values: Readonly<Record<string, string | readonly string[]>>;
};

const itemRows: readonly ItemRow[] = [
  {
    name: "one entry",
    flags: ["--item", "size=S", "--value", "note=soon"],
    values: {
      size: ["S"],
      note: "soon",
    },
  },
  {
    name: "two entries",
    flags: ["--item", "size=S", "--value", "note=soon", "--item", "size=M"],
    values: {
      size: ["S", "M"],
      note: "soon",
    },
  },
];

/** Send list entries beside a single text. */
const verifyItems = Effect.fn(
  /** Each entry of one key joins its list in order, also a list of one. */
  function* sendItems({ flags, values }: ItemRow) {
    const sent = yield* answerOwnQuestion(
      [freeField("size", true), freeField("note", false)],
      flags,
    );

    expectSent(sent, [
      {
        kind: "answer",
        values,
      },
    ]);
  },
);

/** List the reply flags that name no single reply. */
const wrongReplies: readonly (readonly string[])[] = [
  [],
  ["--value", "colour=red", "--dismiss"],
  ["--allow-once", "--reject"],
  ["--value", "colour"],
  ["--value", "=red"],
  ["--value", "colour=red", "--value", "colour=blue"],
  ["--value", "colour=red", "--item", "colour=blue"],
  ["--value", "colour=red", "--allow-always"],
];

/** Make wrong calls, then one sound call for the same decision. */
const verifyWrongCalls = Effect.gen(
  /** A wrong call ends before it can claim the decision, so the sound one is still accepted. */
  function* refuseWrongCalls() {
    const world = yield* openTerminal;

    askColour(world);

    const waiting = yield* pendingOf(world.first);

    for (const flags of wrongReplies) {
      yield* invoke(world.server, answering(waiting, "REQUEST-wrong", flags), 2, "invalid");
    }

    const unseen = [...answerCommand(waiting, "REQUEST-wrong"), "--value", "colour=red"];

    yield* invoke(world.server, unseen, 2, "invalid");

    expectSent(world.controlled.sent(), []);

    expectStates(yield* storedStates, ["pending"]);

    const sound = answering(waiting, "REQUEST-wrong", ["--value", "colour=red"]);

    const printed = yield* invoke(world.server, sound);

    expectPrinted(printed, receiptOf(waiting.decisionId, "REQUEST-wrong", red));
  },
);

/** Run a command to its end and collect everything that it printed. */
const ending = Effect.fn(
  /** Read standard output before the exit. */
  function* runToEnd(server: Connection, args: string[]) {
    const child = yield* terminal(server, args);

    const output = yield* child.remaining;

    return {
      output,
      ...(yield* child.exit),
    };
  },
);

/** How every command about an execution that the caller cannot see ends. */
const unseenEnding = {
  output: [],
  code: 4,
  signal: null,
  stderr: '{"error":"missing"}\n',
};

/** The hidden and the unknown execution end alike, without a word about the question. */
function expectSameEnding(observed: object) {
  expect(observed).toStrictEqual({
    hiddenList: unseenEnding,
    unknownList: unseenEnding,
    hiddenAnswer: unseenEnding,
    unknownAnswer: unseenEnding,
  });
}

/** Withdraw the grant, then compare the real execution with one that does not exist. */
const verifyHiddenExecution = Effect.gen(
  /** A caller without access learns nothing, also not that the decision exists. */
  function* hideExecution() {
    const world = yield* openWorld;

    const grant = sessionGrant();

    const { server } = yield* listen({
      ...world.first,
      allow: grant.allow,
    });

    askColour(world);

    const waiting = yield* pendingOf(world.first);

    grant.revoke();

    const unknown = "EXEC-unknown";

    const flags = ["--value", "colour=red"];

    const hiddenList = yield* ending(server, listing);

    const unknownList = yield* ending(server, ["decision", "list", ...run, "--execution", unknown]);

    const hiddenAnswer = yield* ending(server, answering(waiting, "REQUEST-hidden", flags));

    const unknownAnswer = yield* ending(
      server,
      answering(waiting, "REQUEST-unknown", flags, unknown),
    );

    expectSameEnding({
      hiddenList,
      unknownList,
      hiddenAnswer,
      unknownAnswer,
    });

    expectSent(world.controlled.sent(), []);

    expectStates(yield* storedStates, ["pending"]);
  },
);

postgresSuite(
  "pending decisions in the terminal",
  /** Read and answer native requests through the real CLI against PostgreSQL. */
  function exerciseDecisionCommands({ database }) {
    /** Run one scoped scenario on the database. */
    function check<E>(
      program: Effect.Effect<
        void,
        E,
        /** The database runtime supplies a SQL client. */
        | SqlClient.SqlClient
        /** The scope releases the server and the CLI processes. */
        | Scope.Scope
      >,
    ) {
      return database().runPromise(Effect.scoped(program));
    }

    test(
      "list the pending view and answer a question once",
      /** The same command again prints the same receipt and sends nothing. */
      function listAndAnswer() {
        return check(verifyListAndAnswer);
      },
      30000,
    );

    test.for(flagRows)(
      "send the reply that $flag names",
      {
        timeout: 30000,
      },
      /** Each flag without a value is one kind of reply. */
      function sendNamedReply(row) {
        return check(verifyFlag(row));
      },
    );

    test(
      "refuse two entries for a field that takes one choice",
      /** The refusal of the server ends with code 5 and leaves the decision pending. */
      function refuseEntries() {
        return check(verifyEntriesOfSingleField);
      },
      30000,
    );

    test(
      "send a text with separators, quotes and a line end unchanged",
      /** The native side receives exactly the text of the argument. */
      function sendExactText() {
        return check(verifyExactText);
      },
      30000,
    );

    test.for(itemRows)(
      "send list entries as a list with $name",
      {
        timeout: 30000,
      },
      /** A list flag makes a list, also for one entry. */
      function sendList(row) {
        return check(verifyItems(row));
      },
    );

    test(
      "refuse a call that names no single reply before a request",
      /** No wrong call claims the decision or reaches the native side. */
      function refuseWrongForms() {
        return check(verifyWrongCalls);
      },
      60000,
    );

    test(
      "end alike for a hidden and an unknown execution",
      /** Lost access prints no question, choice or identifier. */
      function hideAfterRevoke() {
        return check(verifyHiddenExecution);
      },
      30000,
    );
  },
);
