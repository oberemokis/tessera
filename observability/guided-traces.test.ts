import { randomBytes } from "node:crypto";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace";
import { Effect, Redacted, Schedule } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import type { Run, Ticket } from "../core/guided.ts";
import { actGuided, readGuided, startGuided, stepGuided, type GuidedHost } from "../guided.ts";
import { client, completedSession, launch, repository } from "../guided-fixture.ts";
import { migrateOperations } from "../runtime/operations.ts";
import { fixture } from "../runtime/service-fixture.ts";
import { migrate } from "../state/migrations.ts";
import { postgresSuite } from "../state/postgres-fixture.ts";
import { migrateGuided } from "../state/postgres-guided.ts";
import { openDiagnostics, type Step } from "./diagnostics.ts";
import { collector, publicFields } from "./trace-fixture.ts";

const key = Redacted.make(randomBytes(32));

const advance = Effect.fn(function* (host: GuidedHost, current: Run) {
  if (current.progress._tag === "observe") yield* completedSession(host, current);

  yield* stepGuided(host, current.ticket);

  return yield* readGuided(host, current.ticket);
});

function settle(host: GuidedHost, ticket: Ticket, step: Step) {
  const tick = Effect.gen(function* () {
    const current = yield* readGuided(host, ticket);

    return yield* step(current, advance(host, current));
  });

  return tick.pipe(
    Effect.repeat({
      while: (run) => !["succeeded", "failed", "cancelled"].includes(run.progress._tag),
      times: 35,
      schedule: Schedule.spaced(100),
    }),
  );
}

type Scenario = {
  host: GuidedHost;
  approver: GuidedHost;
  base: string;
  action: "advance" | "cancel";
};

function denyStart(host: GuidedHost): GuidedHost {
  return {
    ...host,
    authorize: ({ actorId, projectId, taskId }) =>
      Effect.succeed({ actorId, projectId, target: taskId, policy: "v1", reason: "grant" }),
  };
}

function execute(scenario: Scenario, exporter: SpanExporter, sampleRate: number) {
  const { host, approver, base, action } = scenario;
  const input = launch(base);

  const perform = Effect.fn(function* (step: Step) {
    const first = yield* step("start", startGuided(host, input));
    const ready = yield* step(first, actGuided(approver, first.ticket, "approve"));

    if (action === "cancel") return yield* step(ready, actGuided(host, ready.ticket, "cancel"));

    return yield* settle(host, ready.ticket, step);
  });

  return Effect.scoped(
    Effect.gen(function* () {
      const diagnostics = yield* openDiagnostics({ exporter, key, sampleRate });
      const run = yield* diagnostics.run(input.command, perform);

      return { run, snapshot: diagnostics.snapshot };
    }),
  );
}

const receipts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const audit = yield* sql`select distinct event, result from tessera_audit`;
  const events = yield* sql<{ tag: string }>`select event->>'_tag' as tag
 from tessera_journal order by sequence`;

  return { audit, last: events.at(-1)?.tag };
});

function verifyTrace(spans: ReadableSpan[], outcome: "failed" | "completed" | "cancelled") {
  const root = spans.at(-1);
  expect(root?.name).toBe("tessera.run");
  expect(root?.attributes["tessera.outcome"]).toBe(outcome);
  expect(root?.parentSpanContext).toBeUndefined();
  expect(spans[0]?.name).toBe("tessera.start");

  for (const child of spans.slice(0, -1)) {
    expect(child.spanContext().traceId).toBe(root?.spanContext().traceId);
    expect(child.parentSpanContext?.spanId).toBe(root?.spanContext().spanId);

    for (const field of ["project", "task", "run", "execution"]) {
      const key = `tessera.${field}`;

      expect(child.attributes[key]).toMatch(/^[a-f0-9]{64}$/u);
      expect(child.attributes[key]).toBe(root?.attributes[key]);
    }
  }

  expect(JSON.stringify(spans.map(publicFields))).not.toMatch(
    /ACTOR-|PROJECT-|TASK-|EXEC-one|RUN-guided|Keep the fixture|ses_|\.tessera/u,
  );
}

function verifyRetry(spans: ReadableSpan[]) {
  const sends = spans.filter((span) => span.attributes["tessera.phase"] === "send");
  expect(sends.map((span) => span.attributes["tessera.attempt"])).toEqual([1, 2]);
  expect(spans.filter((span) => span.attributes["tessera.outcome"] === "retry")).toHaveLength(1);

  const sessions = sends.map((span) => span.attributes["tessera.session"]);
  expect(sessions.every((id) => typeof id === "string" && /^[a-f0-9]{64}$/u.test(id))).toBe(true);
  expect(new Set(sessions).size).toBe(2);

  const workspaces = sends.map((span) => span.attributes["tessera.workspace"]);
  expect(workspaces[0]).toMatch(/^[a-f0-9]{64}$/u);
  expect(workspaces[1]).toBe(workspaces[0]);
}

