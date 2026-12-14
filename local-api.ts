import { createHash } from "node:crypto";
import { Effect, Layer, Schema as S, Struct } from "effect";
import { SqlClient } from "effect/sql";
import type { Artifact, Failure, Selection } from "./api/operations.ts";
import { Control, Decision, Operations, Plan, Start } from "./api/operations.ts";
import { Blocked, type Key, LaunchInput, type Run, type Ticket } from "./core/guided.ts";
import type { RunKey, Snapshot } from "./events/progress.ts";
import { snapshot, subscribe } from "./events/subscription.ts";
import {
  actGuided,
  type GuidedHost,
  readGuided,
  reconcileCancellation,
  startGuided,
} from "./guided.ts";
import { progressSource } from "./local-progress.ts";
import { permitted } from "./orchestration/guided.ts";
import { decodeAuthority } from "./policies/approval.ts";
import { scopeFor } from "./state/guided-journal.ts";
import { disclosure, loadGuided, RecordedDenial } from "./state/postgres-guided.ts";
import { readArtifact } from "./state/postgres-artifacts.ts";
import {
  auditCommandGrant,
  auditRead,
  denyCommand,
  type Previous,
  submitOnce,
} from "./state/postgres-commands.ts";
import { bindStartAccess, checkStartAccess } from "./state/postgres.ts";
import { managedSlot } from "./workspace/allocation.ts";

const Command = S.Union([Start, Decision, Control]);
const decodeCommand = S.decodeUnknownEffect(Command, { onExcessProperty: "error" });

type Command = typeof Command.Type;
type Resource =
  | { operation: "command"; input: Command }
  | { operation: "progress"; input: RunKey }
  | { operation: "plan" | "status"; input: Key }
  | { operation: "artifact"; input: typeof Artifact.Type }
  | { operation: "configuration"; input: typeof Selection.Type };

/** Trusted bindings for one credential. Check live grants even for an identical retry. */
export type ClientSession = {
  readonly actorId: string;
  readonly projectId: string;
  readonly guided: GuidedHost;
  readonly allow: (resource: Resource) => boolean;
  /** Resolve trusted launch settings for this task, or undefined for an unknown selection. */
  readonly prepare: (input: typeof Selection.Type) => Effect.Effect<unknown>;
};

const denied = { _tag: "Denied" } as const;
const missing = { _tag: "Missing" } as const;
const unavailable = { _tag: "Unavailable" } as const;

function sameCaller(session: ClientSession, caller: { actorId: string; projectId: string }) {
  return caller.actorId === session.actorId && caller.projectId === session.projectId;
}

function bindAuthority(session: ClientSession, command: Command): GuidedHost["authority"] {
  return Effect.fn(function* (scope, event) {
    const input = yield* session.guided.authority(scope, event);
    const facts = yield* decodeAuthority(input).pipe(Effect.option);

    // Refuse the operation before mismatched facts can supply an audit identity.
    if (
      facts._tag === "None" ||
      !sameCaller(session, facts.value.caller) ||
      !canSubmit(session, command)
    )
      return yield* new Blocked({ reason: "Denied" });

    return facts.value;
  });
}

function bindHost(
  session: ClientSession,
  input: Command,
  snapshot?: Run["definition"]["snapshot"],
): GuidedHost {
  const authorize = bindStartAccess(session, session.guided.authorize);

  return {
    ...session.guided,
    authorize: Effect.fn(function* (command) {
      const access = yield* authorize(command);

      if (access.reason !== "allow") return access;
      if (!canSubmit(session, input)) return { ...access, reason: "grant" };

      if (snapshot && !permitted(snapshot, session.guided.policy(), 0))
        return { ...access, reason: "profile" };

      return access;
    }),
    authority: bindAuthority(session, input),
  };
}

function allowed(session: ClientSession, resource: Resource) {
  return resource.input.projectId === session.projectId && session.allow(resource) === true;
}

const Settings = S.Struct({
  ...Struct.omit(LaunchInput.fields, ["command"]),
  approverId: Plan.fields.approverId,
});
const decodeSettings = S.decodeUnknownEffect(Settings, { onExcessProperty: "error" });

const settings = Effect.fn(function* (session: ClientSession, selection: typeof Selection.Type) {
  const input = yield* session.prepare(selection);
  if (input === undefined) return yield* Effect.fail(missing);

  const result = yield* decodeSettings(input).pipe(Effect.mapError(() => unavailable));

  if (selection.profile !== undefined && result.snapshot.name !== selection.profile)
    return yield* Effect.fail(missing);

  return result;
});

