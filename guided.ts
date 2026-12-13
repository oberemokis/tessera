import { createHash } from "node:crypto";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { Effect, Option, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import {
  Blocked,
  Key,
  type Launch,
  stopping,
  LaunchInput,
  Ticket,
  type Run,
  type Work,
} from "./core/guided.ts";
import {
  advanceRuntime,
  canSubmit,
  GuidedWriter,
  permitted,
  targetFor,
} from "./orchestration/guided.ts";
import { review, testPlan } from "./orchestration/guided-review.ts";
import type { Policy } from "./orchestration/preflight.ts";
import { openCode, type Options } from "./runtime/opencode.ts";
import { RuntimeFailure } from "./runtime/runtime.ts";
import {
  beginGuided,
  claimGuided,
  controlGuided,
  finishGuidedReview,
  loadGuided,
  recheckGuided,
  saveGuided,
  type Authority,
} from "./state/postgres-guided.ts";
import { allocate, withCheckout, type Lease, type Project } from "./workspace/allocation.ts";
import { checkpoint } from "./workspace/checkpoint.ts";

const Control = S.Literals(["approve", "reject", "cancel", "pause", "resume"]);
type Action = "read" | "start" | "advance" | typeof Control.Type;

/** Trusted host bindings. Re-resolve the actor and policy for every command and step. */
export type GuidedHost = {
  project: Project;
  allow: (key: Key, action: Action) => boolean;
  policy: () => Policy;
  authorize: Parameters<typeof beginGuided>[1];
  authority: Authority;
  service: Omit<Options, "directory" | "workspace">;
  test: (plan: ReturnType<typeof testPlan>) => Promise<unknown>;
};

const denied = new Blocked({ reason: "Denied" });
const uncertain = new Blocked({ reason: "Uncertain" });
const drift = new Blocked({ reason: "Drift" });
const unknownOutcome = new RuntimeFailure({ reason: "UnknownOutcome" });
const strict = { onExcessProperty: "error" } as const;

function registration({ project, service }: GuidedHost) {
  const { root, common, device, inode } = project;
  const { baseUrl, model } = service;
  const identity = [
    root,
    common,
    String(device),
    String(inode),
    baseUrl,
    model.providerID,
    model.id,
  ];

  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

const access = Effect.fn(function* (host: GuidedHost, input: unknown, action: Action) {
  const key = yield* S.decodeUnknownEffect(Key)(input);
  if (host.allow(key, action) !== true) return yield* denied;

  return key;
});

/** Resolve the guided plan once. A duplicate request must match the original snapshot. */
export const startGuided = Effect.fn(function* (host: GuidedHost, input: unknown) {
  const launch = yield* S.decodeUnknownEffect(LaunchInput, strict)(input);
  yield* access(host, launch.command, "start");
  if (!permitted(launch.snapshot, host.policy(), 0)) return yield* denied;

  return yield* beginGuided(
    { ...launch, registration: registration(host) },
    host.authorize,
    host.authority,
  );
});

/** Load a committed cursor without reselecting a profile or relying on a chat session. */
export const readGuided = Effect.fn(function* (host: GuidedHost, input: unknown) {
  const key = yield* access(host, input, "read");

  return yield* loadGuided(key);
});

/** Apply an authenticated operator or approver action only at its expected cursor. */
export const actGuided = Effect.fn(function* (
  host: GuidedHost,
  input: unknown,
  action: typeof Control.Type,
) {
  yield* S.decodeUnknownEffect(Control)(action);
  const ticket = yield* S.decodeUnknownEffect(Ticket, strict)(input);
  yield* access(host, ticket, action);

  return yield* controlGuided(ticket, action, host.authority);
});

function request({ command, base }: Launch) {
  const { taskId, executionId } = command;

  return { taskId, executionId, base, setup: [], ownership: "managed", dirty: "reject" } as const;
}

const provision = Effect.fn(function* (host: GuidedHost, run: Run, grant: Work["grant"]) {
  const pending = yield* saveGuided(run.ticket, { _tag: "allocating", grant });
  const { path, identity, generation } = yield* allocate(host.project, request(run.definition), {});

  return yield* saveGuided(pending.ticket, {
    _tag: "open",
    grant,
    attempt: 1,
    lease: { path, identity, generation },
  });
});

function archive(project: Project, lease: Lease) {
  return checkpoint(project, lease, { nextStage: "test", approved: [], artifacts: [] });
}

const currentPolicy = Effect.fn(function* (host: GuidedHost, run: Run) {
  const { ticket, progress, definition } = run;
  if (stopping(progress)) {
    yield* access(host, ticket, "cancel");

    return host.policy();
  }

  // Persist any revocation even when the current policy also blocks the step.
  yield* recheckGuided(run, host.authority);

  const policy = host.policy();
  const used = "attempt" in progress ? progress.attempt - 1 : 0;
  if (!permitted(definition.snapshot, policy, used)) return yield* denied;

  return policy;
});

const verify = Effect.fn(function* (
  host: GuidedHost,
  run: Run,
  work: Extract<Work, { _tag: "verify" }>,
  lease: Lease,
) {
  if ((yield* archive(host.project, lease)) !== work.revision) return yield* drift;

  const target = yield* targetFor(run, work);
  const pending = yield* saveGuided(run.ticket, { ...work, _tag: "checking" });
  const observations = yield* Effect.tryPromise({
    try: () => host.test(testPlan(run, work, target)),
    catch: () => uncertain,
  });

  // A check may not publish a verdict on files it modified.
  if ((yield* archive(host.project, lease)) !== work.revision) return yield* drift;

  const report = yield* Effect.try({
    try: () => review(run, work, target, observations),
    catch: () => new Blocked({ reason: "Evidence" }),
  });

  return yield* finishGuidedReview(pending.ticket, report, host.authority, () =>
    permitted(run.definition.snapshot, host.policy(), work.attempt - 1),
  );
});

function store(sql: SqlClient.SqlClient) {
  return GuidedWriter.of({
    read: (ticket) =>
      loadGuided(ticket).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(() => uncertain),
      ),
    save: (ticket, progress) =>
      saveGuided(ticket, progress).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(() => uncertain),
      ),
  });
}

