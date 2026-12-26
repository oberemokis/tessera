import { Data, Effect, Result, Schema as S } from "effect";
import type { Binding } from "../core/binding.ts";
import {
  chooseAdapter,
  recallBinding,
  resolveBinding,
  type BindingFailure,
  type BindingRequest,
  type Named,
  type Place,
  type Registration,
  type Registry,
} from "../runtime/adapters.ts";
import type { Target } from "../runtime/runtime.ts";

/**
 * Identify the attempt that a tool call serves, the same for every repetition of that attempt.
 * It omits the workspace, because a check needs no place.
 */
export type AttemptOperation = Omit<
  Target,
  /** Only an executor is bound to a workspace. */
  "workspace"
>;

/** Callers learn why a tool call or stage setup failed. */
type Reason =
  /** Input failures identify nontext requests, malformed JSON, or input contract violations. */
  | "Input"
  /** Output failures identify encoding errors, nontext script output, malformed JSON, or output contract violations. */
  | "Output"
  /** Denials cover unavailable agent tools, refused access, and authorization errors. */
  | "Denied"
  /** Budget failures flag invalid limits, exhausted call allowances, or oversized inputs or outputs. */
  | "Budget"
  /** Duplicate failures indicate that multiple registrations share a tool identifier. */
  | "Duplicate"
  /** Callers learn which required tool the registry lacks. */
  | "Missing"
  /** Callers receive a deadline failure when the shorter stage or tool timeout expires. */
  | "Deadline"
  /** Execution failures report adapter errors without revealing their messages. */
  | "Execution"
  /** Uncertain failures mean the operation may have finished, so repeating it could duplicate effects. */
  | "Uncertain";

/** Public failures omit adapter messages, raw payloads and private policy facts. */
export class ToolFailure extends Data.TaggedError("ToolFailure")<{
  /** Callers receive the failure category without raw payloads or private policy details. */
  reason: Reason;
  /** Callers receive a tool identifier or a stage marker for invalid stage limits. */
  id: string;
}> {}

/** Adapters raise this only when a sent operation may have taken effect but its reply was lost. */
export class UnknownToolOutcome extends Data.TaggedError("UnknownToolOutcome") {}

/** Providers specify each tool's identifier, version, description, capability, timeout, and caching policy. */
type Metadata = {
  /** Providers supply a tool identifier that must be unique within the stage. */
  id: string;

  /** Providers supply the tool version for authorization and optional tool listings. */
  version: string;

  /** Providers describe the tool for authorization and optional tool listings. */
  description: string;

  /** Providers name the capability that accompanies each tool authorization request. */
  capability: string;

  /** Providers set the tool's per-call timeout in milliseconds. */
  timeoutMs: number;

  /** Providers declare whether a call is safe to repeat, which also decides whether output can be reused. */
  cache:
    /** Repeating a call has no effects, so optional calls may reuse output for identical input text. */
    | "pure"
    /** The stage never caches output from this tool, and no host can bind it to a run. */
    | "never";
};

/** Providers pair tool metadata with rules for decoding and validating input and output. */
export type Contract<I, O> = Metadata & {
  /** Providers specify how to validate and decode parsed input for the adapter. */
  input: S.Codec<I>;
  /** Providers specify how to validate and decode parsed output for callers. */
  output: S.Codec<O>;
};

/** Stage owners pair each required tool identifier with its raw input text. */
type Call = {
  /** Stage owners identify the tool that must run. */
  readonly id: string;
  /** Stage owners supply the required call's input as JSON text. */
  readonly input: string;
};

/** Providers supply an implementation that accepts decoded input and any operation, then produces output or fails. */
type Adapter<I> = (value: I, operation?: AttemptOperation) => Effect.Effect<unknown, unknown>;

/** Providers supply a local implementation, which works from its decoded input alone. */
type LocalAdapter<I> = (value: I) => Effect.Effect<unknown, unknown>;

/** A guard accepts input and either succeeds silently or reports a tool failure. */
type Guard = (input: unknown) => Effect.Effect<void, ToolFailure>;

