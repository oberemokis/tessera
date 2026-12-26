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
import { client, disconnected, failure, invalidInput, transport } from "./client.ts";
import { Selection, Start, Target, TriggerRefresh } from "./operations.ts";

/** Callers choose a lookup, a guided execution start or a refresh through the trigger rules. */
const names = S.Literals([
  /** Callers select configuration to inspect public task settings for an optional profile. */
  "configuration",
  /** Callers select status to read a guided execution's phase and ticket. */
  "status",
  /** Callers select start to initiate a guided run for approval. */
  "start",
  /** Callers select triggerState to read what the trigger rules of the project decided. */
  "triggerState",
  /** Callers select triggerRefresh to have one object judged, which can start or refresh a run. */
  "triggerRefresh",
]);

/** List the tools that can change something. Every other tool is announced as read-only. */
const changingTools = new Set<typeof names.Type>(["start", "triggerRefresh"]);

/** Bind one MCP session to an actor, a project and a nonempty allowlist of tools. */
const binding = S.fromJsonString(
  S.Struct({
    /** The session scope supplies the project and actor identifiers for execution. */
    ...Struct.pick(Start.fields, ["projectId", "actorId"]),

    /** The scope must grant at least one tool without duplicate names. */
    tools: S.NonEmptyArray(names).check(S.isUnique()),
  }),
);

const strict = {
  onExcessProperty: "error",
} as const;

/** Callers supply a task identifier and optional profile within the scoped project. */
const configuration = S.Struct(Struct.omit(Selection.fields, ["projectId"]));

/** Callers supply the execution target without specifying the session's project. */
const status = S.Struct(Struct.omit(Target.fields, ["projectId"]));

/**
 * Callers supply start arguments without actor, project, command tag, or version fields.
 * Imported files are left out too, because only a person decides which file a model receives.
 */
const start = S.Struct(
  Struct.omit(Start.fields, [
    "actorId",
    "projectId",
    "_tag",
    "schemaVersion",
    "expectedVersion",
    "inputs",
  ]),
);

/** Callers supply no argument. No value fits any key, so a project is refused like any key. */
const triggerState = S.Record(S.String, S.Never);

/** Callers name the repository and the object without the session's project or a wire version. */
const triggerRefresh = S.Struct(Struct.omit(TriggerRefresh.fields, ["projectId", "schemaVersion"]));

/** Return structured tool output alongside matching JSON text and an error flag. */
function result(value: Readonly<Record<string, unknown>>, isError: boolean) {
  return McpSchema.CallToolResult.make({
    structuredContent: value,
    content: [
      {
        type: "text",
        text: JSON.stringify(value),
      },
    ],
    isError,
  });
}

/** Describe strict tool inputs and mark every tool that changes nothing as read-only. */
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
      readOnlyHint: !changingTools.has(name),
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  });
}

/** Pair a tool description with a validated call that retries disconnections once. */
function tool<A, E>(
  name: typeof names.Type,
  description: string,
  schema: S.Decoder<A>,
  run: (input: A) => Effect.Effect<Readonly<Record<string, unknown>>, E>,
) {
  /** Reject tool arguments outside the selected input schema. */
  const decode = S.decodeUnknownEffect(schema, strict);

  /** Reject invalid arguments, retry disconnections once, and format success or failure as tool output. */
  const call = Effect.fn(function* (payload: unknown) {
    /** Report argument validation failures as invalid MCP parameters. */
    function invalidToolArguments() {
      return new McpSchema.InvalidParams({
        message: "Invalid tool arguments",
      });
    }

    const input = yield* decode(payload).pipe(Effect.mapError(invalidToolArguments));

    /** Package structured output and matching JSON text as a successful tool reply. */
    function successfulReply(value: Readonly<Record<string, unknown>>) {
      return result(value, false);
    }

    /** Return the translated client error and mark the tool reply as failed. */
    function failedReply(cause: E) {
      return result(
        {
          error: failure(cause).error,
        },
        true,
      );
    }

    return yield* run(input).pipe(
      Effect.retry({
        times: 1,
        while: disconnected,
      }),
      Effect.match({
        onSuccess: successfulReply,
        onFailure: failedReply,
      }),
    );
  });

  return {
    descriptor: descriptor(name, description, schema),
    call,
  };
}

/** Build a start command with scoped identities, schema version 1, and expected version 0. */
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

/** Return only tools granted by the session, in the order listed. */
function grantedTools(api: Effect.Success<typeof client>, scope: typeof binding.Type) {
  const { projectId } = scope;

  const catalog = {
    configuration: tool(
      "configuration",
      "Check public settings for a task and optional profile.",
      configuration,

      /** Fetch public settings for the scoped project and task using remaining query options. */
      function readTaskConfiguration({ taskId, ...query }) {
        return api.configuration({
          params: {
            projectId,
            taskId,
          },
          query,
        });
      },
    ),
    status: tool(
      "status",
      "Read the current phase and ticket of a guided execution.",
      status,

      /** Fetch the target execution's phase and ticket within the scoped project. */
      function readExecutionStatus(target) {
        return api.status({
          params: {
            projectId,
            ...target,
          },
        });
      },
    ),
    start: tool(
      "start",
      "Start a guided run for approval. Retry with the same requestId and inputs.",
      start,

      /** Submit a guided run using the session's actor and project. */
      function startGuidedRun(args) {
        return api.start({
          payload: startCommand(scope, args),
        });
      },
    ),
    triggerState: tool(
      "triggerState",
      "Read the newest decisions of the trigger rules and the evidence of their runs.",
      triggerState,

      /** Fetch the decisions and the evidence of the scoped project. */
      function readTriggerState() {
        return api.triggerState({
          params: {
            projectId,
          },
        });
      },
    ),
    triggerRefresh: tool(
      "triggerRefresh",
      "Judge one issue or change by the present trigger rules. A started run waits for approval.",
      triggerRefresh,

      /** Ask the rules of the scoped project about the named object. */
      function refreshObject(args) {
        return api.triggerRefresh({
          payload: {
            ...args,
            projectId,
            schemaVersion: 1,
          },
        });
      },
    ),
  };

  /** Select the catalog entry for each granted tool name. */
  function selectCatalogTool(name: NonNullable<typeof scope.tools>[number]) {
    return catalog[name];
  }

  return scope.tools.map(selectCatalogTool);
}

