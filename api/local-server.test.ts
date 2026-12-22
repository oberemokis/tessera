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
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { bearer, connect, fixture, leaveSocket, open, status, stop } from "./local-fixture.ts";
import { serveLocal, type LocalServer, type LocalServerError } from "./local-server.ts";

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

    const closed = once(stream, "close");

    yield* server.rotate();

    yield* Effect.promise(
      /** Wait for the original stream to close after credential rotation. */
      function awaitStreamClosure() {
        return closed;
      },
    );
  });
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

/** Provide a server and a signal that its large response write has begun. */
function blockedResponse() {
  const started = Promise.withResolvers<void>();

  const server = serveLocal(
    context.settings,
    /** Queue 8 MiB and signal the write for the blocked route; return 204 elsewhere. */
    function serveBlockingResponse(request, response) {
      if (request.url === "/blocked") {
        // Exceed both the pipe buffer and the relay's TCP buffer.
        response.end(Buffer.alloc(8 * 1024 * 1024));

        started.resolve();

        return;
      }

      response.writeHead(204).end();
    },
  );

  return {
    server,
    writing: started.promise,
  };
}

it.effect(
  "a client that stops reading cannot hold IPC across credential rotation",
  /** A paused IPC reader cannot prevent credential rotation or block new IPC requests. */
  function rotateWithPausedIpcClient() {
    return Effect.gen(
      /** Pause the reader, rotate credentials during the large write, and retry over IPC. */
      function* pauseReaderDuringRotation() {
        const { server, writing } = blockedResponse();

        const local = yield* server;

        const client = yield* Effect.promise(
          /** Connect over IPC to request the server's large response. */
          function requestBlockedIpcResponse() {
            return connect(local, {
              target: "/blocked",
              transport: "ipc",
            });
          },
        );

        client.pause();

        try {
          yield* Effect.promise(
            /** Wait for the server to signal that the large write has started. */
            function awaitLargeResponseWrite() {
              return writing;
            },
          );

          yield* local.rotate();

          expectResponseStatus(
            yield* status(local, {
              transport: "ipc",
            }),
            204,
          );
        } finally {
          client.destroy();
        }
      },
    );
  },
);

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
            extra: "X:x\r\n".repeat(1100) + duplicate,
          }),
          401,
        );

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

const unix = it.effect.runIf(process.platform !== "win32");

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