/** Callers receive tool metadata and an operation that enforces the tool contract. */
export type Bound = Metadata & {
  /**
   * Callers supply input text, an authorization function, an optional cache, a byte limit, and the
   * operation when a run's attempt makes the call. Only an external tool learns the operation.
   */
  execute: (
    raw: string,
    guard: Guard,
    cache:
      /** Callers can supply a cache linking tool identifiers and raw inputs to output text. */
      | Map<string, string>
      /** Omitting the cache disables both output lookup and storage. */
      | undefined,
    bytes: number,
    operation?: AttemptOperation,
  ) => Effect.Effect<unknown, ToolFailure>;
};

/** One actor, project, revision and environment per stage. Resolve grants live. */
export type Stage = {
  /** Stage owners list mandatory calls in the order they must run. */
  required: readonly Call[];

  /** Stage owners nominate optional tools, but required tools remain unavailable to agents. */
  optional: readonly string[];

  /** Stage owners set a shared call limit for mandatory and optional calls. */
  calls: number;

  /** Stage owners cap each call's duration in milliseconds. */
  timeoutMs: number;

  /** Stage owners set a byte limit that applies separately to input and output. */
  bytes: number;

  /** Stage owners supply a live authorization function using tool metadata and parsed input. */
  authorize: (tool: Metadata, input: unknown) => Effect.Effect<boolean, unknown>;
};

/** Fail with the supplied identifier and public failure reason. */
function fail(id: string, reason: Reason) {
  return Effect.fail(
    new ToolFailure({
      id,
      reason,
    }),
  );
}

/** Parse JSON or report the designated input or output failure. */
function parse(
  text: string,
  id: string,
  reason:
    /** Malformed request JSON triggers an input failure for the named tool. */
    | "Input"
    /** Malformed response JSON triggers an output failure for the named tool. */
    | "Output",
) {
  /** Parse JSON text into a value, throwing on malformed JSON. */
  function parseText(): unknown {
    return JSON.parse(text);
  }

  /** Return a tool failure with the supplied identifier and reason. */
  function malformedJson() {
    return new ToolFailure({
      id,
      reason,
    });
  }

  return Effect.try({
    try: parseText,
    catch: malformedJson,
  });
}

/**
 * Validate a tool boundary without discarding unexpected properties.
 * @param schema Codec for the selected operation.
 * @param value Untrusted input or adapter response.
 * @param id Tool identifier for failure attribution.
 * @param reason Boundary to name if decoding fails.
 * @returns An effect yielding the decoded value or a tool failure.
 */
function decode<T>(
  schema: S.Codec<T>,
  value: unknown,
  id: string,
  reason:
    /** Callers classify contract violations during request decoding as input failures. */
    | "Input"
    /** Callers classify contract violations during response decoding as output failures. */
    | "Output",
) {
  /** Replace decoding details with the tool identifier and designated failure reason. */
  function toolContractFailure() {
    return new ToolFailure({
      id,
      reason,
    });
  }

  return S.decodeUnknownEffect(schema, {
    onExcessProperty: "error",
  })(value).pipe(Effect.mapError(toolContractFailure));
}

/**
 * Accept only text that fits the transport budget, whether encoded locally or by a script.
 * @param text Output before parsing and schema validation.
 * @param id Tool identifier for failure attribution.
 * @param limit Maximum UTF-8 size in bytes.
 * @returns The original text or the corresponding output or budget failure.
 */
function boundedText(text: unknown, id: string, limit: number) {
  if (typeof text !== "string") {
    return fail(id, "Output");
  }

  if (Buffer.byteLength(text) > limit) {
    return fail(id, "Budget");
  }

  return Effect.succeed(text);
}

/**
 * Serialize tool output subject to its byte budget.
 * @param output Decoded adapter result.
 * @param id Tool identifier for failure attribution.
 * @param limit Maximum UTF-8 size in bytes.
 * @returns An effect yielding JSON text or an output or budget failure.
 */
function encode(output: unknown, id: string, limit: number) {
  /** Reject outputs that yield no JSON text or exceed the byte limit. */
  return Effect.gen(function* () {
    /** Serialize output as JSON, returning no text or throwing for unsupported values. */
    function serializeOutput() {
      return JSON.stringify(output);
    }

    /** Report serialization exceptions as output failures for the current tool. */
    function unserializableOutput() {
      return new ToolFailure({
        id,
        reason: "Output",
      });
    }

    const text = yield* Effect.try({
      try: serializeOutput,
      catch: unserializableOutput,
    });

    return yield* boundedText(text, id, limit);
  });
}

