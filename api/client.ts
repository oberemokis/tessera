import { NodeHttpClient } from "@effect/platform-node";
import { Effect, Predicate, Redacted, Schema as S } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import { HttpApiClient, HttpApiError } from "effect/http-api";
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

/** Bind the host's session once. No bearer, URL or transport override comes from client inputs. */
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

/** Only retry a dropped connection or an unreadable success with the same command identity. */
export function disconnected(error: unknown) {
  if (!HttpClientError.isHttpClientError(error)) return false;

  const reason = error.reason;
  return (
    reason._tag === "TransportError" ||
    (reason._tag === "DecodeError" && reason.response.status === 200)
  );
}

/** Classify safe client failures without disclosing transport or authentication details. */
export function failure(error: unknown) {
  if (
    error === "invalid" ||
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