function publicSettings(snapshot: Run["definition"]["snapshot"]) {
  return {
    profile: snapshot.name,
    orchestrator: snapshot.profile.orchestrator,
    checks: snapshot.values["evaluation.checks"],
    responseLength: snapshot.values["output.responseLength"],
  };
}

const configuration = Effect.fn(function* (session: ClientSession, input: typeof Selection.Type) {
  const { snapshot } = yield* settings(session, input);

  return publicSettings(snapshot);
});

function status({ ticket, progress, definition }: Run) {
  const ownerId = definition.command.actorId;
  const evidence = progress._tag === "succeeded" ? { ownerId, digest: progress.evidence } : null;

  return { ticket, phase: progress._tag, evidence };
}

function workspace({ external, command }: Run["definition"]) {
  if (external) return { ownership: "external", id: external.identity } as const;

  return { ownership: "managed", id: managedSlot(command.executionId) } as const;
}

function plan({ ticket, definition, progress }: Run): typeof Plan.Type {
  const { snapshot, command, plan, base, approverId, expiresAt, inputEvidence } = definition;

  return {
    ticket,
    taskId: command.taskId,
    plan,
    base,
    approverId,
    expiresAt,
    ...publicSettings(snapshot),
    contextVersion: ticket.digest,
    workspace: workspace(definition),
    inputEvidence: inputEvidence ? { ownerId: command.actorId, digest: inputEvidence } : null,
    pendingDecision: progress._tag === "waiting" ? "accept-plan" : null,
  };
}

function readFailure(error: { _tag: string; reason?: unknown }): Failure {
  if (error._tag === "EvidenceUnavailable") return missing;
  if (error._tag !== "GuidedBlocked") return unavailable;
  if (error.reason === "Denied") return denied;

  return error.reason === "Stale" || error.reason === "Invalid" ? missing : unavailable;
}

type Query = Exclude<Resource, { operation: "command" | "progress" }>;

function readTarget({ input }: Query) {
  if ("taskId" in input) return input.taskId;
  if ("ownerId" in input) return `${input.ownerId}:${input.digest}`;

  return `${input.runId}:${input.executionId}`;
}

function readReason(query: Query, failure: Failure) {
  if (failure._tag === "Denied") return "forbidden";

  // An absent artifact and a hidden one must remain indistinguishable.
  if (failure._tag === "Missing" && query.operation !== "artifact") return "allow";

  return "unavailable";
}

function canRead(session: ClientSession, query: Query) {
  if (!allowed(session, query)) return false;

  if (query.operation === "plan" || query.operation === "status")
    return session.guided.allow(query.input, "read") === true;

  return true;
}

function canFollow(session: ClientSession, run: RunKey, view?: Snapshot) {
  if (!allowed(session, { operation: "progress", input: run })) return false;
  if (!view) return true;

  // A run-wide position must not reveal that a hidden execution advanced.
  return view.executions.every(({ executionId }) =>
    canRead(session, { operation: "status", input: { ...run, executionId } }),
  );
}

const guardedRead = Effect.fn(function* <A>(
  session: ClientSession,
  query: Query,
  load: Effect.Effect<A, Failure, SqlClient.SqlClient>,
) {
  if (!allowed(session, query)) return yield* Effect.fail(denied);

  const result = yield* Effect.result(load);
  if (!canRead(session, query)) return yield* Effect.fail(denied);

  return yield* Effect.fromResult(result);
});

const read = Effect.fn(function* <A>(
  session: ClientSession,
  query: Query,
  load: Effect.Effect<A, Failure, SqlClient.SqlClient>,
) {
  const result = yield* Effect.result(guardedRead(session, query, load));
  const reason = result._tag === "Success" ? "allow" : readReason(query, result.failure);

  // The host may also deny a read. Record its outcome before releasing any data.
  yield* auditRead(session, query.operation, readTarget(query), reason).pipe(
    Effect.mapError(() => unavailable),
  );

  return yield* Effect.fromResult(result);
});

const inspect = Effect.fn(function* (
  session: ClientSession,
  operation: "plan" | "status",
  input: Key,
) {
  const load = readGuided(session.guided, input).pipe(Effect.mapError(readFailure));

  return yield* read(session, { operation, input }, load);
});

const artifact = Effect.fn(function* (session: ClientSession, input: typeof Artifact.Type) {
  const load = readArtifact(session, input).pipe(Effect.mapError(readFailure));

  return yield* read(session, { operation: "artifact", input }, load);
});

function commandFailure(error: { _tag: string }): Failure {
  return error._tag === "Missing" ? missing : unavailable;
}