/** Separate a lost reply from a known failure. Only the adapter's explicit signal counts as uncertain. */
function adapterFailureReason(error: unknown): Reason {
  return error instanceof UnknownToolOutcome ? "Uncertain" : "Execution";
}

/** Run the adapter's prepared call, reporting uncertain, execution, output, or byte budget failures. */
function invokeAdapter(
  id: string,
  call: Effect.Effect<unknown, unknown>,
  bytes: number,
  prepareOutput: typeof encode,
) {
  /** Map execution errors before applying the adapter's output contract. */
  return Effect.gen(function* () {
    /** Convert adapter errors into public failures without exposing internal messages. */
    function adapterExecutionFailure(error: unknown) {
      return new ToolFailure({
        id,
        reason: adapterFailureReason(error),
      });
    }

    const result = yield* call.pipe(Effect.mapError(adapterExecutionFailure));

    return yield* prepareOutput(result, id, bytes);
  });
}

/** Bind the adapter to its contract and return an immutable tool. */
function bind<I, O>(
  contract: Contract<I, O>,
  adapter: Adapter<I>,
  prepareOutput: typeof encode,
): Bound {
  const { input, output, ...meta } = contract;
  const { id } = meta;

  /** Validate input and output, enforce byte limits, and recheck access before returning. */
  const execute: Bound["execute"] = (raw, guard, cache, bytes, operation) =>
    Effect.gen(
      /** Authorize before cache lookup and again before storing or returning validated output. */
      function* runGuardedTool() {
        if (typeof raw !== "string") {
          return yield* fail(id, "Input");
        }

        if (Buffer.byteLength(raw) > bytes) {
          return yield* fail(id, "Budget");
        }

        const payload = yield* parse(raw, id, "Input");

        const value = yield* decode(input, payload, id, "Input");

        yield* guard(payload);

        const key = JSON.stringify([id, raw]);

        const cached = cache?.get(key);

        const text =
          cached ?? (yield* invokeAdapter(id, adapter(value, operation), bytes, prepareOutput));

        const validated = yield* decode(output, yield* parse(text, id, "Output"), id, "Output");

        // A grant can disappear while an external operation is running.
        yield* guard(yield* parse(raw, id, "Input"));

        cache?.set(key, text);

        return validated;
      },
    );

  return Object.freeze({
    ...meta,
    execute,
  });
}

/** Keep the operation from a local implementation, which would otherwise receive it as an extra argument. */
function withInputAlone<I>(run: LocalAdapter<I>): Adapter<I> {
  /** Pass the decoded input and nothing else. */
  function callWithInput(value: I) {
    return run(value);
  }

  return callWithInput;
}

/** Bind a trusted in-process implementation to its input and result schemas. */
export function builtin<I, O>(
  contract: Contract<I, O>,
  run: (value: I) => Effect.Effect<O, unknown>,
) {
  return bind(contract, withInputAlone(run), encode);
}

/** Fixed script runner: caller owns isolation and interruption; stdout must be JSON. */
export function script<I, O>(
  contract: Contract<I, O>,
  run: (value: I) => Effect.Effect<string, unknown>,
) {
  return bind(contract, withInputAlone(run), boundedText);
}

/** Keep the original rejection so that a lost reply stays distinguishable from other errors. */
function originalRejection(error: unknown) {
  return error;
}

/**
 * Pass cancellation to a fixed external operation, without automatic retries.
 * @param contract Schemas and metadata that every call must satisfy.
 * @param run Implementation, which also learns the operation when a run's attempt makes the call.
 * @returns An immutable tool.
 */
export function external<I, O>(
  contract: Contract<I, O>,
  run: (value: I, signal: AbortSignal, operation?: AttemptOperation) => Promise<unknown>,
) {
  return bind(
    contract,
    /** Prepare a cancellable external call with decoded input and no automatic retries. */
    function prepareExternalCall(value, operation) {
      /** Pass the decoded input, cancellation signal and any operation to the external operation. */
      function forwardCancellationSignal(signal: AbortSignal) {
        return run(value, signal, operation);
      }

      return Effect.tryPromise({
        try: forwardCancellationSignal,
        // Without this mapping Effect wraps the rejection and hides an unknown outcome.
        catch: originalRejection,
      });
    },
    encode,
  );
}

