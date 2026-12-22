import { execFile } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import { Effect, Result, Schema as S } from "effect";
import {
  bearer,
  connect,
  exchange,
  fixture,
  leaveSocket,
  open,
  status,
  stop,
} from "./local-fixture.ts";
import { serveLocal, type LocalServer, type LocalServerError } from "./local-server.ts";
import { type Exchange, receive, splitResponse } from "./response-fixture.ts";

/** Identify the process owner on platforms that expose Unix user IDs. */
type EffectiveUserId =
  /** User ID of the process that created the recovered socket. */
  | number
  /** This platform does not provide an effective user ID. */
  | undefined;

let context: Awaited<ReturnType<typeof fixture>>;

beforeEach(
  /** Create fresh local server settings and a temporary directory before each test. */
  async function prepareServerFixture() {
    context = await fixture();
  },
);

afterEach(
  /** Remove the temporary server directory and its contents after each test. */
  function removeFixtureDirectory() {
    return context.remove();
  },
);

/** Race two server starts and return the only server that starts successfully. */
function singleWinner() {
  /** Fail unless one concurrent start succeeds and the other reports a busy endpoint. */
  return Effect.gen(function* () {
    const attempt = Effect.result(open(context.settings));

    const starts = yield* Effect.all([attempt, attempt], {
      concurrency: 2,
    });

    /** Retain the handles acquired by successful contenders. */
    function successfulStarts() {
      return starts.filter(Result.isSuccess);
    }

    const winners = successfulStarts();

    /** Exactly one of two concurrent attempts starts a server. */
    function expectSingleServerStart(observed: typeof winners, expected: number) {
      expect(observed).toHaveLength(expected);
    }

    expectSingleServerStart(winners, 1);

    /** Extract the reason the competing server failed to start. */
    function startupFailureReason(
      failed: Extract<
        (typeof starts)[number],
        {
          /** A startup failure carries the reason rather than a running server. */
          readonly _tag: "Failure";
        }
      >,
    ) {
      return failed.failure.reason;
    }

    /** The losing start reports a busy endpoint. */
    function expectBusyStartFailure(observed: unknown, expected: readonly string[]) {
      expect(observed).toEqual(expected);
    }

    /** Return the reasons each competing start failed. */
    function rejectedStarts() {
      return starts.filter(Result.isFailure).map(startupFailureReason);
    }

    expectBusyStartFailure(rejectedStarts(), ["busy"]);

    const winner = winners.at(0)?.success;
    if (!winner) {
      throw Error("No server");
    }

    return winner;
  });
}

/**
 * Check the status returned by the local server.
 * @param observed - HTTP status read from the socket.
 * @param expected - Status allowed by the request policy.
 * @returns Nothing; a mismatch fails the test.
 */
