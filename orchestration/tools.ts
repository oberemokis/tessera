import { Data, Effect, Schema as S } from "effect";

type Reason =
  | "Input"
  | "Output"
  | "Denied"
  | "Budget"
  | "Duplicate"
  | "Missing"
  | "Deadline"
  | "Execution";

/** Public failures omit adapter messages, raw payloads and private policy facts. */
export class ToolFailure extends Data.TaggedError("ToolFailure")<{ reason: Reason; id: string }> {}

type Metadata = {
  id: string;
  version: string;
  description: string;
  capability: string;
  timeoutMs: number;
  cache: "pure" | "never";
};
type Contract<I, O> = Metadata & { input: S.Codec<I>; output: S.Codec<O> };
type Call = { readonly id: string; readonly input: string };
type Adapter<I> = (value: I) => Effect.Effect<unknown, unknown>;
type Guard = (input: unknown) => Effect.Effect<void, ToolFailure>;
type Bound = Metadata & {
  execute: (
    raw: string,
    guard: Guard,
    cache: Map<string, string> | undefined,
    bytes: number,
  ) => Effect.Effect<unknown, ToolFailure>;
};

/** One actor, project, revision and environment per stage. Resolve grants live. */
export type Stage = {
  required: readonly Call[];
  optional: readonly string[];
  calls: number;
  timeoutMs: number;
  bytes: number;
  authorize: (tool: Metadata, input: unknown) => Effect.Effect<boolean, unknown>;
};

function fail(id: string, reason: Reason) {
  return Effect.fail(new ToolFailure({ id, reason }));
}

function parse(text: string, id: string, reason: "Input" | "Output") {
  return Effect.try({
    try: (): unknown => JSON.parse(text),
    catch: () => new ToolFailure({ id, reason }),
  });
}

function decode<T>(schema: S.Codec<T>, value: unknown, id: string, reason: "Input" | "Output") {
  return S.decodeUnknownEffect(schema, { onExcessProperty: "error" })(value).pipe(
    Effect.mapError(() => new ToolFailure({ id, reason })),
  );
}

function encode(output: unknown, id: string, limit: number) {
  return Effect.gen(function* () {
    const text = yield* Effect.try({
      try: () => JSON.stringify(output),
      catch: () => new ToolFailure({ id, reason: "Output" }),
    });
    if (typeof text !== "string") return yield* fail(id, "Output");
    if (Buffer.byteLength(text) > limit) return yield* fail(id, "Budget");

    return text;
  });
}

function invokeAdapter<I>(
  id: string,
  adapter: Adapter<I>,
  value: I,
  bytes: number,
  stdout: boolean,
) {
  return Effect.gen(function* () {
    const result = yield* adapter(value).pipe(
      Effect.mapError(() => new ToolFailure({ id, reason: "Execution" })),
    );
    if (!stdout) return yield* encode(result, id, bytes);

    if (typeof result !== "string") return yield* fail(id, "Output");
    if (Buffer.byteLength(result) > bytes) return yield* fail(id, "Budget");

    return result;
  });
}

function bind<I, O>(contract: Contract<I, O>, adapter: Adapter<I>, stdout = false): Bound {
  const { input, output, ...meta } = contract;
  const { id } = meta;

  const execute: Bound["execute"] = (raw, guard, cache, bytes) =>
    Effect.gen(function* () {
      if (typeof raw !== "string") return yield* fail(id, "Input");
      if (Buffer.byteLength(raw) > bytes) return yield* fail(id, "Budget");

      const payload = yield* parse(raw, id, "Input");
      const value = yield* decode(input, payload, id, "Input");
      yield* guard(payload);

      const key = JSON.stringify([id, raw]);
      const cached = cache?.get(key);
      const text = cached ?? (yield* invokeAdapter(id, adapter, value, bytes, stdout));
      const validated = yield* decode(output, yield* parse(text, id, "Output"), id, "Output");

      // A grant can disappear while an external operation is running.
      yield* guard(yield* parse(raw, id, "Input"));
      cache?.set(key, text);

      return validated;
    });

  return Object.freeze({ ...meta, execute });
}

