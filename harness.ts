import { continueWith, type NextStep, runWorkflow } from "./workflow.ts";
import { jsonDigest } from "./digest.ts";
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
  /** Supply a rule that decides access by harness key and action. */
  allow: (
    key: HarnessKey,
    action:
      /** Request permission to inspect a harness run and its status. */
      | "read"
      /** Request permission to bind a harness plan to an existing execution. */
      | "start"
      /** Request permission to advance the harness by one step. */
      | "advance"
      /** Request permission to stop the harness and its children. */
      | "cancel",
  ) => boolean;

  /** Supply a rule deciding whether current policy admits a harness plan. */
  admit: (plan: HarnessPlan) => boolean;

  /** Supply a nonblank evaluator version for the harness registration fingerprint. */
  evaluatorVersion: string;

  /** Supply a pure evaluator that accepts evaluation input and returns any value. */
  evaluate: (input: Evaluation) => unknown;

  /** Supply optional runtime settings, required for plans containing agent stages. */
  service?: Options;
};

const strict = {
  onExcessProperty: "error",
} as const;

const denied = new HarnessBlocked({
  reason: "Denied",
});

const invalid = new HarnessBlocked({
  reason: "Invalid",
});

const uncertain = new HarnessBlocked({
  reason: "Uncertain",
});

/** Return a hexadecimal SHA-256 fingerprint of the evaluator version and optional service identity. */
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

  return jsonDigest([evaluatorVersion, endpoint]);
}

/** Bind one validated harness to an existing execution. Replays reuse the exact plan. */
export const startHarness = Effect.fn(function* (host: HarnessHost, input: unknown) {
  const plan = yield* S.decodeUnknownEffect(HarnessPlan, strict)(input);
  if (!host.allow(plan, "start")) {
    return yield* denied;
  }

  /** The route fails validation or the evaluator version is blank. */
  function routeInvalidOrVersionBlank() {
    return !validRoute(plan) || !host.evaluatorVersion.trim();
  }

  if (routeInvalidOrVersionBlank()) {
    return yield* invalid;
  }

  /** Return whether the stage calls for an agent. */
  function isAgentStage(stage: NonNullable<typeof plan.stages>[number]) {
    return stage._tag === "agent";
  }

  /** The plan includes an agent stage but the host lacks service settings. */
  function hasAgentStageWithoutService() {
    return !host.service && plan.stages.some(isAgentStage);
  }

  if (hasAgentStageWithoutService()) {
    return yield* invalid;
  }

  if (!host.admit(plan)) {
    return yield* denied;
  }

  return yield* beginHarness(plan, registration(host));
});

/** Resolve status, immutable child identities, allocation and checked outputs from one snapshot. */
export const readHarness = Effect.fn(function* (host: HarnessHost, input: unknown) {
  const key = yield* S.decodeUnknownEffect(HarnessKey)(input);
  if (!host.allow(key, "read")) {
    return yield* denied;
  }

  const run = yield* loadHarness(key);

  return {
    ...run,
    ...projectHarness(run),
  };
});

/** Stop the tree. A pending external effect keeps its reservation until reconciled. */
export const cancelHarness = Effect.fn(function* (host: HarnessHost, input: unknown) {
  const ticket = yield* S.decodeUnknownEffect(HarnessTicket, strict)(input);

  /** Return whether the host permits cancellation for this ticket. */
  const allow = () => host.allow(ticket, "cancel");
  if (!allow()) {
    return yield* denied;
  }

  const run = yield* writeHarness(
    ticket,
    {
      type: "cancel",
    },
    /** Recheck cancellation permission and allow or deny the write. */
    function decideCancellationAccess() {
      return allow() ? "allow" : "deny";
    },
  );

  return run.ticket;
});

/** Revoked plan admission stops work; it does not revoke the driver's authority to clean up. */
function authority(host: HarnessHost, run: HarnessRun) {
  /** The host denies advancement or its registration differs from the stored registration. */
  function advanceDeniedOrRegistrationDiffers() {
    return !host.allow(run.ticket, "advance") || registration(host) !== run.registration;
  }

  if (advanceDeniedOrRegistrationDiffers()) {
    return "deny";
  }

  if (run.progress.stop !== null) {
    return "allow";
  }

  return host.admit(run.plan) ? "allow" : "stop";
}

/** Bind harness writes to a host, default ticket, and SQL client. */
function writer(host: HarnessHost, ticket: HarnessTicket, sql: SqlClient.SqlClient) {
  return (
    /** Write a move using the original ticket unless the caller supplies another. */
    function saveHarnessMove(move: Move, current = ticket) {
      /** Preserve harness blocks and report all other write failures as uncertain. */
      function classifyMoveFailure(error: unknown) {
        return error instanceof HarnessBlocked ? error : uncertain;
      }

      return writeHarness(
        current,
        move,
        /** Allow, stop, or deny work according to the current run's authority. */
        function decideMoveAuthority(run) {
          return authority(host, run);
        },
      ).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(classifyMoveFailure));
    }
  );
}

/** Record submission and permit dispatch only when the latest attempt awaits observation. */
function permit(save: ReturnType<typeof writer>) {
  // The committed attempt and adapter submission must either both advance or neither.

  /** Return whether the latest attempt is observing, defaulting to false when absent. */
  function isLatestAttemptObserving(run: HarnessRun) {
    return run.progress.attempts.at(-1)?._tag === "observe";
  }

  /** Report an unknown runtime outcome when saving the submission fails. */
  function reportUnknownSubmissionOutcome() {
    return new RuntimeFailure({
      reason: "UnknownOutcome",
    });
  }

  return save({
    type: "submitted",
  }).pipe(Effect.map(isLatestAttemptObserving), Effect.mapError(reportUnknownSubmissionOutcome));
}