function actionOf(input: Command) {
  return "action" in input ? input.action : "start";
}

function canSubmit(session: ClientSession, input: Command) {
  return (
    sameCaller(session, input) &&
    allowed(session, { operation: "command", input }) &&
    session.guided.allow(input, actionOf(input)) === true
  );
}

function refuse(session: ClientSession, input: Command, reason: string) {
  return denyCommand(session, input.requestId, actionOf(input), reason);
}

const authorize = Effect.fn(function* (
  session: ClientSession,
  input: Command,
  purpose: "preflight" | "journalConflict" = "preflight",
) {
  if (!canSubmit(session, input)) return yield* refuse(session, input, "forbidden");
  if ("action" in input) return true;

  return yield* checkStartAccess(
    Struct.omit(input, ["profile"]),
    bindHost(session, input).authorize,
    purpose,
  );
});

function identifies(run: Run, ticket: Ticket) {
  const { projectId, runId, executionId, digest, cursor } = run.ticket;

  return (
    projectId === ticket.projectId &&
    runId === ticket.runId &&
    executionId === ticket.executionId &&
    digest === ticket.digest &&
    cursor >= ticket.cursor
  );
}

function isConflict(error: Blocked) {
  return error.reason === "Stale" || error.reason === "Invalid";
}

const visibleRun = Effect.fn(function* (session: ClientSession, input: Command, ticket?: Ticket) {
  const run = yield* loadGuided(input).pipe(
    Effect.catchTag("GuidedBlocked", (error) =>
      isConflict(error) ? Effect.succeed(undefined) : Effect.fail(error),
    ),
  );

  // Without a trusted plan we cannot establish the caller's right to see a conflict.
  if (!run) return yield* refuse(session, input, "forbidden");
  if (ticket && !identifies(run, ticket)) return yield* refuse(session, input, "mismatch");

  const action = actionOf(input);
  const { scope, reason } = yield* disclosure(run, action, bindAuthority(session, input));
  if (reason) return yield* denyCommand(session, input.requestId, action, reason, scope);

  if (!(yield* authorize(session, input))) return false;

  if (action === "start" && !permitted(run.definition.snapshot, session.guided.policy(), 0))
    return yield* refuse(session, input, "forbidden");

  return { scope, operationId: run.start.operationId };
});

const canReplay = Effect.fn(function* (
  session: ClientSession,
  submitted: Command,
  prior: Previous,
) {
  const decoded = yield* decodeCommand(prior.command).pipe(Effect.option);
  if (decoded._tag === "None") return yield* refuse(session, submitted, "invalid");

  const input = decoded.value;

  // A journal-only start has no plan. Its start permission protects the key.
  if (prior.source === "journal" && !prior.guided) {
    if (!(yield* authorize(session, submitted))) return false;

    return yield* authorize(session, input, "journalConflict");
  }

  if (!(yield* authorize(session, input))) return false;

  const ticket = prior.source === "client" ? prior.ticket : undefined;
  const visible = yield* visibleRun(session, input, ticket);
  if (!visible) return false;

  const conflict = prior.source === "journal" || !prior.identical;
  if (!conflict && prior.denied) return yield* refuse(session, input, "revoked");

  // A changed payload can name a different task whose grant expired during lookup.
  if (conflict && !(yield* authorize(session, submitted))) return false;

  yield* auditCommandGrant(
    input,
    actionOf(input),
    visible.scope,
    visible.operationId,
    conflict ? "conflict" : "replay",
  );

  return true;
});

const applyAction = Effect.fn(function* (
  host: GuidedHost,
  input: typeof Decision.Type | typeof Control.Type,
) {
  const { projectId, runId, executionId, digest, expectedVersion: cursor, action } = input;
  const ticket = { projectId, runId, executionId, digest, cursor };
  const run = yield* actGuided(host, ticket, action);

  // The approval ledger uses the launch key. Record this command before its receipt commits.
  const scope = yield* scopeFor(run);
  yield* auditCommandGrant(input, action, scope, run.start.operationId);

  return run;
});

function startConflict(error: Effect.Error<ReturnType<typeof startGuided>>) {
  if (error._tag === "GuidedBlocked") return isConflict(error);

  return (
    error._tag === "VersionConflict" ||
    error._tag === "ExecutionConflict" ||
    error._tag === "RequestConflict"
  );
}

const launchRun = Effect.fn(function* (host: GuidedHost, launch: typeof LaunchInput.Type) {
  const result = yield* Effect.result(startGuided(host, launch));

  // A conflict can follow a lock wait that outlived the grant preceding the savepoint.
  if (result._tag === "Failure" && startConflict(result.failure)) {
    const allowed = yield* checkStartAccess(launch.command, host.authorize, "preflight");
    if (!allowed) return yield* new RecordedDenial();
  }

  return yield* Effect.fromResult(result);
});

