import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { RunKey, Snapshot } from "./events/progress.ts";
import type { ProgressSource } from "./events/subscription.ts";
import { auditRead } from "./state/postgres-commands.ts";
import { progressHead, progressPage } from "./state/postgres-progress.ts";

type Caller = { readonly actorId: string; readonly projectId: string };
type Grant = (view?: Snapshot) => boolean;
const unavailable = { _tag: "Unavailable" } as const;

function verify(grant: Grant, view?: Snapshot): "allow" | "forbidden" | "unavailable" {
  try {
    return grant(view) === true ? "allow" : "forbidden";
  } catch {
    return "unavailable";
  }
}

const checkAccess = Effect.fn(function* (
  caller: Caller,
  run: RunKey,
  grant: Grant,
  view?: Snapshot,
  audit?: "open" | number,
) {
  const target = typeof audit === "number" ? `${run.runId}:${audit}` : run.runId;
  let reason = verify(grant, view);

  if (reason === "allow" && audit !== undefined) {
    yield* auditRead(caller, "progress", target, reason).pipe(Effect.mapError(() => unavailable));

    // The audit write may have waited on a lock after the original grant.
    reason = verify(grant, view);
  }

  if (reason === "allow") return;

  yield* auditRead(caller, "progress", target, reason).pipe(Effect.mapError(() => unavailable));

  return yield* Effect.fail(reason === "forbidden" ? ({ _tag: "Denied" } as const) : unavailable);
});

/** Bind a subscriber to the authenticated session and the same database as its command handlers. */
export function progressSource(
  sql: SqlClient.SqlClient,
  caller: Caller,
  run: RunKey,
  grant: Grant,
): ProgressSource {
  const provide = Effect.provideService(SqlClient.SqlClient, sql);

  const check: ProgressSource["check"] = (view, audit) =>
    provide(checkAccess(caller, run, grant, view, audit));

  const head = Effect.fn(function* (previous?: Snapshot) {
    const view = yield* provide(progressHead(run, previous)).pipe(
      Effect.mapError(() => unavailable),
    );
    if (view) return view;

    // Disclosing absence also requires a current, audited run grant.
    yield* check(undefined, "open");

    return yield* Effect.fail({ _tag: "Missing" } as const);
  });

  return {
    check,
    head,
    page: (after, through) =>
      provide(progressPage(run, after, through)).pipe(Effect.mapError(() => unavailable)),
  };
}
