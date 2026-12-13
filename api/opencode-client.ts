import { Effect, Option, Schema as S, Stream, Struct } from "effect";
import { cursor, cursorPosition, type ProgressFrame, type RunKey } from "../events/progress.ts";
import { client, disconnected, failure } from "./client.ts";
import { Artifact, Decision, Selection, Start, Target } from "./operations.ts";

const strict = { onExcessProperty: "error" } as const;
const principal = S.Struct(Struct.pick(Start.fields, ["projectId", "actorId"]));
const execution = Struct.omit(Target.fields, ["projectId"]);
const selection = S.Struct(Struct.omit(Selection.fields, ["projectId"]));
const start = S.Struct(
  Struct.omit(Start.fields, ["actorId", "projectId", "_tag", "schemaVersion", "expectedVersion"]),
);
const attachment = S.Struct({ ...execution, after: S.optionalKey(S.NonEmptyString) });
const decision = S.Struct(Struct.omit(Decision.fields, ["actorId", "projectId", "schemaVersion"]));
const reference = S.Struct(Struct.omit(Artifact.fields, ["projectId"]));

type Api = Effect.Success<typeof client>;
type Principal = typeof principal.Type;

function parse<A>(schema: S.Decoder<A>, text: unknown) {
  return S.decodeUnknownEffect(
    S.fromJsonString(schema),
    strict,
  )(text).pipe(Effect.mapError(() => "invalid" as const));
}

function validFrame(run: RunKey, after: string | undefined, frame: ProgressFrame) {
  if (frame.event === "ready") return after !== undefined;

  const { data, id } = frame;
  if (id !== cursor(data, data.sequence) || id !== cursor(run, data.sequence)) return false;
  if (frame.event === "snapshot") return frame.data.cursor === id;

  return after === cursor(run, data.sequence - 1);
}

// Take one frame per command. The caller retains the last applied ID, even across a reload.
const readFrame = Effect.fn(function* (api: Api, params: RunKey, after?: string) {
  if (after !== undefined && cursorPosition(params, after) === undefined)
    return yield* Effect.fail("invalid");

  const headers = after === undefined ? {} : { "last-event-id": after };
  const events = yield* api.events({ params, headers });
  const result = yield* Stream.runHead(events);

  if (Option.isNone(result)) return yield* Effect.fail("closed");
  if (!validFrame(params, after, result.value)) return yield* Effect.fail("protocol");

  return result.value;
});

const attach = Effect.fn(function* (api: Api, { projectId }: Principal, text: string) {
  const { after, ...target } = yield* parse(attachment, text);
  const params = { projectId, runId: target.runId };

  const status = yield* api.status({ params: { projectId, ...target } });
  const frame = yield* readFrame(api, params, after);

  return { status, frame };
});

const evidence = Effect.fn(function* (api: Api, { projectId }: Principal, text: string) {
  const ref = yield* parse(reference, text);
  const bytes = yield* api.artifact({ params: { projectId, ...ref } });

  return { ...ref, base64: Buffer.from(bytes).toString("base64") };
});

const profile = Effect.fn(function* (api: Api, scope: Principal, text: string) {
  const { taskId, ...query } = yield* parse(selection, text);
  const params = { taskId, projectId: scope.projectId };

  return yield* api.configuration({ params, query });
});

const begin = Effect.fn(function* (api: Api, scope: Principal, text: string) {
  const args = yield* parse(start, text);

  return yield* api.start({
    payload: { ...args, ...scope, _tag: "StartExecution", schemaVersion: 1, expectedVersion: 0 },
  });
});

const plan = Effect.fn(function* (api: Api, scope: Principal, text: string) {
  const target = yield* parse(S.Struct(execution), text);

  return yield* api.plan({ params: { projectId: scope.projectId, ...target } });
});

const decide = Effect.fn(function* (api: Api, scope: Principal, text: string) {
  const args = yield* parse(decision, text);

  return yield* api.decide({ payload: { ...args, ...scope, schemaVersion: 1 } });
});

function commands(api: Api, scope: Principal) {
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
      default:
        return yield* Effect.fail("invalid");
    }
  });
}

/** Bind the authenticated API outside OpenCode. Only return public results or stable error names. */
export const openCodeClient = Effect.gen(function* () {
  const scope = yield* parse(principal, process.env.TESSERA_OPENCODE_SCOPE);
  const run = commands(yield* client, scope);

  return (command: string, text: string) =>
    run(command, text).pipe(
      Effect.retry({ times: 1, while: (error) => error === "closed" || disconnected(error) }),
      Effect.timeout("10 seconds"),
      Effect.catch((error) => Effect.succeed({ error: failure(error).error })),
    );
});
