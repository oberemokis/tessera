import { NodeHttpServer } from "@effect/platform-node";
import { ByteSize, Effect, Layer } from "effect";
import { HttpApiBuilder, HttpApiError } from "effect/http-api";
import { HttpIncomingMessage, HttpRouter } from "effect/http";
import { ClientApi, LocalAccess } from "./contract.ts";
import { serveLocal } from "./local-server.ts";
import {
  maxIdentifierLength,
  Operations,
  type CommandFailure,
  type Failure,
} from "./operations.ts";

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

function commandResponse(error: CommandFailure) {
  return error._tag === "Conflict" ? error : response(error);
}

const handlers = HttpApiBuilder.group(ClientApi, "operations", (group) =>
  Effect.gen(function* () {
    const operations = yield* Operations;

    return group
      .handle("start", ({ payload }) =>
        operations.start(payload).pipe(Effect.mapError(commandResponse)),
      )
      .handle("control", ({ payload }) =>
        operations.control(payload).pipe(Effect.mapError(commandResponse)),
      )
      .handle("decide", ({ payload }) =>
        operations.decide(payload).pipe(Effect.mapError(commandResponse)),
      )
      .handle("snapshot", ({ params }) =>
        operations.snapshot(params).pipe(Effect.mapError(response)),
      )
      .handle("events", ({ params, headers }) =>
        operations
          .events(params, headers["last-event-id"])
          .pipe(
            Effect.mapError((error) =>
              error._tag === "InvalidCursor" ? new HttpApiError.BadRequest() : response(error),
            ),
          ),
      )
      .handle("status", ({ params }) => operations.status(params).pipe(Effect.mapError(response)))
      .handle("plan", ({ params }) => operations.plan(params).pipe(Effect.mapError(response)))
      .handle("configuration", ({ params, query }) =>
        operations.configuration({ ...params, ...query }).pipe(Effect.mapError(response)),
      )
      .handle("artifact", ({ params }) =>
        operations.artifact(params).pipe(Effect.mapError(response)),
      );
  }),
);

// Only serveLocal can invoke the handler. Its authentication step removes the secret header.
const access = Layer.succeed(LocalAccess, {
  localBearer: (operation) =>
    Effect.provideService(operation, HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(64)),
});

const routes = HttpApiBuilder.layer(ClientApi, { openapiPath: "/openapi.json" }).pipe(
  Layer.provide(handlers),
  Layer.provide(access),
  Layer.provide(NodeHttpServer.layerHttpServices),
);

/** Serve one set of application operations on both authenticated listeners in the caller's scope. */
export const serveApi = Effect.fn(function* (settings: unknown) {
  const app = yield* HttpRouter.toHttpEffect(routes).pipe(
    Effect.provideService(HttpRouter.RouterConfig, { maxParamLength: maxIdentifierLength }),
  );

  const scope = yield* Effect.scope;
  const handler = yield* NodeHttpServer.makeHandler(app, { scope });

  return yield* serveLocal(settings, handler);
});