function submissionGuard(host: GuidedHost, run: Run, sql: SqlClient.SqlClient) {
  return Effect.gen(function* () {
    const { ticket, progress, definition } = run;
    if (progress._tag !== "send" || definition.registration !== registration(host)) return false;
    if (host.allow(ticket, "advance") !== true) return false;

    return yield* claimGuided(ticket, host.authority, () => {
      const policy = host.policy();

      return (
        permitted(definition.snapshot, policy, progress.attempt - 1) &&
        canSubmit(policy.capabilities)
      );
    });
  }).pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.mapError(() => unknownOutcome),
  );
}

type RuntimeWork = Parameters<typeof advanceRuntime>[1];

const runSession = Effect.fn(function* (
  host: GuidedHost,
  run: Run,
  work: RuntimeWork,
  lease: Lease,
  policy: Policy,
) {
  yield* withCheckout(host.project, lease, "active", async () => undefined);

  const sql = yield* SqlClient.SqlClient;
  const options = { ...host.service, directory: lease.path, workspace: lease.identity };
  const layer = openCode(options, submissionGuard(host, run, sql));

  return yield* advanceRuntime(run, work, policy.capabilities).pipe(
    Effect.provideService(GuidedWriter, store(sql)),
    Effect.provide(layer),
  );
});

const advanceWork = Effect.fn(function* (host: GuidedHost, run: Run, work: Work, policy: Policy) {
  const lease: Lease = {
    ...work.lease,
    request: request(run.definition),
    ownership: "managed",
    environment: {},
  };

  switch (work._tag) {
    case "checking":
      return yield* uncertain;
    case "capture": {
      const revision = yield* archive(host.project, lease);

      return yield* saveGuided(run.ticket, { ...work, _tag: "verify", revision });
    }
    case "verify":
      return yield* verify(host, run, work, lease);
    default:
      return yield* runSession(host, run, work, lease, policy);
  }
});

/** Execute at most one committed intent. Replayed steps first discover any newer cursor. */
export const stepGuided = Effect.fn(function* (host: GuidedHost, input: unknown) {
  const sql = yield* SqlClient.SqlClient;
  if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) return yield* uncertain;

  const ticket = yield* S.decodeUnknownEffect(Ticket, strict)(input);
  const key = yield* access(host, ticket, "advance");
  const run = yield* loadGuided(key);
  if (run.ticket.digest !== ticket.digest || run.ticket.cursor < ticket.cursor) return yield* drift;
  if (run.ticket.cursor !== ticket.cursor) return run.ticket;

  const { progress, definition } = run;
  if (!("grant" in progress) || progress._tag === "paused") return ticket;
  if (progress._tag === "allocating") return yield* uncertain;
  if (definition.registration !== registration(host)) return yield* drift;

  const policy = yield* currentPolicy(host, run);
  const next =
    progress._tag === "ready"
      ? yield* provision(host, run, progress.grant)
      : yield* advanceWork(host, run, progress, policy);

  return next.ticket;
});

/** Register before DBOS.launch. One invocation drains available work to the next wait. */
export function registerGuided(
  host: GuidedHost,
  execute: (step: ReturnType<typeof stepGuided>) => Promise<Ticket>,
) {
  async function step(ticket: Ticket) {
    try {
      return await execute(stepGuided(host, ticket));
    } catch {
      // DBOS persists failures; never include connection details or provider payloads.
      throw Error("Guided step blocked; reconcile the committed cursor");
    }
  }

  return DBOS.registerWorkflow(
    async (initial: Ticket) => {
      let ticket = initial;

      for (;;) {
        const current = ticket;
        const next = await DBOS.runStep(() => step(current), {
          name: "advance",
          retriesAllowed: false,
        });
        if (next.cursor === current.cursor) return;

        ticket = next;
      }
    },
    { name: "tessera-guided-v1" },
  );
}
