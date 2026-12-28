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
  Answer,
  AnswerConflict,
  AnswerReceipt,
  Artifact,
  CiPreview,
  CiReceipt,
  CiSelection,
  CiStart,
  CiState,
  Configuration,
  Conflict,
  Control,
  Decision,
  ImportedInput,
  InputRefusal,
  InputSelection,
  IssueRuns,
  IssueSelection,
  PendingView,
  Plan,
  Receipt,
  RunSource,
  RunTarget,
  Selection,
  SourceRemoval,
  SourceRemovalReceipt,
  Start,
  Status,
  Target,
  TriggerRefresh,
  TriggerReport,
  TriggerSelection,
  TriggerState,
} from "./operations.ts";

/** Both local transports authenticate and consume the bearer before dispatch. */
export class LocalAccess extends HttpApiMiddleware.Service<LocalAccess>()(
  "tessera/api/LocalAccess",
  {
    /** Require a local transport credential on every operation. */
    security: {
      /** Authenticate the bearer supplied by the calling client. */
      localBearer: HttpApiSecurity.bearer,
    },
    /** Keep transport failures bodyless to avoid leaking protected data. */
    error: [
      /** Reject an invalid request. */
      Error.BadRequestNoContent,
      /** Require a valid transport credential. */
      Error.UnauthorizedNoContent,
      /** Deny a request outside the caller's authority. */
      Error.ForbiddenNoContent,
      /** Do not disclose a missing resource. */
      Error.NotFoundNoContent,
      /** Report an unavailable dependency. */
      Error.ServiceUnavailableNoContent,
      /** Hide internal diagnostics from the caller. */
      Error.InternalServerErrorNoContent,
    ],
  },
) {}

// A plain Void would also match unrelated failures during union encoding.

/** Callers receive a distinct oversized-payload error for an empty HTTP 413 response. */
const tooLarge = S.TaggedStruct("PayloadTooLarge", {}).pipe(
  HttpApiSchema.asNoContent({
    /** Interpret an empty HTTP 413 response as an oversized payload error. */
    decode: () => ({
      _tag: "PayloadTooLarge" as const,
    }),
  }),
  HttpApiSchema.status(413),
);

/** Every endpoint with a body can refuse its size and its media type. */
const bodyErrors = [
  /** Return a bodyless error for an oversized payload. */
  tooLarge,
  /** Describe an unsupported media type with HTTP 415. */
  S.String.pipe(HttpApiSchema.asText(), HttpApiSchema.status(415)),
] as const;

/** Mutating endpoints share the same receipt and error representation. */
const command = {
  /** Return the committed receipt, including for a verified replay. */
  success: Receipt,
  /** Distinguish a conflict from size and media-type failures. */
  error: [
    /** Report a conflicting command with HTTP 409. */
    Conflict.pipe(HttpApiSchema.status(409)),
    /** Report a refused body like every other endpoint with one. */
    ...bodyErrors,
  ],
} as const;

const project = "/v1/projects/:projectId";

const execution = `${project}/runs/:runId/executions/:executionId`;

const { projectId, taskId, profile } = Selection.fields;

