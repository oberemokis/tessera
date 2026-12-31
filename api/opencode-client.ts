import { Effect, Option, Schema as S, Stream, Struct } from "effect";
import {
  cursor,
  cursorPosition,
  mismatchedCursor,
  type ProgressFrame,
  type RunKey,
} from "../events/progress.ts";
import {
  client,
  disconnected,
  encodedArtifact,
  failure,
  invalidInput,
  progressHeaders,
} from "./client.ts";
import {
  Answer,
  Artifact,
  Decision,
  recordOnlyWithApproval,
  Selection,
  Start,
  Target,
} from "./operations.ts";

const strict = {
  onExcessProperty: "error",
} as const;

/** Supply the project and actor IDs that scope OpenCode commands. */
const principal = S.Struct(Struct.pick(Start.fields, ["projectId", "actorId"]));

/** Bind the project at connection time; callers supply only the run and execution. */
const execution = Struct.omit(Target.fields, ["projectId"]);

/** Select a task and optional profile without supplying the project ID. */
const selection = S.Struct(Struct.omit(Selection.fields, ["projectId"]));

/** Supply start details without actor ID, project ID, command tag, or version fields. */
const start = S.Struct(
  Struct.omit(Start.fields, ["actorId", "projectId", "_tag", "schemaVersion", "expectedVersion"]),
);

/** Supply an execution target and an optional nonempty event ID for resumption. */
const attachment = S.Struct({
  /** Identify the target execution without supplying the project ID. */
  ...execution,
  /** Optionally identify the last applied progress event with a nonempty string. */
  after: S.optionalKey(S.NonEmptyString),
});

/**
 * Supply decision details without actor ID, project ID, or schema version. The fields of `Decision`
 * come without its filter. If the filter were missing here, the API client would refuse the input
 * only later, and that failure reads as `unavailable`.
 */
const decision = S.Struct(
  Struct.omit(Decision.fields, ["actorId", "projectId", "schemaVersion"]),
).check(recordOnlyWithApproval);

/** Supply a reply to a native request without project ID or schema version. */
const answer = S.Struct(Struct.omit(Answer.fields, ["projectId", "schemaVersion"]));

/** Identify evidence by owner and digest within the current project. */
const reference = S.Struct(Struct.omit(Artifact.fields, ["projectId"]));

/** Receive the authenticated Tessera API client after successful initialization. */
type Api = Effect.Success<typeof client>;

/** Receive the actor and project IDs decoded from the client's scope. */
type Principal = typeof principal.Type;

/** Decode JSON, reporting malformed input, schema violations, or extra properties as invalid. */
function parse<A>(schema: S.Decoder<A>, text: unknown) {
  return S.decodeUnknownEffect(
    S.fromJsonString(schema),
    strict,
  )(text).pipe(Effect.mapError(invalidInput));
}

/** Verify run cursors and event continuity, accepting readiness only when resuming. */
function validFrame(
  run: RunKey,
  after:
    /** Supply the last applied event ID to resume a run's progress. */
    | string
    /** Omit the event ID for an initial progress read. */
    | undefined,
  frame: ProgressFrame,
) {
  if (frame.event === "ready") {
    return after !== undefined;
  }

  const { data, id } = frame;

  if (mismatchedCursor(run, data, id)) {
    return false;
  }

  if (frame.event === "snapshot") {
    return frame.data.cursor === id;
  }

  return after === cursor(run, data.sequence - 1);
}

// Take one frame per command. The caller retains the last applied ID, even across a reload.

/** Read one progress frame, reporting invalid cursors, closed streams, or protocol violations. */
const readFrame = Effect.fn(function* (api: Api, params: RunKey, after?: string) {
  /** The supplied resume cursor identifies no position in this run. */
  function hasInvalidResumeCursor() {
    return after !== undefined && cursorPosition(params, after) === undefined;
  }

  if (hasInvalidResumeCursor()) {
    return yield* Effect.fail("invalid");
  }

  const headers = progressHeaders(after);

  const events = yield* api.events({
    params,
    headers,
  });

  const result = yield* Stream.runHead(events);

  if (Option.isNone(result)) {
    return yield* Effect.fail("closed");
  }

  if (!validFrame(params, after, result.value)) {
    return yield* Effect.fail("protocol");
  }

  return result.value;
});

