import { createHash } from "node:crypto";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { Effect, Option, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { projectHarness } from "./core/composition.ts";
import {
  HarnessBlocked,
  HarnessKey,
  HarnessPlan,
  HarnessTicket,
  type Evaluation,
  type HarnessRun,
} from "./core/harness.ts";
import type { Move } from "./core/harness-moves.ts";
import { advanceAgent, evaluateCheck } from "./orchestration/harness.ts";
import { openCode, type Options } from "./runtime/opencode.ts";
import { RuntimeFailure } from "./runtime/runtime.ts";
import { beginHarness, loadHarness, writeHarness } from "./state/postgres-harness.ts";
import { validRoute } from "./workflows/harness.ts";

/** Trusted caller access, current plan policy and versioned, pure evaluators. */
export type HarnessHost = {
  allow: (key: HarnessKey, action: "read" | "start" | "advance" | "cancel") => boolean;
  admit: (plan: HarnessPlan) => boolean;
  evaluatorVersion: string;
  evaluate: (input: Evaluation) => unknown;
  service?: Options;
};

const strict = { onExcessProperty: "error" } as const;
const denied = new HarnessBlocked({ reason: "Denied" });
const invalid = new HarnessBlocked({ reason: "Invalid" });
const uncertain = new HarnessBlocked({ reason: "Uncertain" });

function registration(host: HarnessHost) {
  const { service, evaluatorVersion } = host;
  const endpoint = service
    ? [
        service.baseUrl,
        service.directory,
        service.workspace,
        service.model.providerID,
        service.model.id,
      ]
    : null;

  return createHash("sha256")
    .update(JSON.stringify([evaluatorVersion, endpoint]))
    .digest("hex");
}

/** Bind one validated harness to an existing execution. Replays reuse the exact plan. */
export const startHarness = Effect.fn(function* (host: HarnessHost, input: unknown) {
  const plan = yield* S.decodeUnknownEffect(HarnessPlan, strict)(input);
  if (!host.allow(plan, "start")) return yield* denied;
  if (!validRoute(plan) || !host.evaluatorVersion.trim()) return yield* invalid;
  if (!host.service && plan.stages.some((stage) => stage._tag === "agent")) return yield* invalid;
  if (!host.admit(plan)) return yield* denied;

  return yield* beginHarness(plan, registration(host));
});

/** Resolve status, immutable child identities, allocation and checked outputs from one snapshot. */
export const readHarness = Effect.fn(function* (host: HarnessHost, input: unknown) {
  const key = yield* S.decodeUnknownEffect(HarnessKey)(input);
  if (!host.allow(key, "read")) return yield* denied;

  const run = yield* loadHarness(key);

  return { ...run, ...projectHarness(run) };
});

/** Stop the tree. A pending external effect keeps its reservation until reconciled. */
export const cancelHarness = Effect.fn(function* (host: HarnessHost, input: unknown) {
  const ticket = yield* S.decodeUnknownEffect(HarnessTicket, strict)(input);
  const allow = () => host.allow(ticket, "cancel");
  if (!allow()) return yield* denied;

  const run = yield* writeHarness(ticket, { type: "cancel" }, () => (allow() ? "allow" : "deny"));

  return run.ticket;
});

/** Revoked plan admission stops work; it does not revoke the driver's authority to clean up. */
function authority(host: HarnessHost, run: HarnessRun) {
  if (!host.allow(run.ticket, "advance") || registration(host) !== run.registration) return "deny";

  if (run.progress.stop !== null) return "allow";

  return host.admit(run.plan) ? "allow" : "stop";
}

function writer(host: HarnessHost, ticket: HarnessTicket, sql: SqlClient.SqlClient) {
  return (move: Move, current = ticket) =>
    writeHarness(current, move, (run) => authority(host, run)).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError((error) => (error instanceof HarnessBlocked ? error : uncertain)),
    );
}

function permit(save: ReturnType<typeof writer>) {
  // The committed attempt and adapter submission must either both advance or neither.
  return save({ type: "submitted" }).pipe(
    Effect.map((run) => run.progress.attempts.at(-1)?._tag === "observe"),
    Effect.mapError(() => new RuntimeFailure({ reason: "UnknownOutcome" })),
  );
}

