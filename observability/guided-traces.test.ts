import { randomBytes } from "node:crypto";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace";
import { Effect, Redacted, Schedule } from "effect";
import { SqlClient, type SqlConnection } from "effect/sql";
import { expect, test } from "vitest";
import type { Run, Ticket } from "../core/guided.ts";
import { actGuided, readGuided, startGuided, stepGuided, type GuidedHost } from "../guided.ts";
import {
  approverClient,
  operatorClient,
  completedSession,
  denyGuidedStart,
  guidedInProgress,
  launch,
  repository,
} from "../guided-fixture.ts";
import { migrateOperations } from "../runtime/operations.ts";
import { expectServiceCount } from "../runtime/service-assertions.ts";
import { fixture } from "../runtime/service-fixture.ts";
import { migrate } from "../state/migrations.ts";
import { postgresSuite } from "../state/postgres-fixture.ts";
import { migrateGuided } from "../state/postgres-guided.ts";
import { openDiagnostics, type Step } from "./diagnostics.ts";
import { collector, publicFields } from "./trace-fixture.ts";

/** Compare the exported child with the run span. */
type TraceIdentifier =
  /** Identifier of the run trace or a span in it. */
  | string
  /** The expected root or parent context is absent. */
  | undefined;

/** Read the span at one end of the exported sequence. */
type ExportedSpanName =
  /** Operation name assigned to the span. */
  | string
  /** The export contains no span at this position. */
  | undefined;

const key = Redacted.make(randomBytes(32));

/** Complete the session during observation, advance one step, then reread the run. */
const advance = Effect.fn(function* (host: GuidedHost, current: Run) {
  if (current.progress._tag === "observe") {
    yield* completedSession(host, current);
  }

  yield* stepGuided(host, current.ticket);

  return yield* readGuided(host, current.ticket);
});

/** Space up to 35 repeats 100 milliseconds apart, stopping on success, failure, or cancellation. */
function settle(host: GuidedHost, ticket: Ticket, step: Step) {
  /** Read the ticket's current run and advance it through one diagnostic step. */
  const tick = Effect.gen(function* () {
    const current = yield* readGuided(host, ticket);

    return yield* step(current, advance(host, current));
  });

  return tick.pipe(
    Effect.repeat({
      while: guidedInProgress,
      times: 35,
      schedule: Schedule.spaced(100),
    }),
  );
}

/** Supply a host, an approver, a repository base, and a post-approval action. */
type Scenario = {
  /** Supply the host that starts, advances, or cancels the run. */
  host: GuidedHost;

  /** Supply the host that approves the newly started run. */
  approver: GuidedHost;

  /** Supply the repository base for the guided launch. */
  base: string;

  /** Choose whether to advance or cancel the run after approval. */
  action:
    /** Continue stepping the approved run toward a terminal state. */
    | "advance"
    /** Cancel the run immediately after approval instead of advancing it. */
    | "cancel";
};

/** Run the scenario with scoped diagnostics and return its run and snapshot function. */
function execute(scenario: Scenario, exporter: SpanExporter, sampleRate: number) {
  const { host, approver, base, action } = scenario;

  const input = launch(base);

  /** Start and approve the run, then cancel it or advance it toward completion. */
  const perform = Effect.fn(function* (step: Step) {
    const first = yield* step("start", startGuided(host, input));

    const ready = yield* step(first, actGuided(approver, first.ticket, "approve"));

    if (action === "cancel") {
      return yield* step(ready, actGuided(host, ready.ticket, "cancel"));
    }

    return yield* settle(host, ready.ticket, step);
  });

  return Effect.scoped(
    Effect.gen(
      /** Open diagnostics, execute the launch command, and return the run and snapshot function. */
      function* collectRunDiagnostics() {
        const diagnostics = yield* openDiagnostics({
          exporter,
          key,
          sampleRate,
        });

        const run = yield* diagnostics.run(input.command, perform);

        return {
          run,
          snapshot: diagnostics.snapshot,
        };
      },
    ),
  );
}

/** Return distinct audit event and result pairs plus the latest journal event tag. */
const receipts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const audit = yield* sql`select distinct event, result from tessera_audit`;

  const events = yield* sql<{
    /** Receive the event type from a journal entry. */
    tag: string;
  }>`select event->>'_tag' as tag
 from tessera_journal order by sequence`;

  return {
    audit,
    last: events.at(-1)?.tag,
  };
});

