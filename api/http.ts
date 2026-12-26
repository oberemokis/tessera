import { NodeHttpServer } from "@effect/platform-node";
import { ByteSize, Effect, Layer } from "effect";
import { HttpApiBuilder, HttpApiError } from "effect/http-api";
import { HttpIncomingMessage, HttpRouter } from "effect/http";
import { ClientApi, LocalAccess } from "./contract.ts";
import { serveLocal } from "./local-server.ts";
import {
  maxIdentifierLength,
  Operations,
  type AnswerFailure,
  type CommandFailure,
  type Failure,
  type ImportFailure,
} from "./operations.ts";

/** Map denial, missing resources, and unavailability to HTTP 403, 404, and 503 respectively. */
function response(error: Failure) {
  switch (error._tag) {
    case "Denied":
      return new HttpApiError.Forbidden();
    case "Missing":
      return new HttpApiError.NotFound();
    case "Unavailable":
      return new HttpApiError.ServiceUnavailable();
  }
}

/** Preserve command conflicts and convert other failures to HTTP errors. */
function commandResponse(error: CommandFailure) {
  return error._tag === "Conflict" ? error : response(error);
}

/** Preserve the reason against a reply and convert other failures to HTTP errors. */
function answerResponse(error: AnswerFailure) {
  return error._tag === "Conflict" ? error : response(error);
}

/** Preserve the problem of a refused file and convert other failures to HTTP errors. */
function importResponse(error: ImportFailure) {
  return "input" in error ? error : response(error);
}

const handlers = HttpApiBuilder.group(
  ClientApi,
  "operations",
  /** Build the HTTP operations group for commands, queries, and event streams. */
  function prepareOperationsGroup(group) {
    return Effect.gen(
      /** Bind every HTTP endpoint to the same application operations service. */
      function* bindOperationEndpoints() {
        const operations = yield* Operations;

        return group
          .handle(
            "start",
            /** Submit the start request, preserving conflicts and translating other failures into HTTP errors. */
            function startExecution({ payload }) {
              return operations.start(payload).pipe(Effect.mapError(commandResponse));
            },
          )
          .handle(
            "control",
            /** Request a pause, resume, or cancellation and preserve conflicts in HTTP responses. */
            function applyExecutionControl({ payload }) {
              return operations.control(payload).pipe(Effect.mapError(commandResponse));
            },
          )
          .handle(
            "decide",
            /** Forward ticket approval or rejection and preserve conflicts in HTTP responses. */
            function submitPlanDecision({ payload }) {
              return operations.decide(payload).pipe(Effect.mapError(commandResponse));
            },
          )
          .handle(
            "snapshot",
            /** Retrieve the requested snapshot and translate failures into HTTP errors. */
            function fetchSnapshot({ params }) {
              return operations.snapshot(params).pipe(Effect.mapError(response));
            },
          )
          .handle(
            "events",
            /** Stream run events using the last event ID header when supplied. */
            function streamRunEvents({ params, headers }) {
              /** Map invalid event cursors to HTTP 400 and preserve standard failure mappings. */
              function mapEventStreamFailure(
                error:
                  /** Map service errors to their public HTTP status. */
                  | Failure
                  /** Reject a malformed progress cursor before streaming. */
                  | {
                      /** Malformed progress cursors are not service failures. */
                      readonly _tag: "InvalidCursor";
                    },
              ) {
                return error._tag === "InvalidCursor"
                  ? new HttpApiError.BadRequest()
                  : response(error);
              }

              return operations
                .events(params, headers["last-event-id"])
                .pipe(Effect.mapError(mapEventStreamFailure));
            },
          )
          .handle(
            "status",
            /** Retrieve the execution status and translate failures into HTTP errors. */
            function fetchExecutionStatus({ params }) {
              return operations.status(params).pipe(Effect.mapError(response));
            },
          )
          .handle(
            "plan",
            /** Retrieve the frozen execution plan and translate failures into HTTP errors. */
            function fetchExecutionPlan({ params }) {
              return operations.plan(params).pipe(Effect.mapError(response));
            },
          )
          .handle(
            "configuration",
            /** Combine task path parameters and optional profile selection to retrieve the resolved configuration. */
            function resolveTaskConfiguration({ params, query }) {
              return operations
                .configuration({
                  ...params,
                  ...query,
                })
                .pipe(Effect.mapError(response));
            },
          )
          .handle(
            "issueRuns",
            /** Combine the project with the issue reference to list the runs of the issue. */
            function listIssueRuns({ params, query }) {
              return operations
                .issueRuns({
                  ...params,
                  ...query,
                })
                .pipe(Effect.mapError(response));
            },
          )
          .handle(
            "runSource",
            /** Retrieve the captured issue of an execution and translate failures into HTTP errors. */
            function fetchRunSource({ params }) {
              return operations.runSource(params).pipe(Effect.mapError(response));
            },
          )
          .handle(
            "removeSource",
            /** Remove a captured issue text and preserve a conflict with an earlier removal. */
            function removeRunSource({ payload }) {
              return operations.removeSource(payload).pipe(Effect.mapError(commandResponse));
            },
          )
          .handle(
            "ciPreview",
            /** Check a workflow start and translate failures into HTTP errors. */
            function previewWorkflowStart({ payload }) {
              return operations.ciPreview(payload).pipe(Effect.mapError(response));
            },
          )
          .handle(
            "ciStart",
            /** Submit a workflow start. A refusal is a receipt, so only failures become HTTP errors. */
            function startWorkflow({ payload }) {
              return operations.ciStart(payload).pipe(Effect.mapError(response));
            },
          )
          .handle(
            "ciState",
            /** Combine the execution with the alias to read the CI state of its run. */
            function fetchCiState({ params, query }) {
              return operations
                .ciState({
                  ...params,
                  ...query,
                })
                .pipe(Effect.mapError(response));
            },
          )
          .handle(
            "triggerState",
            /** Read what the triggers of a project did and translate failures into HTTP errors. */
            function fetchTriggerState({ params }) {
              return operations.triggerState(params).pipe(Effect.mapError(response));
            },
          )
          .handle(
            "triggerRefresh",
            /** Judge one object now. A refusal of a rule is a part of the report, not an error. */
            function refreshTrigger({ payload }) {
              return operations.triggerRefresh(payload).pipe(Effect.mapError(response));
            },
          )
          .handle(
            "pending",
            /** List the native requests of an execution and translate failures into HTTP errors. */
            function listPendingDecisions({ params }) {
              return operations.pending(params).pipe(Effect.mapError(response));
            },
          )
          .handle(
            "answer",
            /** Send the reply to a native request and preserve the reason of a refusal. */
            function answerPendingDecision({ payload }) {
              return operations.answer(payload).pipe(Effect.mapError(answerResponse));
            },
          )
          .handle(
            "importInput",
            /** Combine the project, the claimed type and the raw body to import one file. */
            function importFile({ params, query, payload }) {
              return operations
                .importInput({
                  ...params,
                  ...query,
                  bytes: payload,
                })
                .pipe(Effect.mapError(importResponse));
            },
          )
          .handle(
            "artifact",
            /** Retrieve artifact bytes by project, owner, and digest, translating failures into HTTP errors. */
            function fetchEvidenceBytes({ params }) {
              return operations.artifact(params).pipe(Effect.mapError(response));
            },
          );
      },
    );
  },
);