/** Expose only granted tools for listing and direct invocation. */
function registrations(tools: ReturnType<typeof grantedTools>) {
  /** Select each granted tool's name, description, input schema, and annotations. */
  function describeGrantedTool(entry: NonNullable<typeof tools>[number]) {
    return entry.descriptor;
  }

  /** Advertise only descriptors granted to the current session. */
  function grantedDescriptors() {
    return tools.map(describeGrantedTool);
  }

  return McpServer.toolSource({
    list: Effect.succeed(grantedDescriptors()),

    /** Invoke the named granted tool or fail if no grant matches. */
    call(name, payload) {
      // Clients can call a tool without ever requesting the list.

      /** Compare the granted tool's advertised name with the requested name. */
      function matchesRequestedToolName(entry: NonNullable<typeof tools>[number]) {
        return entry.descriptor.name === name;
      }

      /** Find the first granted tool whose name matches the requested tool. */
      function findGrantedTool() {
        return tools.find(matchesRequestedToolName);
      }

      const granted = findGrantedTool();
      if (!granted) {
        return Effect.fail(new Cause.NoSuchElementError());
      }

      return granted.call(payload);
    },
  });
}

/** Return no parsed value for malformed JSON so the transport can report the error. */
const parseFrame = S.decodeUnknownOption(S.fromJsonString(S.Unknown));

/** Recognize the string and integer IDs permitted on tool requests. */
const hasRequestId = S.is(
  S.Union([
    /** A string can identify a JSON-RPC tool request. */
    S.String,
    /** An integer can identify a tool request; fractional numbers cannot. */
    S.Int,
  ]),
);

/** Forward malformed JSON, reject nonstring methods, and require identified JSON-RPC 2.0 tool calls. */
function dispatchable(line: string) {
  const frame = parseFrame(line);

  // Preserve the transport's JSON-RPC parse error and its recovery on the next line.
  if (Option.isNone(frame)) {
    return true;
  }

  const message = frame.value;
  if (!Predicate.hasProperty(message, "method")) {
    return true;
  }

  if (typeof message.method !== "string") {
    return false;
  }

  if (message.method !== "tools/call") {
    return true;
  }

  // Effect RPC can dispatch a notification with a synthetic ID and suppress the reply.
  return (
    Predicate.hasProperty(message, "jsonrpc") &&
    message.jsonrpc === "2.0" &&
    Predicate.hasProperty(message, "id") &&
    hasRequestId(message.id)
  );
}

/** Allocate a 1 MiB frame buffer with an initial length of zero. */
function frameBuffer() {
  return {
    bytes: Buffer.alloc(1024 * 1024),
    length: 0,
  };
}

/** Assemble complete UTF-8 lines across chunks, discarding frames larger than 1 MiB. */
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
    if (frame.length < frame.bytes.length) {
      frame.bytes[frame.length] = byte;
    }

    if (frame.length <= frame.bytes.length) {
      frame.length++;
    }
  }

  return [frame, lines] as const;
}

/** Decode bounded frames and forward only complete, dispatchable requests. */
function requestFrames(input: Stdio.Stdio["stdin"]) {
  /** Append one newline to each accepted protocol frame. */
  function restoreFrameNewline(line: string) {
    return line + "\n";
  }

  return input.pipe(
    Stream.mapAccum(frameBuffer, readFrames),
    Stream.filter(dispatchable),
    Stream.map(restoreFrameNewline),
    Stream.encodeText,
  );
}

/** Filter the input stream without redirecting the server's output. */
function requestStdio(io: Stdio.Stdio) {
  const stdin = requestFrames(io.stdin);

  return {
    ...io,
    stdin,
  };
}

/** Reject session credentials whose scope includes undeclared fields. */
const decodeScope = S.decodeUnknownEffect(binding, strict);

/** The startup error matches the invalid configuration marker. */
function isInvalidConfiguration(error: unknown) {
  return error === "invalid";
}

/** Prepare to set exit code 2 for invalid configuration. */
function prepareInvalidConfigurationExit() {
  return Effect.sync(
    /** Set the process exit code to 2 without forcing immediate termination. */
    function setConfigurationExitCode() {
      process.exitCode = 2;
    },
  );
}

const main = Effect.gen(
  /** Validate scope and serve granted MCP tools over standard streams until input ends. */
  function* launchScopedMcpServer() {
    const scope = yield* decodeScope(process.env.TESSERA_MCP_SCOPE).pipe(
      Effect.mapError(invalidInput),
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
  },
).pipe(
  Effect.catchIf(isInvalidConfiguration, prepareInvalidConfigurationExit),
  Effect.provide(transport),
  Effect.updateService(Stdio.Stdio, requestStdio),
  Effect.provide(NodeStdio.layer),
  // Only JSON-RPC frames may reach stdout. Never log the host environment or tool arguments.
  Effect.provide(Logger.layer([])),
);

NodeRuntime.runMain(main, {
  disableErrorReporting: true,
});