/** Evaluate pending checks or advance agents, rejecting agent work without service settings. */
const execute = Effect.fn(function* (host: HarnessHost, run: HarnessRun, sql: SqlClient.SqlClient) {
  const { pending } = projectHarness(run);
  if (!pending) {
    return run;
  }

  const save = writer(host, run.ticket, sql);

  if (pending._tag === "check") {
    const move = yield* evaluateCheck(run, pending, host.evaluate);

    return yield* save(move);
  }

  const service = host.service;
  if (!service) {
    return yield* invalid;
  }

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
  if (!host.allow(ticket, "advance")) {
    return yield* denied;
  }

  const sql = yield* SqlClient.SqlClient;
  if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
    return yield* uncertain;
  }

  const run = yield* writeHarness(
    ticket,
    {
      type: "tick",
    },
    /** Determine whether to allow, stop, or deny advancement of the stored run. */
    function decideTickAuthority(state) {
      return authority(host, state);
    },
  );
  if (run.ticket.cursor !== ticket.cursor) {
    return run;
  }

  return yield* execute(host, run, sql);
});

/** Drive a single durable move from an explicit caller or a new observation. */
export const stepHarness = Effect.fn(function* (host: HarnessHost, input: unknown) {
  return (yield* advance(host, input)).ticket;
});

/** Failures for which another caller may already have advanced the same cursor. */
type AdvanceFailure =
  /** A conflicting harness move may have won the race. */
  | (HarnessBlocked & {
      /** Only conflicts or uncertain completion justify checking for a winner. */
      readonly reason:
        /** Another transaction changed the cursor. */
        | "Stale"
        /** The move's result could not be established. */
        | "Uncertain";
    })
  /** A runtime request may have raced a change to the operation or its grant. */
  | (RuntimeFailure & {
      /** Only an ambiguous submission or changed authorization permits reconciliation. */
      readonly reason:
        /** The provider did not confirm delivery. */
        | "UnknownOutcome"
        /** A competing command may have invalidated the grant. */
        | "Denied";
    });

/** Recognize stale or uncertain harness blocks, runtime denials, and unknown runtime outcomes. */
function mayHaveAdvanced(error: unknown): error is AdvanceFailure {
  // A probe can see a running prompt after an operator has re-armed its interrupt.
  if (error instanceof HarnessBlocked) {
    return error.reason === "Stale" || error.reason === "Uncertain";
  }

  return (
    error instanceof RuntimeFailure &&
    (error.reason === "UnknownOutcome" || error.reason === "Denied")
  );
}

/** Follow a committed winner, never rerun the losing effect at the same cursor. */
const followWinner = Effect.fn(function* (
  host: HarnessHost,
  attempt: HarnessTicket,
  error: AdvanceFailure,
) {
  if (!host.allow(attempt, "advance")) {
    return yield* denied;
  }

  const run = yield* loadHarness(attempt);

  /** The stored digest differs or the stored cursor hasn't passed the attempted cursor. */
  function lacksNewerMatchingTicket() {
    return run.ticket.digest !== attempt.digest || run.ticket.cursor <= attempt.cursor;
  }

  if (lacksNewerMatchingTicket()) {
    return yield* error;
  }

  if (registration(host) !== run.registration) {
    return yield* denied;
  }

  return run;
});

/** Advance or follow concurrent progress, flagging unchanged attempts that observe or drain. */
const turn = Effect.fn(function* (host: HarnessHost, current: HarnessTicket) {
  /** Follow a newer matching run without repeating the attempted work. */
  function followCommittedAdvance(error: Parameters<typeof followWinner>[2]) {
    return followWinner(host, current, error);
  }

  const run = yield* advance(host, current).pipe(
    Effect.catchIf(mayHaveAdvanced, followCommittedAdvance),
  );

  const { ticket } = run;

  const phase = projectHarness(run).pending?._tag;

  /** An unchanged cursor needs another poll only while work or cancellation is outstanding. */
  function waitingForRuntime() {
    return ticket.cursor === current.cursor && (phase === "observe" || phase === "draining");
  }

  const waiting = waitingForRuntime();

  return {
    ticket,
    waiting,
  };
});

/** A persisted advance result, including whether observation needs another wake. */
type HarnessTurn = {
  /** The committed attempt after advancing or following the concurrent winner. */
  ticket: HarnessTicket;
  /** True while an unchanged attempt is observing or draining. */
  waiting: boolean;
};

/** Wake a pending observation or drain after one durable second. */
function waitForObservation(ticket: HarnessTicket) {
  return {
    ticket,
    delay: 1000,
  };
}

/** A pending observation must wake even when nobody advances the cursor externally. */
function decideNextStep(current: HarnessTicket, next: HarnessTurn): NextStep<HarnessTicket> {
  // A cursor check first would leave an expiring child asleep forever.
  if (next.waiting) {
    return waitForObservation(next.ticket);
  }

  if (next.ticket.cursor === current.cursor) {
    return undefined;
  }

  return continueWith(next.ticket);
}

/** Register before DBOS.launch. A running prompt needs a durable wake even without notifications. */
export function registerHarness(
  host: HarnessHost,
  perform: (step: ReturnType<typeof turn>) => Promise<HarnessTurn>,
) {
  /** Keep private harness failures out of the durable DBOS history. */
  async function executeStep(ticket: HarnessTicket) {
    try {
      return await perform(turn(host, ticket));
    } catch {
      throw Error("Harness step blocked; reconcile the durable attempt");
    }
  }

  /** Resume this registration with the original step payload and cursor policy. */
  async function run(initial: HarnessTicket) {
    return runWorkflow(initial, executeStep, decideNextStep);
  }

  return DBOS.registerWorkflow(run, {
    name: "tessera-harness-v1",
  });
}
