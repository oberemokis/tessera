import { NodeHttpClient } from "@effect/platform-node";
import { Effect, Predicate, Redacted, Schema as S, Stdio, Stream } from "effect";
import { CliError } from "effect/cli";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import { HttpApiClient, HttpApiError } from "effect/http-api";
import { cursor, cursorPosition, type ProgressFrame, type RunKey } from "../events/progress.ts";
import { ClientApi } from "./contract.ts";
import { Conflict } from "./operations.ts";

const socketPath = process.env.TESSERA_SOCKET;

/** Bind one dispatcher to the host's transport. A failed IPC connection must not fall back to TCP. */
export const transport =
  socketPath === undefined
    ? NodeHttpClient.layerUndici
    : NodeHttpClient.layerUndiciOptions({ connect: { socketPath } });

function localEndpoint(origin: string) {
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})$/u.exec(origin);
  const port = Number(match?.[1]);

  if (!(port >= 1024 && port <= 65535)) return false;
  if (socketPath === undefined) return true;

  if (process.platform === "win32")
    return /^\\\\\.\\pipe\\tessera-[a-f0-9-]{36}$/u.test(socketPath);

  return (
    socketPath.startsWith("/") &&
    socketPath.endsWith(`/tessera-${port}.sock`) &&
    Buffer.byteLength(socketPath) <= 103
  );
}

/** Bind the host's session once. No bearer, URL or transport override comes from command flags. */
export const client = Effect.gen(function* () {
  const { TESSERA_ORIGIN: origin, TESSERA_TOKEN: token } = process.env;
  if (!origin || !localEndpoint(origin) || !token || !/^[\w-]{43}$/u.test(token))
    return yield* Effect.fail("invalid");

  const authenticate = HttpClientRequest.bearerToken(Redacted.make(token));
  const api = yield* HttpApiClient.make(ClientApi, {
    baseUrl: origin,
    transformClient: HttpClient.mapRequest(authenticate),
  });

  return api.operations;
});

/** Decode flags before path interpolation or submission with the server's input schemas. */
export function input<A>(schema: S.ConstraintDecoder<A>, value: unknown) {
  return S.decodeUnknownEffect(schema)(value).pipe(Effect.mapError(() => "invalid" as const));
}

const write = Effect.fn(function* (value: unknown, channel: "stdout" | "stderr") {
  const io = yield* Stdio.Stdio;
  const line = JSON.stringify(value) + "\n";

  yield* Stream.run(Stream.succeed(line), io[channel]());
});

function failure(error: unknown) {
  if (
    error === "invalid" ||
    CliError.isCliError(error) ||
    error instanceof HttpApiError.BadRequest ||
    Predicate.isTagged(error, "PayloadTooLarge")
  )
    return { code: 2, error: "invalid" };

  if (error instanceof HttpApiError.Unauthorized) return { code: 3, error: "unauthorized" };
  if (error instanceof HttpApiError.Forbidden) return { code: 3, error: "forbidden" };
  if (error instanceof HttpApiError.NotFound) return { code: 4, error: "missing" };

  if (S.is(Conflict)(error)) return { code: 5, error: error.reason };

  return { code: 1, error: "unavailable" };
}

/** Do not print rejected arguments, request headers, response bodies or transport diagnostics. */
export const report = Effect.fn(function* (cause: unknown) {
  const { code, error } = failure(cause);

  yield* write({ error }, "stderr");
  process.exitCode = code;
});

function disconnected(error: unknown) {
  if (!HttpClientError.isHttpClientError(error)) return false;

  const reason = error.reason;
  return (
    reason._tag === "TransportError" ||
    (reason._tag === "DecodeError" && reason.response.status === 200)
  );
}

/** Retry the same encoded command identity once, before writing any result. */
export function reply<A, E>(request: Effect.Effect<A, E>) {
  return request.pipe(
    Effect.retry({ times: 1, while: disconnected }),
    Effect.flatMap((result) => write(result, "stdout")),
  );
}

function classify(run: RunKey, last: number | undefined, frame: ProgressFrame) {
  if (frame.event === "ready") return "ready";

  const { data, id } = frame;
  if (id !== cursor(data, data.sequence) || id !== cursor(run, data.sequence)) return "invalid";

  if (frame.event === "snapshot") return frame.data.cursor === id ? "apply" : "invalid";
  if (last !== undefined && data.sequence <= last) return "duplicate";

  return last !== undefined && data.sequence === last + 1 ? "apply" : "gap";
}

function reconnect(error: unknown) {
  return error === "closed" || error === "gap" || disconnected(error);
}

/** Resume from the last completed write. A closed connection is never a successful run result. */
export const watch = Effect.fn(function* (run: RunKey, after?: string) {
  let last = after === undefined ? undefined : cursorPosition(run, after);
  if (after !== undefined && last === undefined) return yield* Effect.fail("invalid");

  const api = yield* client;

  const emit = Effect.fn(function* (frame: ProgressFrame) {
    switch (classify(run, last, frame)) {
      case "duplicate":
        return;
      case "invalid":
        return yield* Effect.fail("protocol");
      case "gap":
        // Omit Last-Event-ID on the next attachment to request a fresh snapshot.
        last = undefined;
        return yield* Effect.fail("gap");
    }

    yield* write(frame, "stdout");
    if (frame.event !== "ready") last = frame.data.sequence;
  });

  const attach = Effect.gen(function* () {
    const headers = last === undefined ? {} : { "last-event-id": cursor(run, last) };
    const events = yield* api.events({ params: run, headers });

    yield* Stream.runForEach(events, emit);
    return yield* Effect.fail("closed");
  });

  yield* attach.pipe(Effect.retry({ times: 1, while: reconnect }));
});