const execute = Effect.fn(function* (session: ClientSession, input: Command) {
  if ("action" in input) return yield* applyAction(bindHost(session, input), input);

  const command = Struct.omit(input, ["profile"]);
  const selection = Struct.pick(input, ["projectId", "taskId", "profile"]);
  const resolved = yield* Effect.result(settings(session, selection));
  if (!(yield* authorize(session, input))) return yield* new RecordedDenial();

  const launch = yield* Effect.fromResult(resolved);
  const host = bindHost(session, input, launch.snapshot);

  return yield* launchRun(host, { command, ...launch });
});

function identity(input: Command) {
  // The v1 commands are flat. Reordered JSON properties identify the same request.
  const bytes = JSON.stringify(input, Object.keys(input).sort());
  return createHash("sha256").update(bytes).digest("hex");
}

const versionConflict = { conflict: "version" } as const;

const discloseConflict = Effect.fn(function* (session: ClientSession, input: Command) {
  // A start was already audited before the journal savepoint.
  if (!("action" in input)) return versionConflict;

  const visible = yield* visibleRun(session, input);
  if (!visible) return undefined;

  yield* auditCommandGrant(input, input.action, visible.scope, visible.operationId, "conflict");

  return versionConflict;
});

const declined = Effect.fn(function* (session: ClientSession, input: Command, error: Blocked) {
  if (isConflict(error)) return yield* discloseConflict(session, input);

  if (error.reason !== "Denied") return yield* error;

  // A transient denial leaves the request key available after access is restored.
  if (!(error instanceof RecordedDenial)) {
    yield* refuse(session, input, "forbidden");

    return undefined;
  }

  if (!error.ticket) return undefined;

  // The approval audit uses the start key. Bind a later revocation to its own command too.
  if ("action" in input) yield* refuse(session, input, "revoked");

  return { ticket: error.ticket, denied: true };
});

function transition(session: ClientSession, input: Command) {
  return execute(session, input).pipe(
    Effect.map((run) => ({ ticket: run.ticket, denied: false })),
    // The failed transition has rolled back. Return conflicts as data so the outer audit commits.
    Effect.catchTag(["VersionConflict", "ExecutionConflict"], () =>
      Effect.succeed(versionConflict),
    ),
    Effect.catchTag("RequestConflict", () => Effect.succeed({ conflict: "request" } as const)),
    Effect.catchTag("GuidedBlocked", (error) => declined(session, input, error)),
  );
}

const submit = Effect.fn(function* (session: ClientSession, input: Command) {
  // Reject a forged key before it can even contend for another principal's lock.
  if (!sameCaller(session, input)) {
    yield* refuse(session, input, "identity").pipe(Effect.mapError(commandFailure));

    return yield* Effect.fail(denied);
  }

  const ticket = yield* submitOnce(input, identity(input), {
    authorize: authorize(session, input),
    replay: (prior) => canReplay(session, input, prior),
    execute: transition(session, input),
  }).pipe(Effect.mapError(commandFailure));

  if (!ticket) return yield* Effect.fail(denied);
  if ("conflict" in ticket)
    return yield* Effect.fail({ _tag: "Conflict", reason: ticket.conflict } as const);

  if ("action" in input && input.action === "cancel")
    yield* reconcileCancellation(session.guided, ticket).pipe(Effect.mapError(commandFailure));

  return { requestId: input.requestId, ticket };
});

/** Bind the client-facing operations to the migrated journal and the host's guided workflow. */
export function localOperations(session: ClientSession) {
  return Layer.effect(
    Operations,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const provide = Effect.provideService(SqlClient.SqlClient, sql);
      const command = (input: Command) => provide(submit(session, input));
      const progress = (run: RunKey) =>
        progressSource(sql, session, run, (view) => canFollow(session, run, view));

      return Operations.of({
        start: command,
        decide: command,
        snapshot: (run) => snapshot(progress(run)),
        events: (run, id) => subscribe(progress(run), id),
        control: command,
        status: (key) => provide(inspect(session, "status", key).pipe(Effect.map(status))),
        plan: (key) => provide(inspect(session, "plan", key).pipe(Effect.map(plan))),
        configuration: (input) =>
          provide(
            read(session, { operation: "configuration", input }, configuration(session, input)),
          ),
        artifact: (input) => provide(artifact(session, input)),
      });
    }),
  );
}