/** Return execution status and one validated progress frame, optionally after an event ID. */
const attach = Effect.fn(function* (api: Api, { projectId }: Principal, text: string) {
  const { after, ...target } = yield* parse(attachment, text);

  const params = {
    projectId,
    runId: target.runId,
  };

  const status = yield* api.status({
    params: {
      projectId,
      ...target,
    },
  });

  const frame = yield* readFrame(api, params, after);

  return {
    status,
    frame,
  };
});

/** Fetch project evidence and return its reference and Base64 content. */
const evidence = Effect.fn(function* (api: Api, { projectId }: Principal, text: string) {
  const ref = yield* parse(reference, text);

  const bytes = yield* api.artifact({
    params: {
      projectId,
      ...ref,
    },
  });

  return encodedArtifact(ref, bytes);
});

/** Resolve task configuration for the current project and optional profile. */
const profile = Effect.fn(function* (api: Api, scope: Principal, text: string) {
  const { taskId, ...query } = yield* parse(selection, text);

  const params = {
    taskId,
    projectId: scope.projectId,
  };

  return yield* api.configuration({
    params,
    query,
  });
});

/** Start the scoped execution with schema version one and expected version zero. */
const begin = Effect.fn(function* (api: Api, scope: Principal, text: string) {
  const args = yield* parse(start, text);

  return yield* api.start({
    payload: {
      ...args,
      ...scope,
      _tag: "StartExecution",
      schemaVersion: 1,
      expectedVersion: 0,
    },
  });
});

/** Fetch the frozen plan and approval ticket for the project's target execution. */
const plan = Effect.fn(function* (api: Api, scope: Principal, text: string) {
  const target = yield* parse(S.Struct(execution), text);

  return yield* api.plan({
    params: {
      projectId: scope.projectId,
      ...target,
    },
  });
});

/** Submit the decision with the current actor, project, and schema version one. */
const decide = Effect.fn(function* (api: Api, scope: Principal, text: string) {
  const args = yield* parse(decision, text);

  return yield* api.decide({
    payload: {
      ...args,
      ...scope,
      schemaVersion: 1,
    },
  });
});

/** Fetch the native requests of the project's target execution. Reading them answers nothing. */
const pending = Effect.fn(function* (api: Api, { projectId }: Principal, text: string) {
  const target = yield* parse(S.Struct(execution), text);

  return yield* api.pending({
    params: {
      projectId,
      ...target,
    },
  });
});

/** Submit the reply to one native request. The server takes the actor from the session. */
const respond = Effect.fn(function* (api: Api, { projectId }: Principal, text: string) {
  const args = yield* parse(answer, text);

  return yield* api.answer({
    payload: {
      ...args,
      projectId,
      schemaVersion: 1,
    },
  });
});

/** Bind the command runner to the authenticated client, actor, and project. */
function commands(api: Api, scope: Principal) {
  /** Run the selected command or report unknown commands as invalid. */
  return Effect.fn(function* (command: string, text: string) {
    switch (command) {
      case "profile":
        return yield* profile(api, scope, text);
      case "start":
        return yield* begin(api, scope, text);
      case "attach":
        return yield* attach(api, scope, text);
      case "plan":
        return yield* plan(api, scope, text);
      case "decide":
        return yield* decide(api, scope, text);
      case "evidence":
        return yield* evidence(api, scope, text);
      case "pending":
        return yield* pending(api, scope, text);
      case "answer":
        return yield* respond(api, scope, text);
      default:
        return yield* Effect.fail("invalid");
    }
  });
}

/** Bind the authenticated API outside OpenCode. Only return public results or stable error names. */
export const openCodeClient = Effect.gen(function* () {
  const scope = yield* parse(principal, process.env.TESSERA_OPENCODE_SCOPE);

  const run = commands(yield* client, scope);

  return (
    /** Limit commands to ten seconds total, retrying closure or disconnection once. */
    function runScopedCommand(command: string, text: string) {
      /** Convert command failures into replies containing only a stable error name. */
      function publicCommandError(error: Parameters<typeof failure>[0]) {
        return Effect.succeed({
          error: failure(error).error,
        });
      }

      /** Allow a retry only for stream closure or connection loss. */
      function isRetryableDisconnect(error: Parameters<typeof failure>[0]) {
        return error === "closed" || disconnected(error);
      }

      return run(command, text).pipe(
        Effect.retry({
          times: 1,
          while: isRetryableDisconnect,
        }),
        Effect.timeout("10 seconds"),
        Effect.catch(publicCommandError),
      );
    }
  );
});