function expectResponseStatus(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

/** Capture the winning server's bearer credentials and release the server before returning. */
function firstIdentity() {
  return Effect.scoped(
    Effect.gen(
      /** Verify IPC and same-origin access before returning the winning server's bearer credentials. */
      function* captureWinningBearer() {
        const winner = yield* singleWinner();

        expectResponseStatus(
          yield* status(winner, {
            transport: "ipc",
          }),
          200,
        );

        expectResponseStatus(
          yield* status(winner, {
            origin: "Origin: " + winner.origin,
          }),
          200,
        );

        return bearer(winner);
      },
    ),
  );
}

it.effect(
  "only one start can serve, and releasing it permits a fresh identity",
  /** Only one competing server starts, and its replacement requires fresh credentials. */
  function restartWithFreshCredentials() {
    return Effect.gen(
      /** Restart the server and try both the previous and current bearer tokens. */
      function* compareRestartCredentials() {
        const previous = yield* firstIdentity();

        const next = yield* open(context.settings);

        expectResponseStatus(
          yield* status(next, {
            authorization: "Authorization: " + previous,
          }),
          401,
        );

        expectResponseStatus(yield* status(next), 200);
      },
    );
  },
);

/** Rotate credentials during an active stream and wait for its socket to close. */
function revokeStream(
  server: LocalServer,
  transport:
    /** Choose TCP to test stream closure over the loopback connection. */
    | "tcp"
    /** Choose IPC to test stream closure over the local socket. */
    | "ipc",
) {
  /** Confirm a successful streaming response before rotating credentials and awaiting disconnection. */
  return Effect.gen(function* () {
    const stream = yield* Effect.promise(
      /** Open a streaming GET request over the selected transport. */
      function openStreamingRequest() {
        return connect(server, {
          target: "/stream",
          transport,
        });
      },
    );

    // Record from the first byte: only then does a finished response differ from a severed one.
    const closed = receive(stream);

    const [chunk] = yield* Effect.promise(
      /** Wait for the stream to deliver its first response chunk. */
      function readFirstStreamChunk() {
        return once(stream, "data");
      },
    );

    /** The first stream chunk includes the HTTP 200 OK status. */
    function expectSuccessfulStreamStart(observed: string, expected: string) {
      expect(observed).toContain(expected);
    }

    expectSuccessfulStreamStart(String(chunk), "200 OK");

    yield* server.rotate();

    const { bytes, terminal } = yield* Effect.promise(
      /** Wait for the original stream to close after credential rotation. */
      function awaitStreamClosure() {
        return closed;
      },
    );

    expectSeveredConnection(terminal, severed(transport));

    /** The stream carries its first chunk and neither more data nor a final chunk. */
    function expectOnlyFirstChunk(observed: string | undefined, expected: string) {
      expect(observed).toBe(expected);
    }

    expectOnlyFirstChunk(splitResponse(bytes)?.body.toString(), "8\r\naccepted\r\n");
  });
}

/** Name the event that a client sees when the server cuts its connection. */
function severed(
  transport:
    /** Loopback sockets end in order on every platform. */
    | "tcp"
    /** The Windows relay disconnects its pipe instance instead of closing it. */
    | "ipc",
) {
  /** Only the relay cuts a connection by disconnecting a pipe that stays open. */
  function isCutByRelay() {
    return transport === "ipc" && onWindows;
  }

  return isCutByRelay() ? "EPIPE" : "end";
}

/**
 * Check that the server cut a connection, rather than finishing its response or letting it time out.
 * @param observed - Terminal event recorded by the client.
 * @param expected - Event for the platform and transport.
 * @returns Nothing; a mismatch fails the test.
 */
function expectSeveredConnection(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it.effect(
  "rotation cuts off both transports and requires a fresh bearer on reconnect",
  /** Rotation disconnects IPC and TCP streams and requires fresh credentials on reconnection. */
  function revokeStreamsOnRotation() {
    return Effect.gen(
      /** Verify JSON hides the token and both transports require fresh credentials after rotation. */
      function* verifyRotatedBearerAccess() {
        const server = yield* open(context.settings);

        expectTokenAbsentFromJson(JSON.stringify(server).includes(bearer(server).slice(7)), false);

        for (const transport of ["ipc", "tcp"] as const) {
          const previous = bearer(server);

          yield* revokeStream(server, transport);

          expectResponseStatus(
            yield* status(server, {
              transport,
              authorization: "",
            }),
            401,
          );

          expectResponseStatus(
            yield* status(server, {
              transport,
              authorization: "Authorization: " + previous,
            }),
            401,
          );

          expectResponseStatus(
            yield* status(server, {
              transport,
            }),
            200,
          );
        }
      },
    );
  },
);

/** The server's JSON representation excludes the raw bearer token. */
function expectTokenAbsentFromJson(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

// Exceed both the pipe buffer and the relay's TCP buffer.
const blockedLength = 8 * 1024 * 1024;

// Read past the headers and several copy buffers, so the relay is always writing the body.
const stalledLength = 256 * 1024;

/** Provide a server with one response that is larger than every buffer on its way. */
function blockedResponse() {
  return serveLocal(
    context.settings,
    /** Queue 8 MiB for the blocked route; return 204 elsewhere. */
    function serveBlockingResponse(request, response) {
      if (request.url === "/blocked") {
        response.end(Buffer.alloc(blockedLength));

        return;
      }

      response.writeHead(204).end();
    },
  );
}

it.effect(
  "a client that stops reading cannot hold IPC across credential rotation",
  /** A paused IPC reader cannot prevent credential rotation or block new IPC requests. */
  function rotateWithPausedIpcClient() {
    return Effect.gen(
      /** Pause the reader, rotate credentials during the large write, and retry over IPC. */
      function* pauseReaderDuringRotation() {
        const { local, client, stalled } = yield* stallIpcClient();

        try {
          yield* local.rotate();

          expectResponseStatus(
            yield* status(local, {
              transport: "ipc",
            }),
            204,
          );

          const { bytes, terminal } = yield* resumeStalled(client, stalled);

          expectSeveredConnection(terminal, severed("ipc"));

          expectWithheldBytes(bytes.length, blockedLength);
        } finally {
          client.destroy();
        }
      },
    );
  },
);

/** Stop reading in the middle of the body, while a write to this client is unfinished. */
function pauseDuringBody(client: Socket) {
  return Effect.promise(
    /** Pause right after the chunk that reaches the limit, before the next one can arrive. */
    async function pauseAtStalledLength() {
      while (client.bytesRead < stalledLength) {
        await once(client, "data");
      }

      client.pause();
    },
  );
}

/** Pause an IPC client that has read only the beginning of a very large response. */
function stallIpcClient() {
  /** Return the server, the paused client and its unfinished exchange. */
  return Effect.gen(function* () {
    const local = yield* blockedResponse();

    const client = yield* Effect.promise(
      /** Connect over IPC to request the server's large response. */
      function requestBlockedIpcResponse() {
        return connect(local, {
          target: "/blocked",
          transport: "ipc",
        });
      },
    );

    const stalled = receive(client);

    yield* pauseDuringBody(client);

    return {
      local,
      client,
      stalled,
    };
  });
}

/** Let a stalled client read what is left and wait until its connection has ended. */
function resumeStalled(client: Socket, stalled: Promise<Exchange>) {
  return Effect.promise(
    /** Drain the client only now, after the server has cut it off. */
    function drainStalledClient() {
      client.resume();

      return stalled;
    },
  );
}

/**
 * Check that a stalled client never received the whole response.
 * @param observed - Bytes received before the connection ended.
 * @param limit - Length of the body that the server queued.
 * @returns Nothing; a mismatch fails the test.
 */
function expectWithheldBytes(observed: number, limit: number) {
  expect(observed).toBeLessThan(limit);
}

/** Fill a body with its own target, so bytes from another exchange are recognizable. */
function markedBody(target: string) {
  // The large body exceeds the 16 KiB pipe buffer and the 80 KiB copy buffer of the relay.
  return Buffer.alloc(target.startsWith("/large/") ? 256 * 1024 : 64, target);
}

/** Record each dispatched target and answer it, withholding the last byte from cut targets. */
function serveMarkedBodies(dispatched: string[]) {
  return serveLocal(
    context.settings,
    /** Always declare the whole body, including when its last byte is withheld. */
    function respondWithMarkedBody(request, response) {
      const target = String(request.url);

      dispatched.push(target);

      const body = markedBody(target);

      response.sendDate = false;

      response.writeHead(200, {
        "content-length": body.length,
      });

      response.end(target.startsWith("/cut/") ? body.subarray(0, -1) : body);
    },
  );
}

/** Request a marked body over IPC. */
function requestMarkedBody(server: LocalServer, target: string) {
  return exchange(server, {
    transport: "ipc",
    target,
  });
}

/** Require the exact status line, headers and body with nothing before or after them. */
function expectWholeResponse({ bytes, terminal }: Exchange, target: string) {
  const body = markedBody(target);

  const received = splitResponse(bytes);

  /** The response ends by its declared length and carries only the headers set by the server. */
  function expectResponseHead(observed: unknown, expected: unknown) {
    expect(observed).toEqual(expected);
  }

  expectResponseHead(
    {
      terminal,
      head: received?.head.split("\r\n"),
    },
    {
      terminal: "complete",
      head: [
        "HTTP/1.1 200 OK",
        "cache-control: no-store",
        `content-length: ${body.length}`,
        "Connection: close",
      ],
    },
  );

  /** The body matches its target byte for byte. */
  function expectMarkedBody(observed: unknown, expected: boolean) {
    expect(observed).toBe(expected);
  }

  expectMarkedBody(received?.body.equals(body), true);
}

/** Require one dispatch per request, in the order the clients connected. */
function expectDispatchedTargets(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

it.effect(
  "successive IPC clients each receive one whole response, even beyond the pipe buffer",
  /** Every IPC response arrives once and unchanged, whatever its size. */
  function deliverWholeResponsesOverIpc() {
    return Effect.gen(
      /** Alternate small and large responses on the same endpoint. */
      function* alternateResponseSizes() {
        const dispatched: string[] = [];

        const server = yield* serveMarkedBodies(dispatched);

        const targets = ["/small/a", "/large/b", "/small/c", "/large/d"];

        for (const target of targets) {
          expectWholeResponse(yield* requestMarkedBody(server, target), target);
        }

        expectDispatchedTargets(dispatched, targets);
      },
    );
  },
);

it.effect(
  "an IPC response without its last byte is never whole and leaves nothing for the next client",
  /** A truncated IPC response ends as a cut connection, and the next client is unaffected. */
  function reportTruncatedIpcResponse() {
    return Effect.gen(
      /** Withhold one declared byte and then serve another client. */
      function* withholdLastByte() {
        const server = yield* serveMarkedBodies([]);

        const { bytes, terminal } = yield* requestMarkedBody(server, "/cut/a");

        expectSeveredConnection(terminal, severed("ipc"));

        /** Every byte except the withheld one arrives before the connection ends. */
        function expectTruncatedBody(observed: unknown, expected: unknown) {
          expect(observed).toEqual(expected);
        }

        expectTruncatedBody(splitResponse(bytes)?.body, markedBody("/cut/a").subarray(0, -1));

        expectWholeResponse(yield* requestMarkedBody(server, "/small/b"), "/small/b");
      },
    );
  },
);

it.effect(
  "an IPC client that leaves early passes none of its response to the next client",
  /** Bytes still queued for a departed client are discarded with its connection. */
  function isolateDepartedIpcClient() {
    return Effect.gen(
      /** Leave after the first bytes of a large response, then read a small one. */
      function* leaveDuringLargeResponse() {
        const server = yield* serveMarkedBodies([]);

        yield* Effect.promise(
          /** Disconnect while most of the large response is still queued. */
          async function abandonLargeResponse() {
            const client = await connect(server, {
              transport: "ipc",
              target: "/large/a",
            });

            await once(client, "data");

            client.destroy();
          },
        );

        expectWholeResponse(yield* requestMarkedBody(server, "/small/b"), "/small/b");
      },
    );
  },
);

/** Keep reading after the whole response, so only the server side can end the connection. */
function receivePastBoundary(client: Socket) {
  const closed = Promise.withResolvers<Exchange>();

  const chunks: Buffer[] = [];

  let terminal = "end";

  /** Keep every byte, including any that follow the declared body. */
  function keepChunk(chunk: Buffer) {
    chunks.push(chunk);
  }

  /** Keep the system error that a disconnected pipe raises. */
  function recordFailure(error: NodeJS.ErrnoException) {
    terminal = error.code ?? error.message;
  }

  /** Report only after the socket has released its handle. */
  function reportExchange() {
    closed.resolve({
      bytes: Buffer.concat(chunks),
      terminal,
    });
  }

  client.on("data", keepChunk);

  client.once("error", recordFailure);

  client.once("close", reportExchange);

  return closed.promise;
}

it.effect(
  "an IPC client that reads on after a whole response receives nothing more",
  /** The server side ends the connection right after the declared body. */
  function endAfterDeclaredBody() {
    return Effect.gen(
      /** Read one large response past its declared length. */
      function* readPastDeclaredBody() {
        const server = yield* serveMarkedBodies([]);

        const { bytes, terminal } = yield* Effect.promise(
          /** Connect and let the server decide when the exchange is over. */
          async function readUntilServerEnds() {
            const client = await connect(server, {
              transport: "ipc",
              target: "/large/a",
            });

            return receivePastBoundary(client);
          },
        );

        expectSeveredConnection(terminal, severed("ipc"));

        /** Nothing follows the declared body. */
        function expectNothingAfterBody(observed: unknown, expected: boolean) {
          expect(observed).toBe(expected);
        }

        expectNothingAfterBody(splitResponse(bytes)?.body.equals(markedBody("/large/a")), true);
      },
    );
  },
);

/** Report why an endpoint refuses a new client. A connection would hang and fail the test. */
function connectionRefusal(path: string) {
  return Effect.promise(
    /** Wait for the connection error instead of a successful connection. */
    async function awaitConnectionError() {
      const [error] = await once(createConnection(path), "error");

      return error;
    },
  );
}

it.effect(
  "shutdown releases IPC while a client has stopped reading",
  /** A paused IPC reader cannot hold the endpoint after its server closes. */
  function shutDownWithPausedIpcClient() {
    return Effect.gen(
      /** Close the server during a large write and then try its former endpoint. */
      function* closeDuringLargeWrite() {
        const { local, client, stalled } = yield* Effect.scoped(stallIpcClient());

        const { bytes, terminal } = yield* resumeStalled(client, stalled);

        /** The stopping relay may disconnect its pipe or exit and close it. */
        function expectStoppedConnection(observed: string, expected: readonly string[]) {
          expect(expected).toContain(observed);
        }

        expectStoppedConnection(terminal, ["end", severed("ipc")]);

        expectWithheldBytes(bytes.length, blockedLength);

        /** Nothing listens at the former endpoint. */
        function expectReleasedEndpoint(observed: unknown, expected: object) {
          expect(observed).toMatchObject(expected);
        }

        expectReleasedEndpoint(yield* connectionRefusal(local.path), {
          code: "ENOENT",
        });
      },
    );
  },
);

/** The request never reached the handler, whichever layer refused it. */
function expectRefusal(observed: number, expected: readonly number[]) {
  expect(expected).toContain(observed);
}

it.effect(
  "checks identity before inviting a body and rejects hidden duplicate credentials",
  /** The server authenticates before inviting uploads and rejects hidden duplicate credentials. */
  function rejectMissingAndDuplicateCredentials() {
    return Effect.gen(
      /** Try an unauthenticated continuation request, duplicate credentials, and a null IPC origin. */
      function* probeCredentialAndOriginFailures() {
        const server = yield* open(context.settings);

        const duplicate = "Authorization: " + bearer(server);

        expectResponseStatus(
          yield* status(server, {
            authorization: "",
            extra: "Expect: 100-continue",
          }),
          401,
        );

        expectResponseStatus(
          yield* status(server, {
            extra: "X:x\r\n".repeat(90) + duplicate,
          }),
          401,
        );

        // Bun refuses 200 headers and Node.js 1,000. Neither may drop the duplicate and go on.
        for (const count of [180, 220, 980, 1100]) {
          expectRefusal(
            yield* status(server, {
              extra: "X:x\r\n".repeat(count) + duplicate,
            }),
            [401, 431],
          );
        }

        expectResponseStatus(
          yield* status(server, {
            transport: "ipc",
            origin: "Origin: null",
          }),
          403,
        );
      },
    );
  },
);

it.effect(
  "refuses ambiguous headers, foreign origins, alternate hosts and proxy targets",
  /** The server rejects ambiguous headers, alternate hosts, foreign origins, and proxy targets. */
  function rejectInvalidRequestDestinations() {
    return Effect.gen(
      /** Try invalid hosts, origins, and request targets, then send the server's own origin. */
      function* probeHostOriginAndTarget() {
        const server = yield* open(context.settings);

        const origin = "Origin: " + server.origin;

        const host = new URL(server.origin).host;

        for (const invalid of [
          {
            host: "localhost:" + context.settings.port,
          },
          {
            host: "127.0.0.1",
          },
          {
            extra: "Host: " + host,
          },
          {
            origin: "Origin: null",
          },
          {
            origin: origin + ".example.org",
          },
          {
            origin,
            extra: origin,
          },
          {
            target: "http://example.org/",
          },
          {
            target: "//example.org/",
          },
        ]) {
          expectResponseStatus(yield* status(server, invalid), 403);
        }

        expectResponseStatus(
          yield* status(server, {
            origin,
          }),
          200,
        );
      },
    );
  },
);

it.effect(
  "refuses non-loopback or ephemeral binds before startup",
  /** The server rejects wildcard addresses, the localhost name, and port zero before startup. */
  function rejectInvalidBindSettings() {
    return Effect.gen(
      /** Try each invalid address or port before starting with the original settings. */
      function* retryWithLoopbackSettings() {
        for (const edit of [
          {
            host: "0.0.0.0",
          },
          {
            host: "::",
          },
          {
            host: "localhost",
          },
          {
            port: 0,
          },
        ]) {
          const error = yield* Effect.flip(
            open({
              ...context.settings,
              ...edit,
            }),
          );

          expectStartupFailure(error.reason, "invalid");
        }

        expectResponseStatus(yield* status(yield* open(context.settings)), 200);
      },
    );
  },
);

/**
 * Check why the local server refused to start.
 * @param observed - Reason reported for the rejected endpoint.
 * @param expected - Required failure category.
 * @returns Nothing; a mismatch fails the test.
 */
function expectStartupFailure(
  observed: LocalServerError["reason"],
  expected: LocalServerError["reason"],
) {
  expect(observed).toBe(expected);
}

const onWindows = process.platform === "win32";

/** Extract the pipe name that .NET expects without its local prefix. */
function pipeName(path: string) {
  return path.slice("\\\\.\\pipe\\".length);
}

/** Inspect the pipe from a separate process that runs as the same user. */
function probePipe(path: string) {
  return Effect.promise(
    /** Run the PowerShell probe and decode its single JSON line. */
    async function runPipeProbe() {
      const script = fileURLToPath(new URL("./owner-pipe-probe.ps1", import.meta.url));

      const { stdout } = await promisify(execFile)("powershell.exe", [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-File",
        script,
        pipeName(path),
      ]);

      return decodePipeReport(stdout);
    },
  );
}

const outcomes = S.Array(S.String);

const decodePipeReport = S.decodeUnknownSync(
  S.fromJsonString(
    S.Struct({
      /** User SID of the process that inspected the pipe. */
      user: S.String,

      /** Owner SID stored on the pipe. */
      owner: S.String,

      /** Every access rule stored on the pipe, in evaluation order. */
      rules: S.Array(S.String),

      /** Result of claiming the live name and of adding an instance to it. */
      live: outcomes,

      /** Results of the same two attempts on an unused name. */
      free: outcomes,

      /** Results of opening the pipe under fresh logons, when the owner's password is available. */
      logons: S.optional(
        S.Struct({
          /** Outcome for an interactive logon of the owner. */
          interactive: S.String,

          /** Outcome for a network logon of the owner. */
          network: S.String,
        }),
      ),
    }),
  ),
);

it.effect.runIf(onWindows)(
  "a Windows pipe in service admits only its owner and no second listener",
  /** The same pipe instance keeps its access rules and its name after serving and rotating. */
  function keepOwnerPipeExclusive() {
    return Effect.gen(
      /** Inspect the pipe after an exchange and a rotation, then use it again. */
      function* inspectPipeInService() {
        const server = yield* open(context.settings);

        const overPipe = {
          transport: "ipc",
        } as const;

        expectResponseStatus(yield* status(server, overPipe), 200);

        yield* server.rotate();

        const { user, owner, rules, live, free } = yield* probePipe(server.path);

        /** Only the current user is allowed, and network logons are denied first. */
        function expectOwnerOnlyAccess(observed: unknown, expected: unknown) {
          expect(observed).toEqual(expected);
        }

        expectOwnerOnlyAccess(
          {
            owner,
            rules,
          },
          {
            owner: user,
            rules: ["Deny S-1-5-2 FullControl", `Allow ${user} FullControl`],
          },
        );

        /** Both attempts work on an unused name, so their failure here protects the live one. */
        function expectAcceptedListeners(observed: readonly string[], expected: readonly string[]) {
          expect(observed).toEqual(expected);
        }

        expectAcceptedListeners(free, ["accepted", "accepted"]);

        /** Neither a first instance nor an additional one can share the live name. */
        function expectRefusedListener(observed: readonly string[], unexpected: string) {
          expect(observed).toHaveLength(2);

          expect(observed).not.toContain(unexpected);
        }

        expectRefusedListener(live, "accepted");

        expectResponseStatus(yield* status(server, overPipe), 200);
      },
    );
  },
  30000,
);

/** A hosted job always runs this check, so losing its password setup fails instead of skipping. */
function canTryOwnerLogon() {
  return onWindows && Boolean(process.env.CI || process.env.TESSERA_TEST_OWNER_PASSWORD);
}

it.effect.runIf(canTryOwnerLogon())(
  "a network logon of the Windows pipe owner is denied",
  /** The owner's identity alone does not admit a remote session. */
  function denyOwnerNetworkLogon() {
    return Effect.gen(
      /** Open the pipe as the same user through an interactive and a network logon. */
      function* compareOwnerLogons() {
        const server = yield* open(context.settings);

        const { logons } = yield* probePipe(server.path);

        /** The interactive control shows that the password and the pipe both work. */
        function expectNetworkDenial(observed: unknown, expected: unknown) {
          expect(observed).toEqual(expected);
        }

        expectNetworkDenial(logons, {
          interactive: "accepted",
          network: "UnauthorizedAccessException",
        });
      },
    );
  },
  30000,
);

const unix = it.effect.runIf(!onWindows);

unix(
  "two recoveries of a stale endpoint leave one live private socket",
  /** Race two Unix socket recoveries and require one responsive private endpoint. */
  function raceStaleSocketRecovery() {
    return Effect.gen(
      /** Race two recoveries and inspect the winning socket's permissions, owner, path, and responsiveness. */
      function* inspectRecoveredSocket() {
        leaveSocket(context.path);

        const owner = yield* singleWinner();

        const info = lstatSync(owner.path);

        /** The recovered path identifies a socket rather than another file type. */
        function expectRecoveredSocketType(observed: boolean, expected: boolean) {
          expect(observed).toBe(expected);
        }

        expectRecoveredSocketType(info.isSocket(), true);

        /** The socket uses mode 0600, granting only its owner read and write access. */
        function expectOwnerOnlySocketAccess(observed: number, expected: number) {
          expect(observed).toBe(expected);
        }

        expectOwnerOnlySocketAccess(info.mode & 0o777, 0o600);

        /** The process's effective user owns the recovered socket. */
        function expectEffectiveUserOwnership(observed: number, expected: EffectiveUserId) {
          expect(observed).toBe(expected);
        }

        expectEffectiveUserOwnership(info.uid, process.geteuid?.());

        /** The recovered socket path occupies fewer than 104 bytes. */
        function expectShortSocketPath(observed: number, expected: number) {
          expect(observed).toBeLessThan(expected);
        }

        expectShortSocketPath(Buffer.byteLength(owner.path), 104);

        expectResponseStatus(
          yield* status(owner, {
            transport: "ipc",
          }),
          200,
        );
      },
    );
  },
);

/**
 * Check how many names still refer to the socket.
 * @param observed - Link count from the socket metadata.
 * @param expected - Number of links that must survive startup.
 * @returns Nothing; a mismatch fails the test.
 */
function expectSocketLinkCount(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

/**
 * Check that a socket still refers to the same inode.
 * @param observed - Inode found after the startup attempt.
 * @param expected - Inode that must remain in place.
 * @returns Nothing; a mismatch fails the test.
 */
function expectSocketInode(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

/**
 * Check that the server left a file at the endpoint untouched.
 * @param observed - File text after the server operation.
 * @param expected - Contents written by the original owner.
 * @returns Nothing; a mismatch fails the test.
 */
function expectPreservedContents(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Create a stale socket, hard-link it to the endpoint, and return its draft path. */
function pairSocket(name: string) {
  const draft = join(context.directory, name);

  leaveSocket(draft);

  linkSync(draft, context.path);

  return draft;
}

unix(
  "an interrupted publication recovers the linked draft and its stale endpoint",
  /** Recover a stale socket whose matching draft still shares its inode. */
  function recoverInterruptedPublication() {
    return Effect.gen(
      /** Create the linked draft and verify cleanup, link count, and IPC access after startup. */
      function* restoreLinkedSocket() {
        const draft = pairSocket(`.t${context.settings.port}-0123456789`);

        const server = yield* open(context.settings);

        /** Recovery removes the matching draft from the filesystem. */
        function expectDraftRemoval(observed: boolean, expected: boolean) {
          expect(observed).toBe(expected);
        }

        expectDraftRemoval(existsSync(draft), false);

        expectSocketLinkCount(lstatSync(server.path).nlink, 1);

        expectResponseStatus(
          yield* status(server, {
            transport: "ipc",
          }),
          200,
        );
      },
    );
  },
);

unix(
  "an unrelated hard link to a stale socket is never reclaimed",
  /** Verify startup leaves unrelated hard links to a stale socket intact. */
  function preserveUnrelatedSocketLink() {
    return Effect.gen(
      /** Use another port's draft name and confirm startup preserves both socket links. */
      function* probeMismatchedDraftPort() {
        const other = pairSocket(`.t${context.settings.port + 1}-0123456789`);

        expectStartupFailure((yield* Effect.flip(open(context.settings))).reason, "unsafe");

        expectSocketLinkCount(lstatSync(other).nlink, 2);

        expectSocketInode(lstatSync(context.path).ino, lstatSync(other).ino);
      },
    );
  },
);

unix(
  "an existing listener survives the probe and a failed start releases its port",
  /** Verify failed startup preserves an existing listener and releases the TCP port. */
  function preserveBusyListener() {
    return Effect.gen(
      /** Occupy the socket, verify a busy refusal, then stop the listener and retry. */
      function* retryAfterListenerStops() {
        const live = createServer(
          /** End each incoming client connection without sending data. */
          function endProbeConnection(client) {
            return client.end();
          },
        ).listen(context.path);

        yield* Effect.promise(
          /** Wait for the competing socket server to start listening. */
          function awaitListenerReadiness() {
            return once(live, "listening");
          },
        );

        const identity = lstatSync(context.path).ino;

        try {
          expectStartupFailure((yield* Effect.flip(open(context.settings))).reason, "busy");

          expectSocketInode(lstatSync(context.path).ino, identity);
        } finally {
          yield* Effect.promise(
            /** Shut down the existing listener and wait for closure. */
            function stopCompetingListener() {
              return stop(live);
            },
          );
        }

        const server = yield* open(context.settings);

        expectResponseStatus(
          yield* status(server, {
            transport: "ipc",
          }),
          200,
        );
      },
    );
  },
);

unix(
  "shared directories, overlong paths and non-socket occupants are never reclaimed",
  /** Verify startup refuses shared directories, overlong paths, and non-socket occupants. */
  function rejectUnsafeSocketLocations() {
    return Effect.gen(
      /** Try an overlong path, shared directory, regular file, and dangling symbolic link. */
      function* probeSocketPathHazards() {
        const { directory, path, settings } = context;

        const long = {
          ...settings,
          directory: directory + "/é".repeat(55),
        };

        expectStartupFailure((yield* Effect.flip(open(long))).reason, "invalid");

        chmodSync(directory, 0o755);

        expectStartupFailure((yield* Effect.flip(open(settings))).reason, "unsafe");

        chmodSync(directory, 0o700);

        writeFileSync(path, "user contents");

        expectStartupFailure((yield* Effect.flip(open(settings))).reason, "unsafe");

        expectPreservedContents(readFileSync(path, "utf8"), "user contents");

        unlinkSync(path);

        symlinkSync(join(directory, "absent"), path);

        expectStartupFailure((yield* Effect.flip(open(settings))).reason, "unsafe");

        /** The socket path still identifies a symbolic link after startup fails. */
        function expectSymbolicLinkPreserved(observed: boolean, expected: boolean) {
          expect(observed).toBe(expected);
        }

        expectSymbolicLinkPreserved(lstatSync(path).isSymbolicLink(), true);
      },
    );
  },
);

unix(
  "a private leaf inside a replaceable directory is unsafe",
  /** Verify startup refuses a private socket directory under a world-writable parent. */
  function rejectReplaceableParent() {
    return Effect.gen(
      /** Create a private subdirectory, make its parent world-writable, and attempt startup inside it. */
      function* exposePrivateDirectoryParent() {
        const leaf = join(context.directory, "a");

        mkdirSync(leaf, {
          mode: 0o700,
        });

        chmodSync(context.directory, 0o777);

        const error = yield* Effect.flip(
          open({
            ...context.settings,
            directory: leaf,
          }),
        );

        expectStartupFailure(error.reason, "unsafe");
      },
    );
  },
);

unix(
  "closing a server preserves a replacement at its former address",
  /** Verify shutdown preserves a file that replaced the server's socket. */
  function preserveReplacementOnShutdown() {
    return Effect.gen(
      /** Close the server before reading the replacement at its former socket path. */
      function* verifyReplacementAfterShutdown() {
        yield* Effect.scoped(
          Effect.gen(
            /** Replace the running server's socket with a regular file before shutdown. */
            function* replaceLiveSocketWithFile() {
              const server = yield* open(context.settings);

              unlinkSync(server.path);

              writeFileSync(server.path, "replacement");
            },
          ),
        );

        expectPreservedContents(readFileSync(context.path, "utf8"), "replacement");
      },
    );
  },
);