/** Verify trace ancestry, run outcome, shared identifiers, and redaction of fixture data. */
function verifyTrace(
  spans: ReadableSpan[],
  outcome:
    /** Require the run span to report execution failure. */
    | "failed"
    /** Require the run span to report successful completion. */
    | "completed"
    /** Require the run span to report committed cancellation. */
    | "cancelled",
) {
  const root = spans.at(-1);

  /** The last exported span represents the whole guided run. */
  function expectRunRoot(observed: ExportedSpanName, expected: string) {
    expect(observed).toBe(expected);
  }

  expectRunRoot(root?.name, "tessera.run");

  /** The root span reports the scenario's run outcome. */
  function expectRootOutcome(observed: unknown, expected: string) {
    expect(observed).toBe(expected);
  }

  expectRootOutcome(root?.attributes["tessera.outcome"], outcome);

  /** The run span has no parent span. */
  function expectParentlessRun(observed: unknown, expected: undefined) {
    expect(observed).toBe(expected);
  }

  expectParentlessRun(root?.parentSpanContext, undefined);

  /** The first exported span represents the guided start operation. */
  function expectStartFirst(observed: ExportedSpanName, expected: string) {
    expect(observed).toBe(expected);
  }

  expectStartFirst(spans[0]?.name, "tessera.start");

  for (const child of spans.slice(0, -1)) {
    /** Every child span shares the run span's trace identifier. */
    function expectSharedTrace(observed: string, expected: TraceIdentifier) {
      expect(observed).toBe(expected);
    }

    expectSharedTrace(child.spanContext().traceId, root?.spanContext().traceId);

    /** Every child span names the run span as its direct parent. */
    function expectDirectRunParent(observed: TraceIdentifier, expected: TraceIdentifier) {
      expect(observed).toBe(expected);
    }

    expectDirectRunParent(child.parentSpanContext?.spanId, root?.spanContext().spanId);

    for (const field of ["project", "task", "run", "execution"]) {
      const key = `tessera.${field}`;

      /** Each child correlation identifier contains exactly 64 lowercase hexadecimal digits. */
      function expectHexChildIdentifiers(observed: unknown, expected: RegExp) {
        expect(observed).toMatch(expected);
      }

      expectHexChildIdentifiers(child.attributes[key], /^[a-f0-9]{64}$/u);

      /** Each child's project, task, run, and execution identifiers match the root's. */
      function expectMatchingRootIdentifiers(observed: unknown, expected: unknown) {
        expect(observed).toBe(expected);
      }

      expectMatchingRootIdentifiers(child.attributes[key], root?.attributes[key]);
    }
  }

  /** Public span fields reveal none of the tested identifiers, prompt text, or path markers. */
  function expectRedactedTrace(observed: string, expected: RegExp) {
    expect(observed).not.toMatch(expected);
  }

  /** Limit comparison to the public attributes of recorded spans. */
  function exportedFields() {
    return spans.map(publicFields);
  }

  expectRedactedTrace(
    JSON.stringify(exportedFields()),
    /ACTOR-|PROJECT-|TASK-|EXEC-one|RUN-guided|Keep the fixture|ses_|\.tessera/u,
  );
}