const execute = Effect.fn(function* (host: HarnessHost, run: HarnessRun, sql: SqlClient.SqlClient) {
  const { pending } = projectHarness(run);
  if (!pending) return run;

  const save = writer(host, run.ticket, sql);
  if (pending._tag === "check") {
    const move = yield* evaluateCheck(run, pending, host.evaluate);

    return yield* save(move);
  }

  const service = host.service;
  if (!service) return yield* invalid;

  const runtime = openCode(service, permit(save));
  const result = yield* advanceAgent(run, pending, service.workspace, save, host.evaluate).pipe(
    Effect.provide(runtime),
  );

  // The dispatch guard can advance the cursor before the service replies.
  return result ?? (yield* loadHarness(run.ticket));
});

/** Replay first catches up with the stored cursor instead of executing stale work. */
const advance = Effect.fn(function* (host: HarnessHost, input: unknown) {
  const ticket = yield* S.decodeUnknownEffect(HarnessTicket, strict)(input);
  if (!host.allow(ticket, "advance")) return yield* denied;

  const sql = yield* SqlClient.SqlClient;
  if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) return yield* uncertain;

  const run = yield* writeHarness(ticket, { type: "tick" }, (state) => authority(host, state));
  if (run.ticket.cursor !== ticket.cursor) return run;

  return yield* execute(host, run, sql);
});

/** Drive a single durable move from an explicit caller or a new observation. */
export const stepHarness = Effect.fn(function* (host: HarnessHost, input: unknown) {
  return (yield* advance(host, input)).ticket;
});

function mayHaveAdvanced(error: unknown): error is HarnessBlocked | RuntimeFailure {
  // A probe can see a running prompt after an operator has re-armed its interrupt.
  if (error instanceof HarnessBlocked)
    return error.reason === "Stale" || error.reason === "Uncertain";

  return (
    error instanceof RuntimeFailure &&
    (error.reason === "UnknownOutcome" || error.reason === "Denied")
  );
}

/** Follow a committed winner, never rerun the losing effect at the same cursor. */
const followWinner = Effect.fn(function* (
  host: HarnessHost,
  attempt: HarnessTicket,
  error: HarnessBlocked | RuntimeFailure,
) {
  if (!host.allow(attempt, "advance")) return yield* denied;

  const run = yield* loadHarness(attempt);
  if (run.ticket.digest !== attempt.digest || run.ticket.cursor <= attempt.cursor)
    return yield* error;
  if (registration(host) !== run.registration) return yield* denied;

  return run;
});

const turn = Effect.fn(function* (host: HarnessHost, current: HarnessTicket) {
  const run = yield* advance(host, current).pipe(
    Effect.catchIf(mayHaveAdvanced, (error) => followWinner(host, current, error)),
  );
  const { ticket } = run;
  const phase = projectHarness(run).pending?._tag;
  const waiting = ticket.cursor === current.cursor && (phase === "observe" || phase === "draining");

  return { ticket, waiting };
});

/** Register before DBOS.launch. A running prompt needs a durable wake even without notifications. */
export function registerHarness(
  host: HarnessHost,
  perform: (step: ReturnType<typeof turn>) => Promise<{ ticket: HarnessTicket; waiting: boolean }>,
) {
  async function step(ticket: HarnessTicket) {
    try {
      return await perform(turn(host, ticket));
    } catch {
      throw Error("Harness step blocked; reconcile the durable attempt");
    }
  }

  return DBOS.registerWorkflow(
    async (initial: HarnessTicket) => {
      let ticket = initial;

      for (;;) {
        const current = ticket;
        const next = await DBOS.runStep(() => step(current), {
          name: "advance",
          retriesAllowed: false,
        });

        if (next.waiting) await DBOS.sleep(1000);
        else if (next.ticket.cursor === current.cursor) return;

        ticket = next.ticket;
      }
    },
    { name: "tessera-harness-v1" },
  );
}