/** Accept only positive integers within JavaScript's safe integer range. */
function valid(n: number) {
  return Number.isSafeInteger(n) && n > 0;
}

/** Build a registry or reject invalid limits, duplicate identifiers, or missing required tools. */
function registry(sets: readonly (readonly Bound[])[], stage: Stage) {
  /** Validate stage budgets and tool timeouts, reject duplicate identifiers, and require every mandatory tool. */
  return Effect.gen(function* () {
    const tools = new Map<string, Bound>();

    /** Validate call count, timeout and byte limit as a unit. */
    function validToolLimits() {
      return [stage.calls, stage.timeoutMs, stage.bytes].every(valid);
    }

    if (!validToolLimits()) {
      return yield* fail("stage", "Budget");
    }

    for (const tool of sets.flat()) {
      if (tools.has(tool.id)) {
        return yield* fail(tool.id, "Duplicate");
      }

      if (!valid(tool.timeoutMs)) {
        return yield* fail(tool.id, "Budget");
      }

      tools.set(tool.id, tool);
    }

    for (const { id } of stage.required) {
      if (!tools.has(id)) {
        return yield* fail(id, "Missing");
      }
    }

    return tools;
  });
}

/** Every mandatory check must run against its adapter, including repeated identical inputs. */
function bypassCache() {
  return undefined;
}

/** Only an optional tool that declares purity may reuse this stage's validated output. */
function optionalToolCache(tool: Bound, cache: Map<string, string>) {
  return tool.cache === "pure" ? cache : undefined;
}

/** Create a stage runner with a shared call budget, a private cache and one operation for all its calls. */
function runner(stage: Stage, operation?: AttemptOperation) {
  let remaining = stage.calls;

  const cache = new Map<string, string>();

  return (
    /** Defer the tool call and its budget charge until execution. */
    function prepareStageCall(tool: Bound, input: string, cacheFor: typeof optionalToolCache) {
      return Effect.suspend(
        /** Reject exhausted budgets or charge one call and enforce the shorter timeout. */
        function runBudgetedCall() {
          const { id, timeoutMs, version, capability, description } = tool;

          if (remaining <= 0) {
            return fail(id, "Budget");
          }

          remaining--;

          /** Require explicit approval for this tool and input, treating authorization errors as denials. */
          function guard(value: unknown): ReturnType<Guard> {
            /** Convert authorization errors into tool denials without exposing policy details. */
            function authorizationDenial() {
              return new ToolFailure({
                id,
                reason: "Denied",
              });
            }

            /** Grant access only when authorization returns the boolean value true. */
            function requireExplicitApproval(allowed: boolean) {
              return allowed === true ? Effect.void : fail(id, "Denied");
            }

            return stage
              .authorize(
                {
                  id,
                  version,
                  capability,
                  description,
                  timeoutMs,
                  cache: tool.cache,
                },
                value,
              )
              .pipe(Effect.mapError(authorizationDenial), Effect.flatMap(requireExplicitApproval));
          }

          const store = cacheFor(tool, cache);

          /** Report a deadline failure for the tool when its effective timeout expires. */
          function invocationExpired() {
            return fail(id, "Deadline");
          }

          return tool.execute(input, guard, store, stage.bytes, operation).pipe(
            Effect.timeoutOrElse({
              duration: Math.min(stage.timeoutMs, timeoutMs),

              orElse: invocationExpired,
            }),
          );
        },
      );
    }
  );
}

/**
 * Run fresh mandatory checks before constructing the restricted agent interface.
 * @param sets Tools that the stage may register, each identifier once.
 * @param stage Limits, authorization and the mandatory and optional tools.
 * @param operation Attempt that every call of this stage serves, omitted outside a run's attempt.
 * @returns An effect yielding the check results and the optional tools, or the first failure.
 */