/** Verify two send attempts share a workspace but use distinct sessions. */
function verifyRetry(spans: ReadableSpan[]) {
  /** Return true when the span records the send phase. */
  function isSendPhase(span: ReadableSpan) {
    return span.attributes["tessera.phase"] === "send";
  }

  /** Collect only spans that record the send phase. */
  function selectSendSpans() {
    return spans.filter(isSendPhase);
  }

  const sends = selectSendSpans();

  /** Return the send span's recorded attempt number. */
  function sendAttemptNumber(span: ReadableSpan) {
    return span.attributes["tessera.attempt"];
  }

  /** The two send spans record attempts one and two in order. */
  function expectOrderedSendAttempts(observed: readonly unknown[], expected: readonly number[]) {
    expect(observed).toEqual(expected);
  }

  /** Read attempt numbers from the recorded sends. */
  function sendAttempts() {
    return sends.map(sendAttemptNumber);
  }

  expectOrderedSendAttempts(sendAttempts(), [1, 2]);

  /** Return true when the span reports a retry. */
  function hasRetryOutcome(span: ReadableSpan) {
    return span.attributes["tessera.outcome"] === "retry";
  }

  /** Exactly one span reports a retry outcome. */
  function expectOneRetry(observed: readonly ReadableSpan[], expected: number) {
    expect(observed).toHaveLength(expected);
  }

  /** Isolate spans that report a retry. */
  function retrySpans() {
    return spans.filter(hasRetryOutcome);
  }

  expectOneRetry(retrySpans(), 1);

  /** Return the send span's session identifier. */
  function sendSessionIdentifier(span: ReadableSpan) {
    return span.attributes["tessera.session"];
  }

  /** Collect the session identifier from each send span. */
  function collectSessionIdentifiers() {
    return sends.map(sendSessionIdentifier);
  }

  const sessions = collectSessionIdentifiers();

  /** Return true for strings of exactly 64 lowercase hexadecimal digits. */
  function isHexSessionIdentifier(id: NonNullable<typeof sessions>[number]) {
    return typeof id === "string" && /^[a-f0-9]{64}$/u.test(id);
  }

  /** Every session identifier consists of exactly 64 lowercase hexadecimal digits. */
  function expectHexSessionIdentifiers(observed: boolean, expected: boolean) {
    expect(observed).toBe(expected);
  }

  /** Check that every session identifier has the expected hexadecimal form. */
  function validSessionIds() {
    return sessions.every(isHexSessionIdentifier);
  }

  expectHexSessionIdentifiers(validSessionIds(), true);

  /** The two send attempts use different session identifiers. */
  function expectDistinctSessions(observed: number, expected: number) {
    expect(observed).toBe(expected);
  }

  expectDistinctSessions(new Set(sessions).size, 2);

  /** Return the send span's workspace identifier. */
  function sendWorkspaceIdentifier(span: ReadableSpan) {
    return span.attributes["tessera.workspace"];
  }

  /** Collect the workspace identifier from each send span. */
  function collectWorkspaceIdentifiers() {
    return sends.map(sendWorkspaceIdentifier);
  }

  const workspaces = collectWorkspaceIdentifiers();

  /** The first workspace identifier contains exactly 64 lowercase hexadecimal digits. */
  function expectHexWorkspaceIdentifier(observed: unknown, expected: RegExp) {
    expect(observed).toMatch(expected);
  }

  expectHexWorkspaceIdentifier(workspaces[0], /^[a-f0-9]{64}$/u);

  /** Both send attempts report the same workspace identifier. */
  function expectSharedWorkspace(observed: unknown, expected: unknown) {
    expect(observed).toBe(expected);
  }

  expectSharedWorkspace(workspaces[1], workspaces[0]);
}

/** Receive the test service that supplies client options and counts prompts. */
type Service = Parameters<Parameters<typeof fixture>[0]>[0];

