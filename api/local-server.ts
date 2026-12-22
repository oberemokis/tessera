import { Effect, Schema as S, type Redacted, type Scope } from "effect";
import {
  boundary,
  hasCode,
  listen,
  LocalServerError,
  stop,
  type LocalHandler,
} from "./local-http.ts";
import { unixSocket } from "./local-socket.ts";
import { ownerPipe } from "./owner-pipe.ts";

export { LocalServerError };

/** Hand the redacted bearer only to trusted clients. Rotation disconnects current streams. */
export type LocalServer = {
  /** Clients receive the local HTTP origin with its host and port. */
  readonly origin: string;

  /** Clients receive the Unix socket or Windows pipe path. */
  readonly path: string;

  /** Clients receive the current bearer token in redacted form. */
  readonly token: Redacted.Redacted<string>;

  /** Callers can rotate the bearer token to disconnect current streams. */
  readonly rotate: () => Effect.Effect<void, LocalServerError>;
};

/** Supply only the loopback host, port, and optional socket directory. */
const settings = S.Struct({
  /** Callers must use the IPv4 loopback address 127.0.0.1. */
  host: S.Literal("127.0.0.1"),

  /** Supply an integer port from 1024 through 65535 inclusive. */
  port: S.Int.check(
    S.isBetween({
      minimum: 1024,
      maximum: 65535,
    }),
  ),

  /** Callers may supply a nonempty socket directory path. */
  directory: S.optionalKey(S.NonEmptyString),
});

/** Startup accepts a validated loopback host, port, and optional socket directory. */
type Settings = typeof settings.Type;

/** Reject unrecognized listener settings before binding a local endpoint. */
const decode = S.decodeUnknownEffect(settings, {
  onExcessProperty: "error",
});

/** Report contention without revealing a socket path. */
function busyEndpoint() {
  return new LocalServerError({
    reason: "busy",
  });
}

/** Hide transport details when the local endpoint is unavailable. */
function unavailableEndpoint() {
  return new LocalServerError({
    reason: "unavailable",
  });
}

/** Preserve server errors, classify address conflicts as busy, and report other failures as unavailable. */
function failure(error: unknown) {
  if (error instanceof LocalServerError) {
    return error;
  }

  if (hasCode(error, "EADDRINUSE")) {
    return busyEndpoint();
  }

  return unavailableEndpoint();
}

/** Callers receive shared controls for local listeners, access, and bearer credentials. */
type LocalBoundary = ReturnType<typeof boundary>;

/** Callers receive an endpoint path, asynchronous shutdown, and optional revocation. */
type LocalIpc = {
  /** Clients use this path to reach the pipe or socket. */
  readonly path: string;

  /** Callers can await shutdown of the socket or pipe. */
  readonly close: () => Promise<void>;

  /** Endpoints may offer asynchronous revocation during credential rotation. */
  readonly revoke?: () => Promise<void>;
};

/** Reject invalid local transport settings before binding. */
function invalidEndpoint() {
  return new LocalServerError({
    reason: "invalid",
  });
}

/** Start a Windows pipe or Unix socket, rejecting unsupported platform and directory combinations. */
async function startIpc(local: LocalBoundary, { directory, port }: Settings): Promise<LocalIpc> {
  /** The server runs on Windows without a supplied socket directory. */
  function isWindowsWithoutDirectory() {
    return process.platform === "win32" && directory === undefined;
  }

  if (isWindowsWithoutDirectory()) {
    return ownerPipe(port, local.disable);
  }

  /** Only macOS and Linux support this listener. */
  function supportsUnixSocket() {
    return process.platform === "darwin" || process.platform === "linux";
  }

  if (!supportsUnixSocket()) {
    throw invalidEndpoint();
  }

  if (!directory) {
    throw invalidEndpoint();
  }

  return unixSocket(local.listener("unix"), directory, port);
}

/** Provide uninterruptible credential rotation that rejects overlapping requests as busy. */
function rotation(local: LocalBoundary, ipc: LocalIpc) {
  let rotating = false;

  /** Rotate credentials, request revocation when available, and disable access if either fails. */
  async function rotate() {
    if (rotating) {
      throw busyEndpoint();
    }

    rotating = true;

    try {
      local.rotate();

      await ipc.revoke?.();
    } catch (error) {
      local.disable();

      throw error;
    } finally {
      rotating = false;
    }
  }

  // Never leave an unacknowledged relay command for the next rotation.
  return (
    /** Run credential rotation without interruption and convert failures to local server errors. */
    function rotateBearerToken() {
      return Effect.tryPromise({
        try: rotate,
        catch: failure,
      }).pipe(Effect.uninterruptible);
    }
  );
}

/** Expose the HTTP origin, local endpoint path, current token, and rotation control. */
function endpoints(authority: string, ipc: LocalIpc, local: LocalBoundary): LocalServer {
  return {
    origin: "http://" + authority,
    path: ipc.path,

    /** Return the current redacted bearer token on each access. */
    get token() {
      return local.credential();
    },
    rotate: rotation(local, ipc),
  };
}

/** Start TCP before IPC, closing both listeners if activation fails. */
async function start(options: Settings, handle: LocalHandler) {
  const { host, port } = options;

  const authority = `${host}:${port}`;

  const local = boundary(authority, handle);

  const tcp = local.listener("tcp");

  // Serialize stale socket recovery and hold the lease until IPC has stopped.
  await listen(tcp, {
    host,
    port,
  });

  /** Stop the TCP listener before propagating the local endpoint startup failure. */
  async function stopTcpOnIpcFailure(error: unknown): Promise<never> {
    await stop(tcp);

    throw error;
  }

  const ipc = await startIpc(local, options).catch(stopTcpOnIpcFailure);

  /** Disable access, close IPC, and stop TCP even if IPC shutdown fails. */
  async function close() {
    local.disable();

    try {
      await ipc.close();
    } finally {
      await stop(tcp);
    }
  }

  if (!local.enable()) {
    await close();

    throw unavailableEndpoint();
  }

  return {
    server: endpoints(authority, ipc, local),
    close,
  };
}

/** Bind both local HTTP endpoints or fail closed. The calling scope owns both listeners. */
export function serveLocal(
  input: unknown,
  handle: LocalHandler,
): Effect.Effect<LocalServer, LocalServerError, Scope.Scope> {
  /** Validate settings and acquire both local listeners with their shared shutdown operation. */
  const acquire = Effect.gen(function* () {
    /** Report settings validation failures as invalid local server configuration. */
    function invalidSettingsError() {
      return invalidEndpoint();
    }

    const options = yield* decode(input).pipe(Effect.mapError(invalidSettingsError));

    /** Start the local server with validated options and the supplied request handler. */
    function startListener() {
      return start(options, handle);
    }

    return yield* Effect.tryPromise({
      try: startListener,
      catch: failure,
    });
  });

  /** Return the server interface while leaving cleanup to the calling scope. */
  function exposeLocalServer({ server }: Effect.Success<typeof acquire>) {
    return server;
  }

  return Effect.acquireRelease(
    acquire,
    /** Close both listeners at scope exit and treat shutdown errors as fatal. */
    function releaseLocalListeners({ close }) {
      return Effect.tryPromise({
        try: close,
        catch: failure,
      }).pipe(Effect.orDie);
    },
  ).pipe(Effect.map(exposeLocalServer));
}