export function startStage(
  sets: readonly (readonly Bound[])[],
  stage: Stage,
  operation?: AttemptOperation,
) {
  /** Run mandatory calls without caching and expose optional tools only if all succeed. */
  return Effect.gen(function* () {
    /** Copy one mandatory call's tool identifier and raw input text. */
    function copyRequiredCall({ id, input }: NonNullable<typeof stage.required>[number]) {
      return {
        id,
        input,
      };
    }

    /** Copy mandatory calls in execution order before validating the registry. */
    function snapshotRequiredCalls() {
      return stage.required.map(copyRequiredCall);
    }

    const checks = snapshotRequiredCalls();

    const catalog = yield* registry(sets, {
      ...stage,
      required: checks,
    });

    const limits = {
      ...stage,
    };

    const execute = runner(limits, operation);

    /** Return the tool identifier for one mandatory call. */
    function requiredToolId(call: NonNullable<typeof checks>[number]) {
      return call.id;
    }

    /** Retain every required tool identifier for lookup. */
    function requiredTools() {
      return checks.map(requiredToolId);
    }

    const required = new Set(requiredTools());

    /** Keep the candidate identifier only when no mandatory call uses it. */
    function isNotRequiredTool(id: string) {
      return !required.has(id);
    }

    /** Exclude tools that the stage already requires. */
    function optionalOnly() {
      return stage.optional.filter(isNotRequiredTool);
    }

    const optional = new Set(optionalOnly());

    const results = [];

    for (const { id, input } of checks) {
      const tool = catalog.get(id);
      if (!tool) {
        return yield* fail(id, "Missing");
      }

      const output = yield* execute(tool, input, bypassCache);

      results.push({
        id,
        output,
      });
    }

    /** Keep a registered tool when its identifier appears in the optional set. */
    function isOptionalTool(tool: Bound) {
      return optional.has(tool.id);
    }

    /** Return only the tool's identifier, description, and version for agents. */
    function agentToolListing({ id, description, version }: Bound) {
      return {
        id,
        description,
        version,
      };
    }

    /** List registered optional tools with their identifiers, descriptions, and versions. */
    function listOptionalTools() {
      return [...catalog.values()].filter(isOptionalTool).map(agentToolListing);
    }

    const tools = listOptionalTools();

    /** Run registered optional tools and deny all other tool requests. */
    function invoke(id: string, input: string) {
      const tool = catalog.get(id);

      if (!tool) {
        return fail(id, "Denied");
      }

      if (!optional.has(id)) {
        return fail(id, "Denied");
      }

      return execute(tool, input, optionalToolCache);
    }

    return {
      tools,
      results,
      invoke,
    };
  });
}

/**
 * Supply the tools a host trusts. Registering a tool never permits a call to it.
 * A harness stores the validated output of each call with its run and shows it to everyone who may
 * read that run, so a tool must not return secrets.
 */
export type Operations = {
  /** Supply every implementation this host trusts. Launch selects one for each stage that calls a tool. */
  readonly registry: Registry<Bound>;

  /** Supply the default implementation for stages that name none. Only launch consults it. */
  readonly fallback?: Named;

  /**
   * Decide each call from tool metadata and parsed input. Binding and recall never ask it.
   * The call learns neither the run nor the stage, so a grant covers every run this host serves.
   * When those runs have different rights, a harness host's `admit` must inspect each stage's
   * `needs` and `tool`.
   */
  readonly authorize: Stage["authorize"];

  /**
   * Report whether the bound tool can run now, for example whether its program is installed.
   * A harness asks at launch and before agent work whose later check calls the tool. A failure counts
   * as `false`, and no other tool replaces the bound one. Without this answer every tool counts as
   * available. The answer permits nothing: `authorize` still decides each call.
   */
  readonly available?: (binding: Binding) => Effect.Effect<boolean, unknown>;
};

/** Explain why a tool cannot be bound or recalled. No other implementation replaces it. */
export type ToolRefusal =
  /** The implementation is unnamed, missing, incompatible or changed. */
  | BindingFailure
  /** The implementation is not pure, so repeating its call could duplicate effects. */
  | ToolFailure;

/** Identify the stage that calls a tool, the contract it depends on, and its own choice. */
type ToolRequest = Pick<
  BindingRequest,
  /** Name the stage that calls the tool. */
  | "stage"
  /** Identify the exact contract the stage depends on. */
  | "contract"
  /** Supply the stage's own choice, omitted when it names no implementation. */
  | "explicit"
>;

/** Carry the host's default into selection, omitted when the host names none. */
type DefaultChoice = Pick<
  BindingRequest,
  /** Use the host's default when the stage makes no choice. */
  "fallback"
>;