postgresSuite(
  "guided telemetry",
  /** Guided telemetry reflects persisted execution outcomes across retries, denials, cancellations, and exporter outages. */
  function verifyGuidedTelemetry({ database }) {
    /** Apply state, operations, and guided database migrations in that order. */
    async function migrateDatabase() {
      await database().runPromise(migrate);

      await database().runPromise(migrateOperations);

      await database().runPromise(migrateGuided);
    }

    /** Verify approval records and return progress, prompt count, latest journal event, and diagnostics. */
    async function deliver(
      service: Service,
      contents: string,
      exporter: SpanExporter,
      sampleRate: number,
      action:
        /** Advance the approved run by default until termination or the repeat limit. */
        | "advance"
        /** Cancel the approved run instead of stepping it forward. */
        | "cancel" = "advance",
    ) {
      await migrateDatabase();

      const { options } = service;

      const base = repository(options.directory, contents);

      const host = await operatorClient(options);

      const approver = await approverClient(options);

      const { run, snapshot } = await database().runPromise(
        execute(
          {
            host,
            approver,
            base,
            action,
          },
          exporter,
          sampleRate,
        ),
      );

      const proof = await database().runPromise(receipts);

      expectApprovalAudit(
        proof.audit,
        expect.arrayContaining([
          {
            event: "start",
            result: "allowed",
          },
          {
            event: "request",
            result: "pending",
          },
          {
            event: "approve",
            result: "consumed",
          },
        ]),
      );

      return {
        progress: run.progress,
        prompts: service.prompts(),
        last: proof.last,
        ...snapshot(),
      };
    }

    /** The audit includes an allowed start, a pending request, and a consumed approval. */
    function expectApprovalAudit(observed: readonly SqlConnection.Row[], expected: unknown) {
      expect(observed).toEqual(expected);
    }

    test(
      "link both real attempts and their distinct sessions to one workspace",

      /** Two attempts use distinct sessions in one workspace before exhausting retries. */
      function traceRetrySessions() {
        return fixture(
          /** Run work needing correction and verify exhaustion, trace structure, and retry identifiers. */
          async function verifyExhaustedRetryTrace(service) {
            const { exporter, spans } = collector();

            const result = await deliver(service, "needs correction", exporter, 1);

            expectRetryExhaustion(result, {
              progress: {
                _tag: "failed",
                reason: "exhausted",
              },
              prompts: 2,
              last: "ExecutionFailed",
            });

            verifyTrace(spans, "failed");

            verifyRetry(spans);
          },
          "complete",
        );
      },
      60000,
    );

    /** The run exhausts attempts after two prompts, and the journal ends with failure. */
    function expectRetryExhaustion(observed: unknown, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    test(
      "report successful work for the approved execution",

      /** An approved execution succeeds after one prompt and exports a complete trace. */
      function traceApprovedSuccess() {
        return fixture(
          /** Run approved work and verify the success record, single send, and span delivery. */
          async function verifyApprovedExecution(service) {
            const { exporter, spans } = collector();

            const result = await deliver(service, "approved", exporter, 1);

            expectRecordedSuccess(result, {
              progress: {
                _tag: "succeeded",
              },
              prompts: 1,
              last: "ExecutionSucceeded",
            });

            verifyTrace(spans, "completed");

            /** Return true when the span represents the send phase. */
            function isSendSpan(span: ReadableSpan) {
              return span.attributes["tessera.phase"] === "send";
            }

            /** Include only spans that represent a send. */
            function sendSpans() {
              return spans.filter(isSendSpan);
            }

            expectSingleSend(sendSpans(), 1);

            expectNoSpanLoss(result.delivery.lostSpans, 0);
          },
          "complete",
        );
      },
      60000,
    );

    /** The run succeeds after one prompt, and the journal ends with execution success. */
    function expectRecordedSuccess(observed: unknown, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    /** The successful execution produces exactly one send span. */
    function expectSingleSend(observed: readonly ReadableSpan[], expected: number) {
      expect(observed).toHaveLength(expected);
    }

    /** The exporter loses no spans during the successful run. */
    function expectNoSpanLoss(observed: number, expected: number) {
      expect(observed).toBe(expected);
    }

    test(
      "distinguish committed cancellation from a failed or interrupted Effect",

      /** Telemetry distinguishes committed cancellation from failure or interruption. */
      function distinguishCommittedCancellation() {
        return fixture(
          /** Cancel after approval and verify the journal, prompt count, and trace outcomes. */
          async function verifyCancellationTrace(service) {
            const { exporter, spans } = collector();

            const result = await deliver(service, "approved", exporter, 1, "cancel");

            expectRecordedCancellation(result, {
              progress: {
                _tag: "cancelled",
              },
              prompts: 0,
              last: "ExecutionCancelled",
            });

            verifyTrace(spans, "cancelled");

            expectCancelledFinalStep(spans.at(-2)?.attributes["tessera.outcome"], "cancelled");
          },
          "complete",
        );
      },
      60000,
    );

    /** The run reaches cancellation without prompts, and the journal records cancellation last. */
    function expectRecordedCancellation(observed: unknown, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    /** The last child span reports cancellation rather than failure or interruption. */
    function expectCancelledFinalStep(observed: unknown, expected: string) {
      expect(observed).toBe(expected);
    }

    test(
      "retain a denied start without exporting a trace or starting work",

      /** A denied start leaves an audit record without prompts, journal events, or spans. */
      function auditDeniedStart() {
        return fixture(
          /** Attempt a denied start and verify the failure, audit, and absence of work. */
          async function verifyDeniedStart(service) {
            await migrateDatabase();

            const input = launch(repository(service.options.directory, "approved"));

            const host = await operatorClient(service.options);

            const { exporter, spans } = collector();

            const result = await database().runPromise(
              Effect.scoped(
                Effect.gen(
                  /** Run the denied start with sampling disabled and capture its failure. */
                  function* captureStartDenial() {
                    const diagnostics = yield* openDiagnostics({
                      exporter,
                      key,
                      sampleRate: 0,
                    });

                    const start = startGuided(denyGuidedStart(host), input);

                    return yield* Effect.result(
                      diagnostics.run(
                        input.command,
                        /** Wrap the denied launch in a diagnostic start step. */
                        function observeDeniedStart(step) {
                          return step("start", start);
                        },
                      ),
                    );
                  },
                ),
              ),
            );

            expectStartDenial(result, {
              _tag: "Failure",
              failure: {
                reason: "Denied",
              },
            });

            const proof = await database().runPromise(receipts);

            expectAuditedDenial(proof, {
              audit: [
                {
                  event: "start",
                  result: "denied",
                },
              ],
              last: undefined,
            });

            expectServiceCount(service.prompts(), 0);

            expectNoDeniedSpans(spans, []);

            /** A denied start records an audit event without opening a journal. */
            function expectAuditedDenial(observed: typeof proof, expected: typeof proof) {
              expect(observed.audit).toEqual(expected.audit);
              expect(observed.last).toBe(expected.last);
            }
          },
        );
      },
      60000,
    );

    /** The launch reports denial as its failure reason. */
    function expectStartDenial(observed: unknown, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    /** The exporter captures no spans for the unsampled denied start. */
    function expectNoDeniedSpans(observed: readonly ReadableSpan[], expected: readonly []) {
      expect(observed).toEqual(expected);
    }

    test(
      "commit the approval and success with sampling disabled",

      /** Approval and success persist without sampled spans, while metrics count the run. */
      function commitWithoutSampling() {
        return fixture(
          /** Run approved work without sampling and verify persistence, metrics, and absent spans. */
          async function verifyUnsampledSuccess(service) {
            const { exporter, spans } = collector();

            const result = await deliver(service, "approved", exporter, 0);

            expectUnsampledSuccess(result, {
              progress: {
                _tag: "succeeded",
              },
              prompts: 1,
              last: "ExecutionSucceeded",
            });

            expectCompletedRunCount(
              result.metrics,
              expect.objectContaining({
                operation: "run",
                outcome: "completed",
                count: 1,
              }),
            );

            expectNoUnsampledSpans(spans, []);
          },
          "complete",
        );
      },
      60000,
    );

    /** Without sampling, the run succeeds after one prompt and the journal records success last. */
    function expectUnsampledSuccess(observed: unknown, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    /** Metrics count exactly one completed run despite disabled sampling. */
    function expectCompletedRunCount(observed: unknown, expected: unknown) {
      expect(observed).toContainEqual(expected);
    }

    /** The exporter captures no spans with sampling disabled. */
    function expectNoUnsampledSpans(observed: readonly ReadableSpan[], expected: readonly []) {
      expect(observed).toEqual(expected);
    }

    test(
      "commit the approval and success throughout an exporter outage",

      /** Approval and success persist despite span losses and export failures. */
      function preserveSuccessDuringOutage() {
        return fixture(
          /** Fail every export and verify execution success and delivery failure counts. */
          async function simulateExporterOutage(service) {
            const broken: SpanExporter = {
              /** Report an offline error through the completion callback for every export. */
              export(_, done) {
                done({
                  code: 1,
                  error: Error("offline"),
                });
              },

              /** Complete exporter shutdown without performing any cleanup. */
              async shutdown() {},
            };

            const result = await deliver(service, "approved", broken, 1);

            const expectedOutageIsolation = {
              run: {
                progress: {
                  _tag: "succeeded",
                },
                prompts: 1,
                last: "ExecutionSucceeded",
              },
              minimumLost: 1,
              minimumFailures: 0,
            };

            expectOutageIsolation(result, expectedOutageIsolation);

            /** Export failures affect delivery counters without failing the run. */
            function expectOutageIsolation(
              observed: typeof result,
              expected: typeof expectedOutageIsolation,
            ) {
              expect(observed).toMatchObject(expected.run);
              expect(observed.delivery.lostSpans).toBeGreaterThan(expected.minimumLost);
              expect(observed.delivery.exportFailures).toBeGreaterThan(expected.minimumFailures);
            }
          },
          "complete",
        );
      },
      60000,
    );
  },
);