/** Bind a trusted in-process implementation to its input and result schemas. */
export function builtin<I, O>(
  contract: Contract<I, O>,
  run: (value: I) => Effect.Effect<O, unknown>,
) {
  return bind(contract, run);
}

/** Fixed script runner: caller owns isolation and interruption; stdout must be JSON. */
export function script<I, O>(
  contract: Contract<I, O>,
  run: (value: I) => Effect.Effect<string, unknown>,
) {
  return bind(contract, run, true);
}

/** Pass cancellation to a fixed external operation, without automatic retries. */
export function external<I, O>(
  contract: Contract<I, O>,
  run: (value: I, signal: AbortSignal) => Promise<unknown>,
) {
  return bind(contract, (value) => Effect.tryPromise((signal) => run(value, signal)));
}

function valid(n: number) {
  return Number.isSafeInteger(n) && n > 0;
}

function registry(sets: readonly (readonly Bound[])[], stage: Stage) {
  return Effect.gen(function* () {
    const tools = new Map<string, Bound>();
    if (![stage.calls, stage.timeoutMs, stage.bytes].every(valid))
      return yield* fail("stage", "Budget");

    for (const tool of sets.flat()) {
      if (tools.has(tool.id)) return yield* fail(tool.id, "Duplicate");
      if (!valid(tool.timeoutMs)) return yield* fail(tool.id, "Budget");

      tools.set(tool.id, tool);
    }

    for (const { id } of stage.required) {
      if (!tools.has(id)) return yield* fail(id, "Missing");
    }

    return tools;
  });
}

function runner(stage: Stage) {
  let remaining = stage.calls;
  const cache = new Map<string, string>();

  return (tool: Bound, input: string, required: boolean) =>
    Effect.suspend(() => {
      const { id, timeoutMs, version, capability, description } = tool;
      if (remaining <= 0) return fail(id, "Budget");
      remaining--;

      const guard: Guard = (value) =>
        stage
          .authorize({ id, version, capability, description, timeoutMs, cache: tool.cache }, value)
          .pipe(
            Effect.mapError(() => new ToolFailure({ id, reason: "Denied" })),
            Effect.flatMap((allowed) => (allowed === true ? Effect.void : fail(id, "Denied"))),
          );

      const store = !required && tool.cache === "pure" ? cache : undefined;

      return tool.execute(input, guard, store, stage.bytes).pipe(
        Effect.timeoutOrElse({
          duration: Math.min(stage.timeoutMs, timeoutMs),
          orElse: () => fail(id, "Deadline"),
        }),
      );
    });
}

/** Run fresh mandatory checks before constructing the restricted agent interface. */
export function startStage(sets: readonly (readonly Bound[])[], stage: Stage) {
  return Effect.gen(function* () {
    const checks = stage.required.map(({ id, input }) => ({ id, input }));
    const catalog = yield* registry(sets, { ...stage, required: checks });
    const execute = runner({ ...stage });
    const required = new Set(checks.map((call) => call.id));
    const optional = new Set(stage.optional.filter((id) => !required.has(id)));
    const results = [];

    for (const { id, input } of checks) {
      const tool = catalog.get(id);
      if (!tool) return yield* fail(id, "Missing");

      const output = yield* execute(tool, input, true);
      results.push({ id, output });
    }

    const tools = [...catalog.values()]
      .filter((tool) => optional.has(tool.id))
      .map(({ id, description, version }) => ({ id, description, version }));

    function invoke(id: string, input: string) {
      const tool = catalog.get(id);
      if (!tool || !optional.has(id)) return fail(id, "Denied");

      return execute(tool, input, false);
    }

    return { tools, results, invoke };
  });
}
