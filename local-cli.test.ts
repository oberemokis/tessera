import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { crc32, deflateSync } from "node:zlib";
import {
  type Duration,
  Effect,
  Option,
  Redacted,
  Result,
  Schedule,
  Schema as S,
  type Scope,
  Struct,
} from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { childExit, type Connection, interruptedConnection, terminal } from "./api/cli-fixture.ts";
import { fixture } from "./api/local-fixture.ts";
import { serveLocal } from "./api/local-server.ts";
import { Receipt } from "./api/operations.ts";
import type { Field, Reply, Shown } from "./core/decision.ts";
import type { Run as GuidedRun, Ticket } from "./core/guided.ts";
import { sha256 } from "./digest.ts";
import {
  approverClient,
  completedSession,
  launch,
  operatorClient,
  repository,
} from "./guided-fixture.ts";
import { type GuidedHost, readGuided, stepGuided } from "./guided.ts";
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
import { issueServers, plainComment } from "./memory/repository-issue-fixture.ts";
import { issueSource } from "./memory/repository-issue.ts";
import { createRegistry, type Executor, type Registration } from "./runtime/adapters.ts";
import { claudeInstallation } from "./runtime/claude-fixture.ts";
import { liveInstallation, liveProgram, type LiveSession } from "./runtime/claude-live-fixture.ts";
import { claudeStore } from "./runtime/claude-store.ts";
import { type ClaudeOptions, claudeExecutor } from "./runtime/claude.ts";
import type { SentReply } from "./runtime/decisions.ts";
import { migrateOperations } from "./runtime/operations.ts";
import { fixture as serviceFixture } from "./runtime/service-fixture.ts";
import { migrate } from "./state/migrations.ts";
import { storeArtifact } from "./state/postgres-artifacts.ts";
import { postgresSuite } from "./state/postgres-fixture.ts";
import { migrateGuided } from "./state/postgres-guided.ts";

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

/** Serve a session that reads the sample issue of the GitHub server. */
const serveIssues = Effect.fn(
  /** Connect the issue source before the listener starts. */
  function* connectAndServe() {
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

    const api = yield* listen(session);

    return {
      api,
      servers,
      reference: lookup.reference,
    };
  },
);

/** Name the execution of the fixture start, as the API reads it. */
const startedExecution = Struct.pick(start, ["projectId", "runId", "executionId"]);

/**
 * Hold a cursor sequence, a C1 control, a right-to-left override and a line separator between words
 * of two scripts.
 */
const hostileText = "Keep \u001b[2J the \u009b31m widget \u202e colour \u2028 Цвет 色";

/** Name each control character of the hostile text with its visible form. */
const hostileForms = [
  {
    raw: "\u001b",
    shown: "\\u001b",
  },
  {
    raw: "\u009b",
    shown: "\\u009b",
  },
  {
    raw: "\u202e",
    shown: "\\u202e",
  },
  {
    raw: "\u2028",
    shown: "\\u2028",
  },
];

/** The printed line holds no control character, shows each escaped and keeps the letters. */
function expectEscapedLine(line: string) {
  for (const { raw, shown } of hostileForms) {
    expect(line).not.toContain(raw);

    expect(line).toContain(shown);
  }

  expect(line).toContain("colour");

  expect(line).toContain("Цвет 色");
}

/** The API answer keeps the hostile title, description line and comment line unchanged. */
function expectHostileQuotes(observed: unknown) {
  expect(observed).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        part: "summary",
        quote: hostileText,
      }),
      expect.objectContaining({
        part: "description",
        quote: hostileText,
      }),
      expect.objectContaining({
        part: "comment",
        quote: hostileText,
      }),
    ]),
  );
}

/** The parsed line of the terminal is the answer of the API. */
function expectParsedAnswer(line: string, answered: unknown) {
  expect(JSON.parse(line)).toEqual(asJson(answered));
}