/** Read the host's default, or nothing when it names no implementation or offers no tools. */
function defaultTool(operations: Operations | undefined): DefaultChoice {
  const fallback = operations?.fallback;

  if (!fallback) {
    return {};
  }

  return {
    fallback,
  };
}

/** Add the host's default to a stage's request. A tool declares no capabilities to require. */
function selectionRequest(
  operations: Operations | undefined,
  request: ToolRequest,
): BindingRequest {
  return {
    ...request,
    ...defaultTool(operations),
    required: [],
    optional: [],
  };
}

/**
 * Select a stage's tool by the precedence that binding uses, without reading the registry.
 * The winner may not exist. It fails only when neither the stage nor the host names a tool.
 */
export function chooseTool(operations: Operations | undefined, request: ToolRequest) {
  return chooseAdapter(selectionRequest(operations, request));
}

/** Accept only a pure tool, because a later step may repeat a call whose result was never saved. */
function requirePure(tool: Bound): Result.Result<Bound, ToolFailure> {
  if (tool.cache === "pure") {
    return Result.succeed(tool);
  }

  return Result.fail(
    new ToolFailure({
      id: tool.id,
      reason: "Denied",
    }),
  );
}

/** Identify a tool by what authorization sees as well as by its service, so neither can change unnoticed. */
function identifiedTool(registration: Registration<Bound>): Registration<Bound> {
  const { id, version, capability } = registration.implementation;

  /** List the tool's own metadata before its service. Saved fingerprints depend on this order. */
  function identity(place?: Place) {
    return [id, version, capability, ...registration.identity(place)];
  }

  return {
    ...registration,
    identity,
  };
}

/** Offer the host's tools under the identity that binding records and recall compares. */
function identifiedTools({ registry: { entries } }: Operations): Registry<Bound> {
  const identified = new Map<string, Registration<Bound>>();

  for (const [key, registration] of entries) {
    identified.set(key, identifiedTool(registration));
  }

  return {
    entries: identified,
  };
}

/**
 * Return the tool a saved binding names, without calling it or consulting the host's default.
 * A missing, changed or impure tool fails without a substitute.
 */
export function recallTool(
  operations: Operations,
  saved: Binding,
): Result.Result<Bound, ToolRefusal> {
  /** Check the recorded identity first, then whether the tool is still safe to repeat. */
  function* recallPure() {
    const { implementation } = yield* recallBinding(identifiedTools(operations), saved);

    return yield* requirePure(implementation);
  }

  return Result.gen(recallPure);
}

/**
 * Bind a stage to one tool: its own choice, then the host's default.
 * An unusable choice fails without trying the next one. Nothing is called or authorized.
 */
export function bindTool(
  operations: Operations,
  request: ToolRequest,
): Result.Result<Binding, ToolRefusal> {
  /** Record the choice only if later steps could recall it. */
  function* bindPure() {
    const binding = yield* resolveBinding(
      identifiedTools(operations),
      selectionRequest(operations, request),
    );

    // Recall applies the purity rule, so launch refuses exactly what later steps would refuse.
    yield* recallTool(operations, binding);

    return binding;
  }

  return Result.gen(bindPure);
}

/** Fit 4,096 characters, the longest text a plan or attempt stores, at three UTF-8 bytes each. */
const boundToolBytes = 12288;

/**
 * Call a recalled tool once, as the only call of its own stage.
 * Authorization is asked before and after the call, and the tool's own timeout applies.
 * @param operations Host operations that supply the live authorization.
 * @param tool Implementation returned by recall.
 * @param input JSON text that the tool's input contract validates.
 * @param operation Attempt that this call serves, omitted when no attempt of a run makes it.
 * @returns An effect yielding the validated output or the tool's failure.
 */
export const callTool = Effect.fn(function* (
  { authorize }: Operations,
  tool: Bound,
  input: string,
  operation?: AttemptOperation,
) {
  const { id, timeoutMs } = tool;

  const call = {
    id,
    input,
  };

  const stage = {
    required: [call],
    optional: [],
    calls: 1,
    timeoutMs,
    bytes: boundToolBytes,
    authorize,
  };

  const { results } = yield* startStage([[tool]], stage, operation);

  // The stage succeeds only after its required call, so the first result is always this one.
  return results[0]?.output;
});