type Service = Parameters<Parameters<typeof fixture>[0]>[0];

postgresSuite("guided telemetry", ({ database }) => {
  async function migrateDatabase() {
    await database().runPromise(migrate);
    await database().runPromise(migrateOperations);
    await database().runPromise(migrateGuided);
  }

  async function deliver(
    service: Service,
    contents: string,
    exporter: SpanExporter,
    sampleRate: number,
    action: "advance" | "cancel" = "advance",
  ) {
    await migrateDatabase();

    const { options } = service;
    const base = repository(options.directory, contents);
    const host = await client(options);
    const approver = await client(options, true);

    const { run, snapshot } = await database().runPromise(
      execute({ host, approver, base, action }, exporter, sampleRate),
    );
    const proof = await database().runPromise(receipts);

    expect(proof.audit).toEqual(
      expect.arrayContaining([
        { event: "start", result: "allowed" },
        { event: "request", result: "pending" },
        { event: "approve", result: "consumed" },
      ]),
    );

    return {
      progress: run.progress,
      prompts: service.prompts(),
      last: proof.last,
      ...snapshot(),
    };
  }

  test(
    "link both real attempts and their distinct sessions to one workspace",
    () =>
      fixture(async (service) => {
        const { exporter, spans } = collector();
        const result = await deliver(service, "needs correction", exporter, 1);

        expect(result).toMatchObject({
          progress: { _tag: "failed", reason: "exhausted" },
          prompts: 2,
          last: "ExecutionFailed",
        });

        verifyTrace(spans, "failed");
        verifyRetry(spans);
      }, "complete"),
    60000,
  );

  test(
    "report successful work for the approved execution",
    () =>
      fixture(async (service) => {
        const { exporter, spans } = collector();
        const result = await deliver(service, "approved", exporter, 1);

        expect(result).toMatchObject({
          progress: { _tag: "succeeded" },
          prompts: 1,
          last: "ExecutionSucceeded",
        });

        verifyTrace(spans, "completed");
        expect(spans.filter((span) => span.attributes["tessera.phase"] === "send")).toHaveLength(1);
        expect(result.delivery.lostSpans).toBe(0);
      }, "complete"),
    60000,
  );

  test(
    "distinguish committed cancellation from a failed or interrupted Effect",
    () =>
      fixture(async (service) => {
        const { exporter, spans } = collector();
        const result = await deliver(service, "approved", exporter, 1, "cancel");

        expect(result).toMatchObject({
          progress: { _tag: "cancelled" },
          prompts: 0,
          last: "ExecutionCancelled",
        });

        verifyTrace(spans, "cancelled");
        expect(spans.at(-2)?.attributes["tessera.outcome"]).toBe("cancelled");
      }, "complete"),
    60000,
  );

  test(
    "retain a denied start without exporting a trace or starting work",
    () =>
      fixture(async (service) => {
        await migrateDatabase();

        const input = launch(repository(service.options.directory, "approved"));
        const host = await client(service.options);
        const { exporter, spans } = collector();

        const result = await database().runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const diagnostics = yield* openDiagnostics({ exporter, key, sampleRate: 0 });
              const start = startGuided(denyStart(host), input);

              return yield* Effect.result(
                diagnostics.run(input.command, (step) => step("start", start)),
              );
            }),
          ),
        );

        expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "Denied" } });

        const proof = await database().runPromise(receipts);
        expect(proof.audit).toEqual([{ event: "start", result: "denied" }]);
        expect(proof.last).toBeUndefined();
        expect(service.prompts()).toBe(0);
        expect(spans).toEqual([]);
      }),
    60000,
  );

  test(
    "commit the approval and success with sampling disabled",
    () =>
      fixture(async (service) => {
        const { exporter, spans } = collector();
        const result = await deliver(service, "approved", exporter, 0);

        expect(result).toMatchObject({
          progress: { _tag: "succeeded" },
          prompts: 1,
          last: "ExecutionSucceeded",
        });
        expect(result.metrics).toContainEqual(
          expect.objectContaining({ operation: "run", outcome: "completed", count: 1 }),
        );
        expect(spans).toEqual([]);
      }, "complete"),
    60000,
  );

  test(
    "commit the approval and success throughout an exporter outage",
    () =>
      fixture(async (service) => {
        const broken: SpanExporter = {
          export(_, done) {
            done({ code: 1, error: Error("offline") });
          },
          async shutdown() {},
        };
        const result = await deliver(service, "approved", broken, 1);

        expect(result).toMatchObject({
          progress: { _tag: "succeeded" },
          prompts: 1,
          last: "ExecutionSucceeded",
        });
        expect(result.delivery.lostSpans).toBeGreaterThan(1);
        expect(result.delivery.exportFailures).toBeGreaterThan(0);
      }, "complete"),
    60000,
  );
});