/** Print an issue whose texts try to change what the terminal shows. */
const verifyTerminalEscaping = Effect.gen(
  /** Compare the raw line of the CLI with the answer of the API. */
  function* printHostileIssue() {
    const { api, servers, reference } = yield* serveIssues();

    servers.github.update({
      title: hostileText,
      description: hostileText,
      comments: [plainComment(7101, hostileText)],
    });

    yield* invoke(api.server, [...begin, "--issue", reference]);

    const directory = yield* workingDirectory;

    const printed = yield* runIn(api.server, directory, ["source", ...execution]);

    const answered = yield* api.runSource({
      params: startedExecution,
    });

    expectEscapedLine(printed.stdout.trimEnd());

    expectHostileQuotes(answered.brief.statements);

    expectParsedAnswer(printed.stdout, answered);
  },
);

/** Build the removal command for the execution of the fixture start. */
function removal(requestId: string, reason: string) {
  return ["remove-source", ...execution, "--request", requestId, "--reason", reason];
}

/** The receipt names the execution, the removed content and the time, and no reason. */
function expectRemovalReceipt(
  observed: unknown,
  captured: {
    /** Name the version that was shown before the removal. */
    readonly version: string;
  },
) {
  expect(observed).toStrictEqual({
    runId: start.runId,
    executionId: start.executionId,
    contentVersion: captured.version,
    sourceDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
    removedAt: expect.any(Number),
  });
}

/** Start from the sample issue and remove its captured text through the CLI. */
const verifyRemovalCommand = Effect.gen(
  /** Remove once, repeat the command, then ask with another reason. */
  function* removeThroughCli() {
    const { api, reference } = yield* serveIssues();

    yield* invoke(api.server, [...begin, "--issue", reference]);

    const captured = yield* api.runSource({
      params: startedExecution,
    });

    const command = removal("REQUEST-removal", "The issue held a secret.");

    const removed = yield* invoke(api.server, command);

    yield* invoke(api.server, ["source", ...execution], 4, "missing");

    const repeated = yield* invoke(api.server, command);

    yield* invoke(api.server, removal("REQUEST-removal", "Another reason."), 5, "request");

    expectRemovalReceipt(removed, captured);

    expectPrinted(repeated, removed);
  },
);

/** The refused commands removed nothing, so the source shows the captured version. */
function expectKeptSource(observed: unknown, version: string) {
  expect(observed).toMatchObject({
    version,
  });
}

