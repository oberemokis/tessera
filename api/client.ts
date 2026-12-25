import { NodeHttpClient } from "@effect/platform-node";
import { Effect, Predicate, Redacted, Schema as S } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import { HttpApiClient, HttpApiError } from "effect/http-api";
import { hasTrustedLaunch } from "../launch.ts";
import { ClientApi } from "./contract.ts";
import { AnswerConflict, type Artifact, Conflict } from "./operations.ts";

const socketPath = process.env.TESSERA_SOCKET;

/** Bind one HTTP agent to the host's transport. A failed IPC connection must not fall back to TCP. */
// Bun replaces Undici with its own version, which ignores the socket path and dials TCP.
export const transport =
  socketPath === undefined
    ? NodeHttpClient.layerNodeHttp
    : NodeHttpClient.layerNodeHttpOptions({
        socketPath,
      });

/** Require HTTP at 127.0.0.1 on ports 1024-65535 and validate any configured socket path. */
function localEndpoint(origin: string) {
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})$/u.exec(origin);

  const port = Number(match?.[1]);

  /** Reject privileged, out-of-range and nonnumeric ports. */
  function isLocalServicePort() {
    return port >= 1024 && port <= 65535;
  }

  if (!isLocalServicePort()) {
    return false;
  }

  if (socketPath === undefined) {
    return true;
  }

  if (process.platform === "win32") {
    return /^\\\\\.\\pipe\\tessera-[a-f0-9-]{36}$/u.test(socketPath);
  }

  return (
    socketPath.startsWith("/") &&
    socketPath.endsWith(`/tessera-${port}.sock`) &&
    Buffer.byteLength(socketPath) <= 103
  );
}

/** Bind the host's session once. No bearer, URL or transport override comes from client inputs. */
export const client = Effect.gen(function* () {
  // Checked before any connection, because the address may come from a foreign `.env`.
  if (!hasTrustedLaunch()) {
    return yield* Effect.fail("invalid");
  }

  const { TESSERA_ORIGIN: origin, TESSERA_TOKEN: token } = process.env;

  /** Accept credentials only when bound to a local origin. */
  function hasLocalOrigin() {
    return !!origin && localEndpoint(origin);
  }

  if (!hasLocalOrigin()) {
    return yield* Effect.fail("invalid");
  }

  if (!token) {
    return yield* Effect.fail("invalid");
  }

  // Only the unpadded base64url form issued by the host belongs in the header.
  if (!/^[\w-]{43}$/u.test(token)) {
    return yield* Effect.fail("invalid");
  }

  const authenticate = HttpClientRequest.bearerToken(Redacted.make(token));

  const api = yield* HttpApiClient.make(ClientApi, {
    baseUrl: origin,
    transformClient: HttpClient.mapRequest(authenticate),
  });

  return api.operations;
});

/** Decode failures reveal neither the rejected value nor details of the session schema. */
export function invalidInput() {
  return "invalid" as const;
}

/**
 * Encode an artifact for clients that return JSON rather than raw bytes.
 * @param reference Owner and digest from the validated request.
 * @param bytes Unmodified response body.
 * @returns The reference and standard base64 data, without project or session credentials.
 */
export function encodedArtifact(
  reference: Omit<typeof Artifact.Type, "projectId">,
  bytes: Uint8Array,
) {
  return {
    ownerId: reference.ownerId,
    digest: reference.digest,
    base64: Buffer.from(bytes).toString("base64"),
  };
}

/** Attach without a cursor so the service sends its current snapshot. */
function snapshotHeaders() {
  return {};
}

/** Resume the stream after the caller's validated event. */
function resumeHeaders(after: string) {
  return {
    "last-event-id": after,
  };
}

/** Keep the cursor header absent on initial attachment and gap recovery. */
export function progressHeaders(after?: string) {
  return after === undefined ? snapshotHeaders() : resumeHeaders(after);
}

/** Only retry a dropped connection or an unreadable success with the same command identity. */
export function disconnected(error: unknown) {
  if (!HttpClientError.isHttpClientError(error)) {
    return false;
  }

  const reason = error.reason;

  return (
    reason._tag === "TransportError" ||
    (reason._tag === "DecodeError" && reason.response.status === 200)
  );
}

/** Report a malformed or oversized request without echoing its contents. */
function invalidRequest() {
  return {
    code: 2,
    error: "invalid",
  };
}

/** Signal missing authentication with the client access-denied exit code. */
function authenticationRequired() {
  return {
    code: 3,
    error: "unauthorized",
  };
}

/** Distinguish a forbidden action from absent credentials. */
function accessDenied() {
  return {
    code: 3,
    error: "forbidden",
  };
}

/** Return the client's not-found status without including the identifier. */
function missingResource() {
  return {
    code: 4,
    error: "missing",
  };
}

/** Name why the server refused a command or a reply to a native request. */
type ConflictReason =
  /** The command conflicts with an earlier request, the run, its issue or the input limit. */
  | (typeof Conflict.Type)["reason"]
  /** The decision takes no reply any more, or it does not take this one. */
  | (typeof AnswerConflict.Type)["reason"];

/** Keep the public conflict reason, omitting the command or the reply itself. */
function clientConflict(reason: ConflictReason) {
  return {
    code: 5,
    error: reason,
  };
}

/** Hide transport details for unrecognized failures. */
function unavailableService() {
  return {
    code: 1,
    error: "unavailable",
  };
}

/** Classify safe client failures without disclosing transport or authentication details. */
export function failure(error: unknown) {
  /** The failure indicates invalid input, HTTP 400, or an oversized payload. */
  function isInvalidRequestFailure() {
    return (
      error === "invalid" ||
      error instanceof HttpApiError.BadRequest ||
      Predicate.isTagged(error, "PayloadTooLarge")
    );
  }

  if (isInvalidRequestFailure()) {
    return invalidRequest();
  }

  if (error instanceof HttpApiError.Unauthorized) {
    return authenticationRequired();
  }

  if (error instanceof HttpApiError.Forbidden) {
    return accessDenied();
  }

  if (error instanceof HttpApiError.NotFound) {
    return missingResource();
  }

  if (S.is(Conflict)(error)) {
    return clientConflict(error.reason);
  }

  // Both conflicts have the same tag, so only the reasons of the schema tell them apart.
  if (S.is(AnswerConflict)(error)) {
    return clientConflict(error.reason);
  }

  return unavailableService();
}
