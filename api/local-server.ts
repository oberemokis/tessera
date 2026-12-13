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
  readonly origin: string;
  readonly path: string;
  readonly token: Redacted.Redacted<string>;
  readonly rotate: () => Effect.Effect<void, LocalServerError>;
};

const settings = S.Struct({
  host: S.Literal("127.0.0.1"),
  port: S.Int.check(S.isBetween({ minimum: 1024, maximum: 65535 })),
  directory: S.optionalKey(S.NonEmptyString),
});
type Settings = typeof settings.Type;
const decode = S.decodeUnknownEffect(settings, { onExcessProperty: "error" });

function failure(error: unknown) {
  if (error instanceof LocalServerError) return error;
  if (hasCode(error, "EADDRINUSE")) return new LocalServerError({ reason: "busy" });

  return new LocalServerError({ reason: "unavailable" });
}

type LocalBoundary = ReturnType<typeof boundary>;
type LocalIpc = {
  readonly path: string;
  readonly close: () => Promise<void>;
  readonly revoke?: () => Promise<void>;
};

async function startIpc(local: LocalBoundary, { directory, port }: Settings): Promise<LocalIpc> {
  if (process.platform === "win32" && directory === undefined)
    return ownerPipe(port, local.disable);

  if ((process.platform === "darwin" || process.platform === "linux") && directory) {
    return unixSocket(local.listener("unix"), directory, port);
  }

  throw new LocalServerError({ reason: "invalid" });
}

function rotation(local: LocalBoundary, ipc: LocalIpc) {
  let rotating = false;

  async function rotate() {
    if (rotating) throw new LocalServerError({ reason: "busy" });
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
  return () => Effect.tryPromise({ try: rotate, catch: failure }).pipe(Effect.uninterruptible);
}

function endpoints(authority: string, ipc: LocalIpc, local: LocalBoundary): LocalServer {
  return {
    origin: "http://" + authority,
    path: ipc.path,
    get token() {
      return local.credential();
    },
    rotate: rotation(local, ipc),
  };
}

async function start(options: Settings, handle: LocalHandler) {
  const { host, port } = options;
  const authority = `${host}:${port}`;
  const local = boundary(authority, handle);
  const tcp = local.listener("tcp");

  // Serialize stale socket recovery and hold the lease until IPC has stopped.
  await listen(tcp, { host, port });

  const ipc = await startIpc(local, options).catch(async (error: unknown) => {
    await stop(tcp);
    throw error;
  });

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
    throw new LocalServerError({ reason: "unavailable" });
  }

  return { server: endpoints(authority, ipc, local), close };
}

/** Bind both local HTTP endpoints or fail closed. The calling scope owns both listeners. */
export function serveLocal(
  input: unknown,
  handle: LocalHandler,
): Effect.Effect<LocalServer, LocalServerError, Scope.Scope> {
  const acquire = Effect.gen(function* () {
    const options = yield* decode(input).pipe(
      Effect.mapError(() => new LocalServerError({ reason: "invalid" })),
    );

    return yield* Effect.tryPromise({ try: () => start(options, handle), catch: failure });
  });

  return Effect.acquireRelease(acquire, ({ close }) =>
    Effect.tryPromise({ try: close, catch: failure }).pipe(Effect.orDie),
  ).pipe(Effect.map(({ server }) => server));
}