/** Send a blank and an overlong reason, then the longest one that is accepted. */
const verifyRemovalReason = Effect.gen(
  /** Read the source between the refused commands and the accepted one. */
  function* judgeReasons() {
    const { api, reference } = yield* serveIssues();

    yield* invoke(api.server, [...begin, "--issue", reference]);

    const captured = yield* api.runSource({
      params: startedExecution,
    });

    for (const reason of ["   ", "r".repeat(501)]) {
      yield* invoke(api.server, removal("REQUEST-removal", reason), 2, "invalid");
    }

    const kept = yield* invoke(api.server, ["source", ...execution]);

    const removed = yield* invoke(api.server, removal("REQUEST-removal", "r".repeat(500)));

    expectKeptSource(kept, captured.version);

    expectRemovalReceipt(removed, captured);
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

/** A digest of no stored record is refused, and the same approval without it passes. */
const verifySourceDigestOption = Effect.gen(
  /** Name a digest for a run without an issue, then approve without one. */
  function* approveWithAndWithoutDigest() {
    const api = yield* listen(yield* setup);

    const lead = yield* listen(yield* approverSession());

    const { ticket } = yield* api.start({
      payload: start,
    });

    const args = decision(ticket.digest, "approve");

    yield* invoke(lead.server, [...args, "--source-digest", "a".repeat(64)], 5, "source");

    const accepted = yield* invoke(lead.server, args);

    expectPrinted(accepted, {
      requestId: "REQUEST-decision",
      ticket: {
        ...ticket,
        cursor: 2,
      },
    });
  },
);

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

/** The body of the one request carries the digest exactly as the flag gave it. */
function expectSentDigest(observed: readonly string[], sourceDigest: string) {
  expectRequestCount(observed, 1);

  expect(JSON.parse(observed[0] ?? "null")).toMatchObject({
    action: "approve",
    sourceDigest,
  });
}

/** Refuse other texts and a rejection before any request, and send a well formed digest. */
const verifySourceDigestForm = Effect.gen(
  /** No request follows the refused commands, and one follows the accepted one. */
  function* judgeDigestTexts() {
    const { requests, ipc } = yield* serveReceipt(
      /** Send the declared receipt in full. */
      function sendWhole(wire) {
        return wire;
      },
    );

    const approvalWithFlag = [...decision("b".repeat(64), "approve"), "--source-digest"];

    const wellFormed = "a".repeat(64);

    for (const value of ["", "abc", "A".repeat(64), "a".repeat(65)]) {
      yield* invoke(ipc, [...approvalWithFlag, value], 2, "invalid");
    }

    const rejection = [...decision("b".repeat(64), "reject"), "--source-digest", wellFormed];

    yield* invoke(ipc, rejection, 2, "invalid");

    expectRequestCount(requests, 0);

    yield* invoke(ipc, [...approvalWithFlag, wellFormed]);

    expectSentDigest(requests, wellFormed);
  },
);

test(
  "send a well formed source digest and refuse any other text before a request",
  /** The CLI judges the form of the digest and the action that names it. */
  function judgeSourceDigestForm() {
    return Effect.runPromise(Effect.scoped(verifySourceDigestForm));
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
      "send the source digest of an approval to the server",

      /** The server answers a digest of no record with a source conflict. */
      function sendSourceDigest() {
        return check(verifySourceDigestOption);
      },
      20000,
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

    test(
      "print control characters of an issue as escapes and keep its text in the answer",

      /** The terminal line parses to the answer of the API. */
      function escapeHostileIssue() {
        return check(verifyTerminalEscaping);
      },
      20000,
    );

    test(
      "remove the captured text once and answer a repeat with the same receipt",

      /** The source is then missing, and another reason is a conflict. */
      function removeCapturedText() {
        return check(verifyRemovalCommand);
      },
      20000,
    );

    test(
      "refuse a blank or overlong removal reason and keep the text",

      /** A reason of 500 characters is still accepted afterwards. */
      function limitRemovalReason() {
        return check(verifyRemovalReason);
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

/** Name the adapter that takes the task. */
type Adapter =
  /** Claude Code, the stand-in or the installed program. */
  | "claude"
  /** The OpenCode service. */
  | "opencode";

/** Supply the options of a host, as the OpenCode registration of the fixture reads them. */
type HostOptions = Parameters<typeof operatorClient>[0];

/** Describe one executor that takes the same task. */
type Side = {
  /** Name the adapter that the plan must show and that the host must register alone. */
  readonly adapter: Adapter;

  /** Supply the options of the host. */
  readonly options: HostOptions;

  /** Replace the OpenCode registration of the host with Claude Code, or keep it. */
  readonly claude?: ClaudeOptions;

  /** Keep the submitted work unfinished. */
  readonly hold: Effect.Effect<void, unknown, SqlClient.SqlClient>;

  /** Let the held work go on. */
  readonly release: (
    host: GuidedHost,
    observe: Ticket,
  ) => Effect.Effect<void, unknown, SqlClient.SqlClient | Scope.Scope>;

  /** Bound the wait for a new state of the released work. */
  readonly patience: Duration.Input;
};

/** Name the adapter of one registration. */
function adapterName({ adapter }: Registration<Executor>) {
  return adapter;
}

/** Register a host for one role, with the executor of the side. */
const openHost = Effect.fn(
  /** Keep everything of the fixture host but its executors. */
  function* registerSide(create: typeof operatorClient, { options, claude }: Side) {
    const host = yield* Effect.promise(
      /** Register the project of the side. */
      function createHost() {
        return create(options);
      },
    );

    if (!claude) {
      return host;
    }

    return {
      ...host,
      executors: Result.getOrThrow(createRegistry([claudeExecutor(claude)])),
    };
  },
);

/** Install the journals, commit the repository and serve both roles to the CLI. */
const openRun = Effect.fn(
  /** The settings name the adapter of the side, so the plan records that choice. */
  function* serveRun(side: Side) {
    yield* migrate;

    yield* migrateOperations;

    yield* migrateGuided;

    yield* claudeStore.migrate;

    const base = repository(side.options.directory, "approved");

    const proposed = launch(base, 2, {
      kind: "private",
      file: "developer.jsonc",
      config: {
        version: 1,
        runtime: {
          adapter: side.adapter,
        },
      },
    });

    /** Answer every selection with the settings of this run. */
    function prepare() {
      return Effect.succeed(Struct.omit(proposed, ["command"]));
    }

    const guided = yield* openHost(operatorClient, side);

    const lead = yield* openHost(approverClient, side);

    const binding = {
      ...owner,
      allow: allowEveryRequest,
      prepare,
    };

    const operator = yield* listen({
      ...binding,
      guided,
    });

    const approver = yield* listen({
      ...binding,
      actorId: initial.approverId,
      guided: lead,
    });

    return {
      guided,
      operator: operator.server,
      approver: approver.server,
    };
  },
);

/** Grant both sessions of a run every request. */
function allowEveryRequest(): true {
  return true;
}

/** Serve the run of one side to its clients and keep its host. */
type ServedRun = Effect.Success<ReturnType<typeof openRun>>;

/** Name the request flags of one operator control. */
function controlCommand(
  action:
    /** Suspend the run before its work. */
    | "pause"
    /** Continue the suspended run. */
    | "resume"
    /** Stop the run. */
    | "cancel",
  { digest, cursor }: Ticket,
) {
  return [
    action,
    ...execution,
    ...operator,
    "--request",
    "REQUEST-" + action,
    "--digest",
    digest,
    "--cursor",
    String(cursor),
  ];
}

const printedReceipt = S.decodeUnknownSync(Receipt);

/** Start, plan, approve, pause and resume through the CLI. */
const approveThroughCli = Effect.fn(
  /** Return the ready ticket and the plan that the approver was shown. */
  function* prepareRun({ operator: server, approver }: ServedRun) {
    const started = printedReceipt(yield* invoke(server, begin));

    const plan = yield* invoke(approver, ["plan", ...execution]);

    const approved = printedReceipt(
      yield* invoke(approver, decision(started.ticket.digest, "approve")),
    );

    const paused = printedReceipt(yield* invoke(server, controlCommand("pause", approved.ticket)));

    const resumed = printedReceipt(yield* invoke(server, controlCommand("resume", paused.ticket)));

    return {
      plan,
      ready: resumed.ticket,
    };
  },
);

/** Drive the host from the ready ticket to the observation of the submitted work. */
const dispatchWork = Effect.fn(
  /** Allocate, open the session, then submit. */
  function* submitWork(guided: GuidedHost, ready: Ticket) {
    const open = yield* stepGuided(guided, ready);

    const send = yield* stepGuided(guided, open);

    return yield* stepGuided(guided, send);
  },
);

/** Step the observation until the outcome moves the cursor, within the patience of the side. */
function awaitNextCursor(guided: GuidedHost, ticket: Ticket, patience: Duration.Input) {
  /** The step saved a new state of the run. */
  function hasMoved({ cursor }: Ticket) {
    return cursor !== ticket.cursor;
  }

  return stepGuided(guided, ticket).pipe(
    Effect.repeat({
      until: hasMoved,
      schedule: Schedule.spaced("100 millis"),
    }),
    Effect.timeout(patience),
  );
}

/** Capture the released work, verify it and return the finished run. */
const finishWork = Effect.fn(
  /** The capture, the revision and the verdict each take one step. */
  function* completeRun(guided: GuidedHost, observe: Ticket, patience: Duration.Input) {
    const capture = yield* awaitNextCursor(guided, observe, patience);

    const verify = yield* stepGuided(guided, capture);

    const done = yield* stepGuided(guided, verify);

    return yield* readGuided(guided, done);
  },
);

/** Read the claim of every operation in both stores. */
const storedStarts = Effect.gen(
  /** One row is one operation, so a second start would show as a second row. */
  function* readBothStores() {
    const sql = yield* SqlClient.SqlClient;

    const claude = yield* sql`select submitted from tessera_claude`;

    const opencode = yield* sql`select submitted from tessera_opencode`;

    return {
      claude,
      opencode,
    };
  },
);

/** The store of the side holds its one start, and the other store holds nothing. */
function expectedStarts(adapter: Adapter) {
  const none: object[] = [];

  const one = [
    {
      submitted: true,
    },
  ];

  return adapter === "claude"
    ? {
        claude: one,
        opencode: none,
      }
    : {
        claude: none,
        opencode: one,
      };
}

/** The plan names the adapter of the side, and the host registers no other executor. */
function expectChosenExecutor(plan: unknown, registered: readonly string[], adapter: Adapter) {
  expect(plan).toMatchObject({
    bindings: [
      {
        adapter,
      },
    ],
  });

  expect(registered).toEqual([adapter]);
}

/** A new CLI process shows the pending observation of the same ticket. */
function expectPendingStatus(observed: unknown, ticket: Ticket) {
  expect(observed).toEqual({
    ticket,
    phase: "observe",
    evidence: null,
  });
}

/** The run succeeded, and the CLI shows its evidence. */
function expectSucceededStatus(observed: unknown, { ticket, progress }: GuidedRun) {
  const digest = progress._tag === "succeeded" ? progress.evidence : undefined;

  expect(observed).toEqual({
    ticket,
    phase: "succeeded",
    evidence: {
      ownerId: start.actorId,
      digest,
    },
  });
}

/** Each store has exactly these operations. */
function expectStoredStarts(observed: object, expected: object) {
  expect(observed).toEqual(expected);
}

/** Run one guided task through the standalone CLI on the executor of the side. */
const runTask = Effect.fn(
  /** Read the status while the work is held, then again after the host finished it. */
  function* runGuidedTask(side: Side) {
    const served = yield* openRun(side);

    const { plan, ready } = yield* approveThroughCli(served);

    const observe = yield* dispatchWork(served.guided, ready);

    yield* side.hold;

    const pending = yield* invoke(served.operator, ["status", ...execution]);

    yield* side.release(served.guided, observe);

    const finished = yield* finishWork(served.guided, observe, side.patience);

    const succeeded = yield* invoke(served.operator, ["status", ...execution]);

    const registered = [...served.guided.executors.entries.values()].map(adapterName);

    expectChosenExecutor(plan, registered, side.adapter);

    expectPendingStatus(pending, observe);

    expectSucceededStatus(succeeded, finished);

    expectStoredStarts(yield* storedStarts, expectedStarts(side.adapter));
  },
);

/** Prepare a repository for a host whose OpenCode options point to a closed port. */
const claudeRepository = Effect.gen(
  /** Keep the repository below the scratch directory, which also serves Git as its home. */
  function* prepareRepository() {
    const scratch = yield* workingDirectory;

    const directory = join(realpathSync(scratch), "repository");

    mkdirSync(directory);

    // The shared repository fixture commits this file.
    writeFileSync(join(directory, "opencode.jsonc"), "{}\n");

    return {
      directory,
      workspace: "workspace",
      baseUrl: "http://127.0.0.1:1",
      headers: {},
      model: {
        id: "local",
        providerID: "test",
      },

      /** No request may reach the closed port. */
      allow: () => false,
    } satisfies HostOptions;
  },
);

/** Install a stand-in whose sessions wait for their release, and remove it with the scope. */
const standIn = Effect.acquireRelease(
  Effect.sync(
    /** Create the installation of one case. */
    function installStandIn() {
      return claudeInstallation({
        holds: true,
      });
    },
  ),

  /** Kill what still runs and delete the installation. */
  function disposeStandIn(installation) {
    return Effect.sync(installation.dispose);
  },
);

/** Run the task on the stand-in and require that it was started once. */
const runOnStandIn = Effect.gen(
  /** The stand-in holds every session until the case releases it. */
  function* runStandInTask() {
    const installation = yield* standIn;

    const options = yield* claudeRepository;

    yield* runTask({
      adapter: "claude",
      options,
      claude: {
        executable: installation.executable,
        model: "haiku",
        tools: ["Read"],
        stateDirectory: installation.stateDirectory,

        /** Allow the case to use its own sessions. */
        allow: () => true,
      },
      hold: Effect.void,

      /** Let the waiting session end. */
      release: () => Effect.sync(installation.release),
      patience: "5 seconds",
    });

    /** The program was started once. */
    function expectOneStart(observed: number) {
      expect(observed).toBe(1);
    }

    expectOneStart(installation.starts().length);
  },
);

/** Install the controls of the installed program, and remove its process and record with the scope. */
function installedProgram(executable: string) {
  return Effect.acquireRelease(
    Effect.sync(
      /** Create the private files of one case. */
      function installLive() {
        return liveInstallation(executable);
      },
    ),

    /** Kill what still runs and delete the records. */
    function disposeLive(installation) {
      return Effect.sync(installation.dispose);
    },
  );
}

const decodeSessions = S.decodeUnknownSync(
  S.Tuple([
    S.Struct({
      session_id: S.String,
      pid: S.Number,
    }),
  ]),
);

/** Read the only started session from the store of Claude Code. */
const startedSession = Effect.gen(
  /** The row holds the process that the adapter identified. */
  function* readSession() {
    const sql = yield* SqlClient.SqlClient;

    const [row] = decodeSessions(yield* sql`select session_id, pid from tessera_claude`);

    return {
      pid: row.pid,
      session: row.session_id,
    } satisfies LiveSession;
  },
);

/** Run the task on the installed program, held while the clients change. */
function runOnInstalled(executable: string) {
  return Effect.gen(
    /** Stop the session after its submission and let it go on after the status read. */
    function* runInstalledTask() {
      const installation = yield* installedProgram(executable);

      const options = yield* claudeRepository;

      yield* runTask({
        adapter: "claude",
        options,
        claude: installation.options(["Read"]),
        hold: Effect.map(startedSession, installation.hold),

        /** Continue the stopped session. */
        release: () => Effect.map(startedSession, installation.resume),
        patience: "60 seconds",
      });
    },
  );
}

/** Receive the settings and controls of the isolated OpenCode service. */
type Service = Parameters<Parameters<typeof serviceFixture>[0]>[0];

/** Run the task on the real OpenCode service with its local model. */
function runOnOpenCode(service: Service) {
  return runTask({
    adapter: "opencode",
    options: service.options,
    hold: Effect.promise(service.waitForRequest),

    /** Finish the model answer and wait until the service shows the outcome. */
    release: (host, observe) =>
      Effect.gen(
        /** Wait without advancing the run. */
        function* finishModel() {
          service.finish();

          yield* completedSession(host, yield* readGuided(host, observe));
        },
      ),
    patience: "5 seconds",
  });
}

/** Tell whether an event line is a result that reports an abort. Other lines do not count. */
function isAbortedResult(line: string) {
  return Option.isSome(decodeAbortedResult(line));
}

const decodeAbortedResult = S.decodeUnknownOption(
  S.fromJsonString(
    S.Struct({
      type: S.Literal("result"),
      terminal_reason: S.String.check(S.isPattern(/^aborted/u)),
    }),
  ),
);

/** Read the complete lines of the private event file of one session. Never print them. */
function eventLines(stateDirectory: string, { session }: LiveSession) {
  return readFileSync(join(stateDirectory, `${session}.out`), "utf8")
    .split("\n")
    .slice(0, -1);
}

/** Tell whether no process has this ID any more. */
function isGone(pid: number) {
  try {
    process.kill(pid, 0);

    return false;
  } catch {
    return true;
  }
}

/** Look again until the condition holds, or fail at the deadline. */
function waitUntil(condition: () => boolean, deadline: Duration.Input) {
  /** The last look found the condition. */
  function isMet(met: boolean) {
    return met;
  }

  return Effect.sync(condition).pipe(
    Effect.repeat({
      until: isMet,
      schedule: Schedule.spaced("20 millis"),
    }),
    Effect.timeout(deadline),
  );
}

/** Step a stopping run until it is cancelled. */
const awaitCancelled = Effect.fn(
  /** Each step asks the executor again, at most until the deadline. */
  function* stepToCancelled(guided: GuidedHost, ticket: Ticket) {
    let current = ticket;

    const stepOnce = Effect.gen(
      /** Advance one step and report the phase. */
      function* advance() {
        current = yield* stepGuided(guided, current);

        return (yield* readGuided(guided, current)).progress._tag;
      },
    );

    /** The stop is complete. */
    function isCancelled(phase: GuidedRun["progress"]["_tag"]) {
      return phase === "cancelled";
    }

    yield* stepOnce.pipe(
      Effect.repeat({
        until: isCancelled,
        schedule: Schedule.spaced("100 millis"),
      }),
      Effect.timeout("60 seconds"),
    );
  },
);

/** The session ended: its process is gone and its result reports the abort. */
function expectAbortedSession(observed: object) {
  expect(observed).toEqual({
    gone: true,
    aborted: true,
  });
}

/** Cancel a held session of the installed program through the CLI. */
function cancelInstalled(executable: string) {
  return Effect.gen(
    /** The signal stays pending while the session is stopped, so no answer of the model can win. */
    function* stopInstalledSession() {
      const installation = yield* installedProgram(executable);

      const options = yield* claudeRepository;

      const claude = installation.options(["Read"]);

      const served = yield* openRun({
        adapter: "claude",
        options,
        claude,
        hold: Effect.void,

        /** This case stops the work and never releases it. */
        release: () => Effect.void,
        patience: "60 seconds",
      });

      const { ready } = yield* approveThroughCli(served);

      const observe = yield* dispatchWork(served.guided, ready);

      const session = yield* startedSession;

      installation.track(session);

      /** The program has written its first event. */
      function hasFirstEvent() {
        return eventLines(claude.stateDirectory, session).length > 0;
      }

      // An interrupt before the first event leaves no result, so wait for that event.
      yield* waitUntil(hasFirstEvent, "60 seconds");

      installation.hold(session);

      const stopRequest = printedReceipt(
        yield* invoke(served.operator, controlCommand("cancel", observe)),
      );

      const signalled = yield* stepGuided(served.guided, stopRequest.ticket);

      installation.resume(session);

      yield* awaitCancelled(served.guided, signalled);

      /** The process of the session has ended. */
      function hasEnded() {
        return isGone(session.pid);
      }

      yield* waitUntil(hasEnded, "60 seconds");

      expectAbortedSession({
        gone: isGone(session.pid),
        aborted: eventLines(claude.stateDirectory, session).some(isAbortedResult),
      });
    },
  );
}

postgresSuite(
  "standalone run",
  /** The same guided task runs through the standalone CLI on each executor. */
  function exerciseStandaloneRun({ database }) {
    /** Run one scoped scenario on the database. */
    function check<E>(
      program: Effect.Effect<
        void,
        E,
        /** The database runtime supplies a SQL client. */
        | SqlClient.SqlClient
        /** The scope releases the servers, directories and installations. */
        | Scope.Scope
      >,
    ) {
      return database().runPromise(Effect.scoped(program));
    }

    test(
      "run the task on OpenCode",
      /** The real service answers through its local model. */
      function runTaskOnOpenCode() {
        return serviceFixture(
          /** Run the task while the service is up. */
          function useService(service) {
            return check(runOnOpenCode(service));
          },
        );
      },
      60000,
    );

    test(
      "run the task on a stand-in for Claude Code",
      /** No service of OpenCode takes part. */
      function runTaskOnStandIn() {
        return check(runOnStandIn);
      },
      30000,
    );

    test.runIf(liveProgram !== undefined)(
      "run the task on the installed Claude Code",
      /** Use the login of the person who runs the case. */
      function runTaskOnInstalled() {
        return check(runOnInstalled(liveProgram ?? ""));
      },
      180000,
    );

    test.runIf(liveProgram !== undefined)(
      "cancel the installed Claude Code",
      /** Stop a session that has started and not yet answered. */
      function cancelTaskOnInstalled() {
        return check(cancelInstalled(liveProgram ?? ""));
      },
      180000,
    );
  },
);
