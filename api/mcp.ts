import { NodeRuntime, NodeStdio } from "@effect/platform-node";
import {
  Cause,
  Effect,
  Layer,
  Logger,
  Option,
  Predicate,
  Schema as S,
  Stdio,
  Stream,
  Struct,
} from "effect";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import { client, disconnected, failure, transport } from "./client.ts";
import { Selection, Start, Target } from "./operations.ts";

const names = S.Literals(["configuration", "status", "start"]);
const binding = S.fromJsonString(
  S.Struct({
    ...Struct.pick(Start.fields, ["projectId", "actorId"]),
    tools: S.NonEmptyArray(names).check(S.isUnique()),
  }),
);

const strict = { onExcessProperty: "error" } as const;

const configuration = S.Struct(Struct.omit(Selection.fields, ["projectId"]));
const status = S.Struct(Struct.omit(Target.fields, ["projectId"]));
const start = S.Struct(
  Struct.omit(Start.fields, ["actorId", "projectId", "_tag", "schemaVersion", "expectedVersion"]),
);

function result(value: Readonly<Record<string, unknown>>, isError: boolean) {
  return McpSchema.CallToolResult.make({
    structuredContent: value,
    content: [{ type: "text", text: JSON.stringify(value) }],
    isError,
  });
}

function descriptor<A>(name: typeof names.Type, description: string, schema: S.Decoder<A>) {
  const inputSchema = S.decodeUnknownSync(McpSchema.ToolJson)({
    ...S.toJsonSchemaDocument(schema).schema,
    additionalProperties: false,
  });

  return McpSchema.Tool.make({
    name,
    description,
    inputSchema,
    annotations: {
      readOnlyHint: name !== "start",
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  });
}

function tool<A, E>(
  name: typeof names.Type,
  description: string,
  schema: S.Decoder<A>,
  run: (input: A) => Effect.Effect<Readonly<Record<string, unknown>>, E>,
) {
  const decode = S.decodeUnknownEffect(schema, strict);

  const call = Effect.fn(function* (payload: unknown) {
    const input = yield* decode(payload).pipe(
      Effect.mapError(() => new McpSchema.InvalidParams({ message: "Invalid tool arguments" })),
    );

    return yield* run(input).pipe(
      Effect.retry({ times: 1, while: disconnected }),
      Effect.match({
        onSuccess: (value) => result(value, false),
        onFailure: (cause) => result({ error: failure(cause).error }, true),
      }),
    );
  });

  return { descriptor: descriptor(name, description, schema), call };
}

function startCommand(
  { actorId, projectId }: typeof binding.Type,
  args: typeof start.Type,
): typeof Start.Type {
  return {
    ...args,
    actorId,
    projectId,
    _tag: "StartExecution",
    schemaVersion: 1,
    expectedVersion: 0,
  };
}

function grantedTools(api: Effect.Success<typeof client>, scope: typeof binding.Type) {
  const { projectId } = scope;

  const catalog = {
    configuration: tool(
      "configuration",
      "Check public settings for a task and optional profile.",
      configuration,
      ({ taskId, ...query }) => api.configuration({ params: { projectId, taskId }, query }),
    ),
    status: tool(
      "status",
      "Read the current phase and ticket of a guided execution.",
      status,
      (target) => api.status({ params: { projectId, ...target } }),
    ),
    start: tool(
      "start",
      "Start a guided run for approval. Retry with the same requestId and inputs.",
      start,
      (args) => api.start({ payload: startCommand(scope, args) }),
    ),
  };

  return scope.tools.map((name) => catalog[name]);
}

function registrations(tools: ReturnType<typeof grantedTools>) {
  return McpServer.toolSource({
    list: Effect.succeed(tools.map((entry) => entry.descriptor)),
    call(name, payload) {
      // Clients can call a tool without ever requesting the list.
      const granted = tools.find((entry) => entry.descriptor.name === name);
      if (!granted) return Effect.fail(new Cause.NoSuchElementError());

      return granted.call(payload);
    },
  });
}

const parseFrame = S.decodeUnknownOption(S.fromJsonString(S.Unknown));
const hasRequestId = S.is(S.Union([S.String, S.Int]));

function dispatchable(line: string) {
  const frame = parseFrame(line);

  // Preserve the transport's JSON-RPC parse error and its recovery on the next line.
  if (Option.isNone(frame)) return true;

  const message = frame.value;
  if (!Predicate.hasProperty(message, "method")) return true;
  if (typeof message.method !== "string") return false;
  if (message.method !== "tools/call") return true;

  // Effect RPC can dispatch a notification with a synthetic ID and suppress the reply.
  return (
    Predicate.hasProperty(message, "jsonrpc") &&
    message.jsonrpc === "2.0" &&
    Predicate.hasProperty(message, "id") &&
    hasRequestId(message.id)
  );
}

function frameBuffer() {
  return { bytes: Buffer.alloc(1024 * 1024), length: 0 };
}

function readFrames(frame: ReturnType<typeof frameBuffer>, chunk: Uint8Array) {
  const lines: string[] = [];

  for (const byte of chunk) {
    if (byte === 0x0a) {
      if (frame.length <= frame.bytes.length) {
        lines.push(frame.bytes.toString("utf8", 0, frame.length));
      }

      frame.length = 0;
      continue;
    }

    // Saturate one byte past the limit. Discard the whole suffix until the next LF.
    if (frame.length < frame.bytes.length) frame.bytes[frame.length] = byte;
    if (frame.length <= frame.bytes.length) frame.length++;
  }

  return [frame, lines] as const;
}

function requestStdio(io: Stdio.Stdio) {
  const stdin = io.stdin.pipe(
    Stream.mapAccum(frameBuffer, readFrames),
    Stream.filter(dispatchable),
    Stream.map((line) => line + "\n"),
    Stream.encodeText,
  );

  return { ...io, stdin };
}

const decodeScope = S.decodeUnknownEffect(binding, strict);

const main = Effect.gen(function* () {
  const scope = yield* decodeScope(process.env.TESSERA_MCP_SCOPE).pipe(
    Effect.mapError(() => "invalid" as const),
  );
  const api = yield* client;

  const server = McpServer.layerStdio({
    name: "tessera",
    version: "1",
    protocols: [McpProtocol.v2025_11_25],
    registrations: registrations(grantedTools(api, scope)),
    onStdinEnd: "interrupt",
  });

  yield* Layer.launch(server);
}).pipe(
  Effect.catchIf(
    (error) => error === "invalid",
    () =>
      Effect.sync(() => {
        process.exitCode = 2;
      }),
  ),
  Effect.provide(transport),
  Effect.updateService(Stdio.Stdio, requestStdio),
  Effect.provide(NodeStdio.layer),
  // Only JSON-RPC frames may reach stdout. Never log the host environment or tool arguments.
  Effect.provide(Logger.layer([])),
);

NodeRuntime.runMain(main, { disableErrorReporting: true });