/** Keep a command small, because the server holds its whole body in memory: 64 KiB. */
const commandBodyLimit = ByteSize.kibibytes(64);

/** Let the largest document of an import through: 10 MiB. The inspection limits pictures further. */
const importBodyLimit = ByteSize.kibibytes(10_240);

/** Choose the limit by the identifier of the endpoint, so that only the import takes a large body. */
function bodyLimit(identifier: string) {
  return identifier === "importInput" ? importBodyLimit : commandBodyLimit;
}

// Only serveLocal can invoke the handler. Its authentication step removes the secret header.
const access = Layer.succeed(LocalAccess, {
  /** Limit the body of each authenticated local request before anything reads it. */
  localBearer: (operation, { endpoint }) =>
    Effect.provideService(
      operation,
      HttpIncomingMessage.MaxBodySize,
      bodyLimit(endpoint.identifier),
    ),
});

const routes = HttpApiBuilder.layer(ClientApi, {
  openapiPath: "/openapi.json",
}).pipe(
  Layer.provide(handlers),
  Layer.provide(access),
  Layer.provide(NodeHttpServer.layerHttpServices),
);

/** Serve one set of application operations on both authenticated listeners in the caller's scope. */
export const serveApi = Effect.fn(function* (settings: unknown) {
  const app = yield* HttpRouter.toHttpEffect(routes).pipe(
    Effect.provideService(HttpRouter.RouterConfig, {
      maxParamLength: maxIdentifierLength,
    }),
  );

  const scope = yield* Effect.scope;

  const handler = yield* NodeHttpServer.makeHandler(app, {
    scope,
  });

  return yield* serveLocal(settings, handler);
});
