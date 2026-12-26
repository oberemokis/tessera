import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Result, Schema as S } from "effect";
import { TestClock } from "effect/testing";
import { jsonDigest } from "../digest.ts";
import { createRegistry, resolveBinding, type Registration } from "../runtime/adapters.ts";
import { Target } from "../runtime/runtime.ts";
import { builtinDigest, webCryptoDigest, type Exchange } from "./content-digest-fixture.ts";
import {
  bindTool,
  builtin,
  callTool,
  external,
  script,
  startStage,
  type AttemptOperation,
  type Bound,
  type Operations,
  type Stage,
  type ToolFailure,
} from "./tools.ts";

/** Callers supply text and receive an integer length from the summary tool. */
const contract = {
  /** Callers select the tool by the name summary. */
  id: "summary",

  /** The summary tool declares contract version 1. */
  version: "1",

  /** The tool describes its purpose as summarizing text. */
  description: "Summarize",

  /** The summary tool requires the read capability. */
  capability: "read",

  /** Callers supply an object containing a text string. */
  input: S.Struct({
    /** Measure this input before returning the summary length. */
    text: S.String,
  }),

  /** Callers receive an object containing an integer length. */
  output: S.Struct({
    /** The tool reports length as an integer. */
    length: S.Int,
  }),

  /** The contract limits each summary call to 100 milliseconds. */
  timeoutMs: 100,

  /** The contract permits caching summary outputs for identical inputs. */
  cache: "pure" as const,
};

const input = '{"text":"abc"}';

const plan: Stage = {
  required: [],
  optional: ["summary"],
  calls: 5,
  timeoutMs: 1000,
  bytes: 1024,

  /** Grant every tool authorization request under the default stage plan. */
  authorize: () => Effect.succeed(true),
};

it.effect(
  "run mandatory scripts before exposing only the relevant optional tools",
  /** The stage runs required scripts before exposing only eligible optional tools. */
  function runRequiredScriptsFirst() {
    return Effect.gen(
      /** Run required verification, then test which tools callers can invoke. */
      function* verifyOptionalToolAccess() {
        const log: string[] = [];

        const check = script(
          {
            ...contract,
            id: "verify",
            output: S.Struct({
              /** Callers receive a boolean indicating whether verification passed. */
              passed: S.Boolean,
            }),
          },

          /** Log the supplied text and report a negative verification verdict. */
          function verifySubmittedText({ text }) {
            return Effect.sync(
              /** Append the text to the log and encode the negative verdict as JSON. */
              function recordVerificationInput() {
                log.push(text);

                return '{"passed":false}';
              },
            );
          },
        );

        const summary = builtin(
          contract,
          /** Return the input text's length in UTF-16 code units. */
          function measureSummaryText({ text }) {
            return Effect.succeed({
              length: text.length,
            });
          },
        );

        const unrelated = builtin(
          {
            ...contract,
            id: "edit",
          },
          /** Return a fixed length of zero for the unrelated edit tool. */
          function zeroEditLength() {
            return Effect.succeed({
              length: 0,
            });
          },
        );

        const stage = yield* startStage([[check, summary], [unrelated]], {
          ...plan,
          required: [
            {
              id: "verify",
              input,
            },
          ],
          optional: ["summary", "verify"],
        });

        expectOptionalVerification(
          log,
          stage,
          ["abc"],
          [
            {
              id: "verify",
              output: {
                passed: false,
              },
            },
          ],
        );

        /** Return the identifier of an exposed stage tool. */
        function exposedToolId(tool: NonNullable<typeof stage.tools>[number]) {
          return tool.id;
        }

        /** Return tool identifiers visible to the stage. */
        function exposedTools() {
          return stage.tools.map(exposedToolId);
        }

        expectOnlySummaryTool(exposedTools(), ["summary"]);

        for (const id of ["verify", "edit", "missing"]) {
          expectToolFailure((yield* Effect.flip(stage.invoke(id, input))).reason, "Denied");
        }

        /** A negative verification is recorded exactly once. */
        function expectOptionalVerification(
          observedLog: typeof log,
          observedStage: typeof stage,
          expectedOperations: readonly string[],
          expectedResults: unknown,
        ) {
          expect(observedLog).toEqual(expectedOperations);
          expect(observedStage.results).toEqual(expectedResults);
        }
      },
    );
  },
);

