import { Schema as S } from "effect";
import {
  HttpApi,
  HttpApiEndpoint as Endpoint,
  HttpApiError as Error,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSchema,
  HttpApiSecurity,
  OpenApi,
} from "effect/http-api";
import { ProgressFrame, Snapshot } from "../events/progress.ts";
import {
  Artifact,
  Configuration,
  Conflict,
  Control,
  Decision,
  Plan,
  Receipt,
  RunTarget,
  Selection,
  Start,
  Status,
  Target,
} from "./operations.ts";

/** Both local transports authenticate and consume the bearer before dispatch. */
export class LocalAccess extends HttpApiMiddleware.Service<LocalAccess>()(
  "tessera/api/LocalAccess",
  {
    security: { localBearer: HttpApiSecurity.bearer },
    error: [
      Error.BadRequestNoContent,
      Error.UnauthorizedNoContent,
      Error.ForbiddenNoContent,
      Error.NotFoundNoContent,
      Error.ServiceUnavailableNoContent,
      Error.InternalServerErrorNoContent,
    ],
  },
) {}

// A plain Void would also match unrelated failures during union encoding.
const tooLarge = S.TaggedStruct("PayloadTooLarge", {}).pipe(
  HttpApiSchema.asNoContent({ decode: () => ({ _tag: "PayloadTooLarge" as const }) }),
  HttpApiSchema.status(413),
);

const command = {
  success: Receipt,
  error: [
    Conflict.pipe(HttpApiSchema.status(409)),
    tooLarge,
    S.String.pipe(HttpApiSchema.asText(), HttpApiSchema.status(415)),
  ],
} as const;

const project = "/v1/projects/:projectId";
const execution = `${project}/runs/:runId/executions/:executionId`;
const { projectId, taskId, profile } = Selection.fields;

const operations = HttpApiGroup.make("operations").add(
  Endpoint.post("start", "/v1/start", { ...command, payload: Start }),
  Endpoint.post("control", "/v1/control", { ...command, payload: Control }),
  Endpoint.post("decide", "/v1/decisions", { ...command, payload: Decision }),
  Endpoint.get("snapshot", `${project}/runs/:runId/snapshot`, {
    params: RunTarget,
    success: Snapshot,
  }),
  Endpoint.get("events", `${project}/runs/:runId/events`, {
    params: RunTarget,
    headers: { "last-event-id": S.optionalKey(S.NonEmptyString) },
    success: HttpApiSchema.StreamSse({ events: ProgressFrame }),
  }),
  Endpoint.get("status", `${execution}/status`, { params: Target, success: Status }),
  Endpoint.get("plan", `${execution}/plan`, { params: Target, success: Plan }),
  Endpoint.get("configuration", `${project}/tasks/:taskId/configuration`, {
    params: { projectId, taskId },
    query: { profile },
    success: Configuration,
  }),
  Endpoint.get("artifact", `${project}/artifacts/:ownerId/:digest`, {
    params: Artifact,
    success: S.Uint8Array.pipe(HttpApiSchema.asUint8Array()),
  }),
);

/** Generate clients and the served OpenAPI document from this same versioned contract. */
export const ClientApi = HttpApi.make("tessera")
  .add(operations)
  .middleware(LocalAccess)
  .annotate(HttpApi.ParseOptions, { onExcessProperty: "error" })
  .annotate(HttpApi.HeadersParseOptions, {})
  .annotate(OpenApi.Title, "Tessera local API")
  .annotate(OpenApi.Version, "1.0.0");