/** Define the operations shared by generated clients and the local HTTP server. */
const operations = HttpApiGroup.make("operations").add(
  /** Start a guided execution. */
  Endpoint.post("start", "/v1/start", {
    /** Use the standard command response contract. */
    ...command,
    /** Validate the task, actor and execution selected by the caller. */
    payload: Start,
  }),
  /** Pause, resume or cancel an execution. */
  Endpoint.post("control", "/v1/control", {
    /** Use the standard command response contract. */
    ...command,
    /** Require the submitted action and its original ticket. */
    payload: Control,
  }),
  /** Record an approval decision. */
  Endpoint.post("decide", "/v1/decisions", {
    /** Use the standard command response contract. */
    ...command,
    /** Validate the decision against the supplied plan identity. */
    payload: Decision,
  }),
  /** Read the run's current projection. */
  Endpoint.get("snapshot", `${project}/runs/:runId/snapshot`, {
    /** Select the project and run. */
    params: RunTarget,
    /** Return a snapshot at a committed cursor. */
    success: Snapshot,
  }),
  /** Follow one run's progress stream. */
  Endpoint.get("events", `${project}/runs/:runId/events`, {
    /** Select the project and run to follow. */
    params: RunTarget,
    /** Allow the client to resume from an observed cursor. */
    headers: {
      /** Omit the header for a new subscription. */
      "last-event-id": S.optionalKey(S.NonEmptyString),
    },
    /** Send progress as server-sent events. */
    success: HttpApiSchema.StreamSse({
      /** Encode each update using the progress frame schema. */
      events: ProgressFrame,
    }),
  }),
  /** Read the public phase for one execution. */
  Endpoint.get("status", `${execution}/status`, {
    /** Identify the execution within its run. */
    params: Target,
    /** Return the current phase and public evidence reference. */
    success: Status,
  }),
  /** Read the plan presented for approval. */
  Endpoint.get("plan", `${execution}/plan`, {
    /** Identify the execution under review. */
    params: Target,
    /** Return the plan and the ticket used to decide it. */
    success: Plan,
  }),
  /** Inspect the task configuration before launch. */
  Endpoint.get("configuration", `${project}/tasks/:taskId/configuration`, {
    /** Address one task in one project. */
    params: {
      /** Select the owning project. */
      projectId,
      /** Select a task within the project. */
      taskId,
    },
    /** Allow an explicit profile selection. */
    query: {
      /** Use the task default when no profile is supplied. */
      profile,
    },
    /** Return the resolved public configuration. */
    success: Configuration,
  }),
  /** List the runs that started from one issue. */
  Endpoint.get("issueRuns", `${project}/issue-runs`, {
    /** Address one project. */
    params: {
      /** Select the owning project. */
      projectId,
    },
    /** Name the issue in the query, because its reference contains a number sign. */
    query: {
      /** Require the reference of exactly one issue. */
      issue: IssueSelection.fields.issue,
    },
    /** Return the verified issue and the runs that the caller may read. */
    success: IssueRuns,
  }),
  /** Read the captured issue of one execution. */
  Endpoint.get("runSource", `${execution}/source`, {
    /** Identify the execution within its run. */
    params: Target,
    /** Return the captured quotes and whether they are still current. */
    success: RunSource,
  }),
  /** Remove the captured issue text of one execution for good. */
  Endpoint.post("removeSource", "/v1/source-removals", {
    /** Validate the execution, the request identifier and the stated reason. */
    payload: SourceRemoval,
    /** Return the record of the removal, including for a repeated request. */
    success: SourceRemovalReceipt,
    /** Distinguish a request that contradicts an earlier removal from a refused body. */
    error: [
      /** Report a text that another request removed, or a used request ID, with HTTP 409. */
      Conflict.pipe(HttpApiSchema.status(409)),
      /** Report a refused body like every other endpoint with one. */
      ...bodyErrors,
    ],
  }),
  /** Check a workflow start without starting it. */
  Endpoint.post("ciPreview", "/v1/ci/preview", {
    /** Validate the same request that a start would send. */
    payload: CiStart,
    /** Return the first reason against the start and the terms of an approval. */
    success: CiPreview,
    /** Report only a refused body. A refused start is a part of the preview. */
    error: bodyErrors,
  }),
  /** Start one workflow with the approval of the owner. */
  Endpoint.post("ciStart", "/v1/ci", {
    /** Validate the repository, the workflow, the target and the inputs. */
    payload: CiStart,
    /** Return what is known about the start, including for a repeated request. */
    success: CiReceipt,
    /** Report only a refused body. A refused start is a receipt, so there is no conflict. */
    error: bodyErrors,
  }),
  /** Read the CI operations of the run that contains the execution. */
  Endpoint.get("ciState", `${execution}/ci`, {
    /** Identify the execution within its run. */
    params: Target,
    /** Name the repository whose actions are listed. */
    query: {
      /** Require exactly one configured alias. */
      repository: CiSelection.fields.repository,
    },
    /** Return the operations with their gates and the list of actions. */
    success: CiState,
  }),
  /** Read what the triggers of a project decided. */
  Endpoint.get("triggerState", `${project}/triggers`, {
    /** Address one project. */
    params: TriggerSelection,
    /** Return the newest decisions and the evidence of their runs. */
    success: TriggerState,
  }),
  /** Judge one object with the present rules. */
  Endpoint.post("triggerRefresh", "/v1/triggers/refresh", {
    /** Validate the alias and the name of the object. */
    payload: TriggerRefresh,
    /** Return one outcome for each rule, including for a repeated request. */
    success: TriggerReport,
    /** Report only a refused body. An object without an effect is a part of the report. */
    error: bodyErrors,
  }),
  /** List the native requests of one execution. */
  Endpoint.get("pending", `${execution}/decisions`, {
    /** Identify the execution within its run. */
    params: Target,
    /** Return the decisions, where to answer them and what the adapter lacks. */
    success: PendingView,
  }),
  /** Reply to one native request. This decides about no plan. */
  Endpoint.post("answer", "/v1/decisions/answer", {
    /** Validate the decision, the digest of the shown request and the reply. */
    payload: Answer,
    /** Return what is known about the reply, including for a repeated request. */
    success: AnswerReceipt,
    /** Distinguish a reply that was not sent from a refused body. */
    error: [
      /** Report the reason against the reply with HTTP 409. */
      AnswerConflict.pipe(HttpApiSchema.status(409)),
      /** Report a refused body like every other endpoint with one. */
      ...bodyErrors,
    ],
  }),
  /** Import one file for later starts. */
  Endpoint.post("importInput", `${project}/inputs`, {
    /** Address one project. */
    params: {
      /** Select the project that receives the file. */
      projectId,
    },
    /** Name the type in the query, because the body holds nothing but the file. */
    query: {
      /** Require the claim of exactly one accepted type. */
      type: InputSelection.fields.type,
    },
    /** Take the bytes of the file without JSON conversion. */
    payload: S.Uint8Array.pipe(HttpApiSchema.asUint8Array()),
    /** Return the reference of the stored file. */
    success: ImportedInput,
    /** Distinguish an unusable file from a refused body. */
    error: [
      /** Report the problem of an unusable file with HTTP 422. */
      InputRefusal.pipe(HttpApiSchema.status(422)),
      /** Report a refused body like every other endpoint with one. */
      ...bodyErrors,
    ],
  }),
  /** Read published evidence by content identity. */
  Endpoint.get("artifact", `${project}/artifacts/:ownerId/:digest`, {
    /** Identify the project, owner and digest. */
    params: Artifact,
    /** Return binary content without JSON conversion. */
    success: S.Uint8Array.pipe(HttpApiSchema.asUint8Array()),
  }),
);

/** Generate clients and the served OpenAPI document from this same versioned contract. */
export const ClientApi = HttpApi.make("tessera")
  .add(operations)
  .middleware(LocalAccess)
  .annotate(HttpApi.ParseOptions, {
    onExcessProperty: "error",
  })
  .annotate(HttpApi.HeadersParseOptions, {})
  .annotate(OpenApi.Title, "Tessera local API")
  .annotate(OpenApi.Version, "1.0.0");