/** The stage exposes only the optional summary tool. */
function expectOnlySummaryTool(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

/**
 * Check why the tool invocation failed.
 * @param observed - Failure reason returned by the tool stage.
 * @param expected - Required reason.
 * @returns Nothing; a mismatch fails the test.
 */
function expectToolFailure(observed: ToolFailure["reason"], expected: string) {
  expect(observed).toBe(expected);
}

it.effect(
  "deny cached reads after revocation, including replay of an already built effect",
  /** Revocation blocks cached reads even when callers replay an existing request. */
  function denyCachedReplayAfterRevocation() {
    return Effect.gen(
      /** Replay the same summary read before and after revoking access. */
      function* replaySummaryAcrossRevocation() {
        let granted = true;
        let runs = 0;

        const tool = builtin(
          contract,
          /** Produce a length that increases with each actual summary run. */
          function countSummaryRuns() {
            return Effect.sync(
              /** Increment the run count and return it as the summary length. */
              function incrementSummaryRunCount() {
                return {
                  length: ++runs,
                };
              },
            );
          },
        );

        const stage = yield* startStage([[tool]], {
          ...plan,

          /** Authorize each read according to the current access grant. */
          authorize: () =>
            Effect.sync(
              /** Return whether the caller currently has read access. */
              function currentReadGrant() {
                return granted;
              },
            ),
        });

        const read = stage.invoke("summary", input);

        const first = yield* read;

        expectFirstRunLength(first, {
          length: 1,
        });

        expectCachedSummaryLength(yield* read, {
          length: 1,
        });

        granted = false;

        expectToolFailure((yield* Effect.flip(read)).reason, "Denied");

        expectSingleSummaryRun(runs, 1);
      },
    );
  },
);

/** The first authorized summary read returns a length of one. */
function expectFirstRunLength(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The repeated read reuses the cached length of one. */
function expectCachedSummaryLength(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The summary tool runs only once across all three reads. */
function expectSingleSummaryRun(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

it.effect(
  "validate exact inputs, nested output and cumulative call limits",
  /** The stage rejects extra input fields, invalid output lengths, and excess calls. */
  function enforceValidationAndCallLimits() {
    return Effect.gen(
      /** Submit invalid input and trigger invalid output before attempting a third call. */
      function* exhaustCallBudgetWithFailures() {
        const tool = external(
          contract,
          /** Return a string instead of the required integer length. */
          async function returnInvalidLength() {
            return {
              length: "bad",
            };
          },
        );

        const stage = yield* startStage([[tool]], {
          ...plan,
          calls: 2,
        });

        const malformed = stage.invoke("summary", '{"text":"ok","extra":true}');

        expectToolFailure((yield* Effect.flip(malformed)).reason, "Input");

        expectToolFailure((yield* Effect.flip(stage.invoke("summary", input))).reason, "Output");

        expectToolFailure((yield* Effect.flip(stage.invoke("summary", input))).reason, "Budget");
      },
    );
  },
);

it.effect(
  "interrupt external work on both deadline and caller cancellation",
  /** Both caller cancellation and deadline expiry interrupt the external tool. */
  function abortExternalWork() {
    return Effect.gen(
      /** Wait for external work to start before cancelling or advancing the clock. */
      function* interruptRunningTool() {
        for (const cancel of [true, false]) {
          const started = yield* Deferred.make<void>();

          let aborted = false;

          const tool = external(
            contract,

            /** Keep the external call pending until it receives an abort signal. */
            function waitForToolAbort(_, signal) {
              return new Promise(
                /** Register the abort listener before signaling that external work has started. */
                function signalExternalToolStart(resolve) {
                  signal.addEventListener(
                    "abort",
                    /** Record the abort and complete the call with a zero length. */
                    function recordToolAbort() {
                      aborted = true;

                      resolve({
                        length: 0,
                      });
                    },
                  );

                  Effect.runSync(Deferred.succeed(started, undefined));
                },
              );
            },
          );

          const stage = yield* startStage([[tool]], plan);

          const fiber = yield* stage.invoke("summary", input).pipe(Effect.flip, Effect.forkChild);

          yield* Deferred.await(started);

          if (cancel) {
            yield* Fiber.interrupt(fiber);
          } else {
            yield* TestClock.adjust(100);

            expectToolFailure((yield* Fiber.join(fiber)).reason, "Deadline");
          }

          expectExternalToolAborted(aborted, true);
        }
      },
    );
  },
);

/** Both cancellation and deadline expiry trigger the tool's abort listener. */
function expectExternalToolAborted(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

it.effect(
  "reject missing mandatory tools, duplicate bindings and oversized evidence",
  /** The stage rejects missing required tools, duplicate bindings, and oversized inputs. */
  function rejectBindingAndBudgetViolations() {
    return Effect.gen(
      /** Try missing and duplicate tools, then test the four-byte stage budget. */
      function* testBindingsAndByteLimits() {
        const tool = builtin(
          contract,
          /** Return a constant summary length of one. */
          function fixedSummaryLength() {
            return Effect.succeed({
              length: 1,
            });
          },
        );

        const required = [
          {
            id: "missing",
            input,
          },
        ];

        expectToolFailure(
          (yield* Effect.flip(
            startStage([[tool]], {
              ...plan,
              required,
            }),
          )).reason,
          "Missing",
        );

        expectToolFailure(
          (yield* Effect.flip(startStage([[tool], [tool]], plan))).reason,
          "Duplicate",
        );

        const stage = yield* startStage([[tool]], {
          ...plan,
          bytes: 4,
        });

        expectToolFailure((yield* Effect.flip(stage.invoke("summary", "{}"))).reason, "Input");

        expectToolFailure((yield* Effect.flip(stage.invoke("summary", input))).reason, "Budget");
      },
    );
  },
);

it.effect(
  "keep required observations fresh and refuse malformed script stdout",
  /** The stage reruns identical required calls and rejects malformed script output. */
  function refreshRequiredScriptOutputs() {
    return Effect.gen(
      /** Run identical required calls twice, then try a script returning invalid JSON. */
      function* repeatRequiredScriptCalls() {
        let runs = 0;

        const tool = script(
          contract,
          /** Produce JSON reporting the script's execution count as the length. */
          function reportScriptRunCount() {
            return Effect.sync(
              /** Increment the run count and encode it as a JSON length. */
              function encodeNextRunLength() {
                return JSON.stringify({
                  length: ++runs,
                });
              },
            );
          },
        );

        const call = {
          id: "summary",
          input,
        };

        const required = [call, call];

        const stage = yield* startStage([[tool]], {
          ...plan,
          required,
        });

        /** Return the decoded output of a required tool call. */
        function requiredCallOutput(r: NonNullable<typeof stage.results>[number]) {
          return r.output;
        }

        /** Preserve the required calls' results in stage order. */
        function requiredOutputs() {
          return stage.results.map(requiredCallOutput);
        }

        expectFreshRequiredOutputs(requiredOutputs(), [
          {
            length: 1,
          },
          {
            length: 2,
          },
        ]);

        const invalid = script(
          contract,
          /** Emit invalid JSON on standard output. */
          function emitMalformedJson() {
            return Effect.succeed("not-json");
          },
        );

        expectToolFailure(
          (yield* Effect.flip(
            startStage([[invalid]], {
              ...plan,
              required,
            }),
          )).reason,
          "Output",
        );
      },
    );
  },
);

/** Identical required calls return lengths of one and two in order. */
function expectFreshRequiredOutputs(observed: readonly unknown[], expected: unknown) {
  expect(observed).toEqual(expected);
}

it.effect(
  "deny results when authority changes during a call and never cache them",
  /** The stage neither returns nor caches output after mid-call revocation. */
  function discardRevokedCallOutputs() {
    return Effect.gen(
      /** Revoke access during execution, restore it, then repeat the same read. */
      function* retryAfterRestoringAccess() {
        let allowed = true;
        let runs = 0;

        const tool = builtin(
          contract,
          /** Report the run count as length while revoking access on the first run. */
          function runSelfRevokingSummary() {
            return Effect.sync(
              /** Count runs, revoke access on the first, and return the updated count. */
              function revokeOnFirstRun() {
                runs++;

                if (runs === 1) {
                  allowed = false;
                }

                return {
                  length: runs,
                };
              },
            );
          },
        );

        const stage = yield* startStage([[tool]], {
          ...plan,

          /** Authorize tool calls according to the current permission state. */
          authorize: () =>
            Effect.sync(
              /** Return whether the caller currently has permission to use the tool. */
              function currentToolPermission() {
                return allowed;
              },
            ),
        });

        const read = stage.invoke("summary", input);

        expectToolFailure((yield* Effect.flip(read)).reason, "Denied");

        allowed = true;

        expectFreshRunAfterRestoration(yield* read, {
          length: 2,
        });
      },
    );
  },
);

/** After access returns, the tool runs again and reports length two. */
function expectFreshRunAfterRestoration(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

it.effect(
  "reject oversized script output even if JSON whitespace would disappear",
  /** The output byte budget includes whitespace that JSON decoding discards. */
  function countRawScriptWhitespace() {
    return Effect.gen(
      /** Run a script whose leading spaces push output beyond 1,024 bytes. */
      function* testPaddedScriptOutput() {
        const tool = script(
          contract,
          /** Prefix valid JSON reporting length one with 1,024 spaces. */
          function emitPaddedJson() {
            return Effect.succeed(" ".repeat(1024) + '{"length":1}');
          },
        );

        const stage = yield* startStage([[tool]], plan);

        expectToolFailure((yield* Effect.flip(stage.invoke("summary", input))).reason, "Budget");
      },
    );
  },
);

it.effect(
  "decode a fixed local script's actual JSON stdout",
  /** The stage decodes JSON from a local script's standard output. */
  function decodeLocalScriptOutput() {
    return Effect.gen(
      /** Start a stage that requires a local script to measure text length. */
      function* runRequiredLocalSummary() {
        const command = promisify(execFile);

        const tool = script(
          contract,
          /** Pass the supplied text to a local script and return its standard output. */
          function measureTextWithNode({ text }) {
            return Effect.tryPromise(
              /** Capture Node's standard output with cancellation support and a 1,024-byte buffer limit. */
              async function captureNodeOutput(signal) {
                const program = `
                  console.log(JSON.stringify({
                    length: process.argv[1].length
                  }))
                `;

                const { stdout } = await command(process.execPath, ["-e", program, "--", text], {
                  signal,
                  env: {},
                  maxBuffer: 1024,
                });

                return stdout;
              },
            );
          },
        );

        const stage = yield* startStage([[tool]], {
          ...plan,
          required: [
            {
              id: "summary",
              input,
            },
          ],
        });

        expectDecodedSummaryLength(stage.results, [
          {
            id: "summary",
            output: {
              length: 3,
            },
          },
        ]);
      },
    );
  },
);

/** The stage records one required summary with a length of three. */
function expectDecodedSummaryLength(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** SHA-256 of the UTF-8 text abc, taken from the published algorithm example. */
const abcDigest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

const digestPlan: Stage = {
  ...plan,
  optional: ["content-digest"],
};

/** Register one digest implementation and record every call that reaches it. */
function countedDigest(register: typeof builtinDigest, outcome: Exchange) {
  const calls: Exchange[] = [];

  /** Record the call and choose what happens to its reply. */
  function exchange() {
    calls.push(outcome);

    return outcome;
  }

  return {
    registration: register(exchange),
    calls,
  };
}

describe.each([
  {
    implementation: "builtin",
    register: builtinDigest,
  },
  {
    implementation: "WebCrypto",
    register: webCryptoDigest,
  },
])(
  "content-digest contract: $implementation",
  /** Each implementation honors the same success, refusal and failure contract. */
  function honorDigestContract({ register }) {
    it.effect(
      "return the SHA-256 of the supplied text",
      /** One authorized call reaches the implementation and returns the published digest. */
      function digestSuppliedText() {
        return Effect.gen(
          /** Invoke the offered tool once with a literal text. */
          function* invokeDigest() {
            const digest = countedDigest(register, "reply");

            const stage = yield* startStage([[digest.registration.implementation]], digestPlan);

            const output = yield* stage.invoke("content-digest", input);

            expectDigestSuccess(output, digest.calls.length, {
              sha256: abcDigest,
            });
          },
        );
      },
    );

    it.effect(
      "deny the call before it reaches the implementation",
      /** A refused authorization produces no implementation call. */
      function denyWithoutEffects() {
        return Effect.gen(
          /** Invoke the offered tool under a policy that refuses every call. */
          function* invokeDeniedDigest() {
            const digest = countedDigest(register, "reply");

            const stage = yield* startStage([[digest.registration.implementation]], {
              ...digestPlan,

              /** Refuse every tool authorization request. */
              authorize: () => Effect.succeed(false),
            });

            const failure = yield* Effect.flip(stage.invoke("content-digest", input));

            expectToolFailure(failure.reason, "Denied");

            expectDigestCalls(digest.calls.length, 0);
          },
        );
      },
    );

    it.effect(
      "report an implementation failure",
      /** A known failure keeps the execution reason after exactly one call. */
      function reportFailedExecution() {
        return Effect.gen(
          /** Invoke an implementation that fails before producing a reply. */
          function* invokeFailingDigest() {
            const digest = countedDigest(register, "failure");

            const stage = yield* startStage([[digest.registration.implementation]], digestPlan);

            const failure = yield* Effect.flip(stage.invoke("content-digest", input));

            expectToolFailure(failure.reason, "Execution");

            expectDigestCalls(digest.calls.length, 1);
          },
        );
      },
    );

    it.effect(
      "report a lost reply as uncertain without repeating the call",
      /** An unknown outcome is distinct from failure and is never retried by the stage. */
      function retainUnknownOutcome() {
        return Effect.gen(
          /** Invoke an implementation that does the work and then loses the reply. */
          function* invokeUnansweredDigest() {
            const digest = countedDigest(register, "lost");

            const stage = yield* startStage([[digest.registration.implementation]], digestPlan);

            const failure = yield* Effect.flip(stage.invoke("content-digest", input));

            expectToolFailure(failure.reason, "Uncertain");

            expectDigestCalls(digest.calls.length, 1);
          },
        );
      },
    );

    it(
      "refuse to bind a capability the implementation does not declare",
      /** Binding fails before any call, while the same adapter binds without the requirement. */
      function refuseMissingCapability() {
        const digest = countedDigest(register, "reply");

        const registry = Result.getOrThrow(createRegistry([digest.registration]));

        const request = {
          stage: "test",
          contract: {
            id: "content-digest",
            version: "1",
          },
          explicit: {
            adapter: digest.registration.adapter,
            from: ["stages.test.adapter"] as const,
          },
          required: [],
          optional: [],
        };

        const supported = resolveBinding(registry, request);

        const unsupported = resolveBinding(registry, {
          ...request,
          required: ["content-digest/streaming"],
        });

        expectCapabilityRefusal(supported, unsupported, digest.registration.adapter);

        expectDigestCalls(digest.calls.length, 0);
      },
    );
  },
);

/** Identify one pending attempt as a harness names it to a tool. */
const operation = S.decodeUnknownSync(Target)({
  projectId: "PROJECT-local",
  runId: "RUN-one",
  executionId: "EXEC-one",
  stageId: "STAGE-check",
  operationId: "OP-one",
  attemptId: "ATTEMPT-OP-one",
  snapshot: "a".repeat(64),
  workspace: "WORKSPACE-one",
});

/** Record what each external call received beside its input. */
function operationRecorder() {
  const received: unknown[] = [];

  const tool = external(
    contract,

    /** Keep the third argument and answer with a fixed length. */
    async function recordOperation(
      _value: unknown,
      _signal: AbortSignal,
      attempt?: AttemptOperation,
    ) {
      received.push(attempt);

      return {
        length: 3,
      };
    },
  );

  return {
    tool,
    received,
  };
}

/** Supply the host operations that grant every call of one tool. */
function grantingOperations(tool: Bound): Operations {
  return {
    registry: Result.getOrThrow(createRegistry([localTool(tool)])),
    authorize: plan.authorize,
  };
}

/** Name the sample service that identifies the local implementation. */
function identifyLocalService() {
  return ["local://summary"];
}

/** Register one tool as the only implementation of its contract. */
function localTool(implementation: Bound): Registration<Bound> {
  return {
    adapter: "local",
    contract: {
      id: implementation.id,
      version: implementation.version,
    },
    support: {
      capabilities: [],
      unverified: [],
      preparation: "isolated",
    },
    implementation,
    identity: identifyLocalService,
  };
}

it.effect(
  "hand the operation of a call to the function of an external tool",
  /** The function receives exactly the value that the caller of the tool passed. */
  function handOverOperation() {
    return Effect.gen(
      /** Call the tool once with an operation. */
      function* callWithOperation() {
        const { tool, received } = operationRecorder();

        const output = yield* callTool(grantingOperations(tool), tool, input, operation);

        expectReceivedOperations(
          {
            output,
            received,
          },
          {
            output: {
              length: 3,
            },
            received: [operation],
          },
        );
      },
    );
  },
);

it.effect(
  "hand no operation to an external tool that is called without one",
  /** A guided call and an agent stage give the function no operation. */
  function handOverNothing() {
    return Effect.gen(
      /** Call the tool directly and through a stage, both without an operation. */
      function* callWithoutOperation() {
        const { tool, received } = operationRecorder();

        yield* callTool(grantingOperations(tool), tool, input);

        const stage = yield* startStage([[tool]], plan);

        yield* stage.invoke("summary", input);

        expectReceivedOperations(received, [undefined, undefined]);
      },
    );
  },
);

/** The tool sees exactly these operations, in call order. */
function expectReceivedOperations(observed: unknown, expected: unknown) {
  expect(observed).toStrictEqual(expected);
}

/** Answer a builtin call and keep every argument that the function received. */
function recordingBuiltin(received: unknown[][]) {
  return builtin(
    contract,
    /** Keep the arguments and answer with a fixed length. */
    function recordBuiltinArguments(...values: [unknown, ...unknown[]]) {
      received.push(values);

      return Effect.succeed({
        length: 3,
      });
    },
  );
}

/** Answer a script call and keep every argument that the function received. */
function recordingScript(received: unknown[][]) {
  return script(
    contract,
    /** Keep the arguments and print a fixed length. */
    function recordScriptArguments(...values: [unknown, ...unknown[]]) {
      received.push(values);

      return Effect.succeed('{"length":3}');
    },
  );
}

it.effect.each([
  {
    kind: "builtin",
    record: recordingBuiltin,
  },
  {
    kind: "script",
    record: recordingScript,
  },
])(
  "give the function of a $kind tool its input alone, also with an operation",
  /** Only external tools learn the operation. */
  function keepLocalArguments({ record }) {
    return Effect.gen(
      /** Call the tool once with an operation and compare all its arguments. */
      function* callLocalTool() {
        const received: unknown[][] = [];

        const tool = record(received);

        const output = yield* callTool(grantingOperations(tool), tool, input, operation);

        expectReceivedOperations(
          {
            output,
            received,
          },
          {
            output: {
              length: 3,
            },
            received: [
              [
                {
                  text: "abc",
                },
              ],
            ],
          },
        );
      },
    );
  },
);

it(
  "save the same identity for an external tool that reads the operation",
  /** A binding saved by the base revision still matches, so no live run loses its tool. */
  function keepSavedIdentity() {
    const { tool } = operationRecorder();

    const binding = bindTool(grantingOperations(tool), {
      stage: "STAGE-check",
      contract: {
        id: "summary",
        version: "1",
      },
      explicit: {
        adapter: "local",
        from: ["plan"],
      },
    });

    expectSavedBinding(Result.getOrThrow(binding), {
      stage: "STAGE-check",
      contract: {
        id: "summary",
        version: "1",
      },
      adapter: "local",
      origin: {
        _tag: "stage",
        from: ["plan"],
      },
      required: [],
      optional: [],
      gaps: [],
      // The base revision hashed exactly this list: id, version, capability, then the service.
      settings: jsonDigest(["summary", "1", "read", "local://summary"]),
    });
  },
);

/** The saved binding matches the literal of the base revision. */
function expectSavedBinding(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The implementation returns the known digest after one call. */
function expectDigestSuccess(observed: unknown, calls: number, expected: object) {
  expect(observed).toEqual(expected);
  expect(calls).toBe(1);
}

/** The implementation receives exactly the required number of calls. */
function expectDigestCalls(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

/** Only the request with the undeclared capability is refused as unsupported. */
function expectCapabilityRefusal(
  supported: ReturnType<typeof resolveBinding>,
  unsupported: ReturnType<typeof resolveBinding>,
  adapterId: string,
) {
  expect(Result.isSuccess(supported)).toBe(true);
  expect(Result.isFailure(unsupported) && unsupported.failure).toMatchObject({
    _tag: "BindingFailure",
    reason: "Unsupported",
    adapter: adapterId,
  });
}
