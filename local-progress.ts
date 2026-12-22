import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { RunKey, Snapshot } from "./events/progress.ts";
import type { ProgressSource } from "./events/subscription.ts";
import { auditRead } from "./state/postgres-commands.ts";
import { progressHead, progressPage } from "./state/postgres-progress.ts";

/** Callers supply the actor and project identifiers for progress reads. */
type Caller = {
  /** Callers supply a string identifying the actor requesting run progress. */
  readonly actorId: string;
  /** Callers supply a string identifying the project for progress reads. */
  readonly projectId: string;
};

/** Callers supply a permission function that accepts an optional snapshot and returns a boolean. */
type Grant = (view?: Snapshot) => boolean;

/** Share a single failure value across policy, audit and journal outages. */
const unavailable = unavailableProgress();

/** Hide internal failure details from the subscription client. */
function unavailableProgress() {
  return {
    _tag: "Unavailable",
  } as const;
}

/** Normalize failed audit and journal reads without exposing the underlying failure. */
function readFailure() {
  return unavailable;
}

/** Report a verified refusal separately from a failed verification. */
function deniedProgress() {
  return {
    _tag: "Denied",
  } as const;
}

/** A missing run can only be reported after a successful access check. */
function missingRun() {
  return {
    _tag: "Missing",
  } as const;
}

/** Grant access only for true, deny other values, and report exceptions as unavailable. */
function verify(
  grant: Grant,
  view?: Snapshot,
):
  /** The caller may read progress when the permission function returns true. */
  | "allow"
  /** The caller receives a denial when the permission function returns anything other than true. */
  | "forbidden"
  /** The verifier cannot determine access because the permission function throws. */
  | "unavailable" {
  try {
    return grant(view) === true ? "allow" : "forbidden";
  } catch {
    return "unavailable";
  }
}

/** Recheck audited grants, record denied reads, and report audit or verification errors as unavailable. */
const checkAccess = Effect.fn(function* (
  caller: Caller,
  run: RunKey,
  grant: Grant,
  view?: Snapshot,
  audit?:
    /** Callers request a run-level audit when opening progress access. */
    | "open"
    /** Callers supply a sequence number to audit a specific run position. */
    | number,
) {
  const target = typeof audit === "number" ? `${run.runId}:${audit}` : run.runId;

  let reason = verify(grant, view);

  /** The policy grants access and the caller requests an audit. */
  function hasGrantAndAuditRequest() {
    return reason === "allow" && audit !== undefined;
  }

  if (hasGrantAndAuditRequest()) {
    yield* auditRead(caller, "progress", target, reason).pipe(Effect.mapError(readFailure));

    // The audit write may have waited on a lock after the original grant.
    reason = verify(grant, view);
  }

  if (reason === "allow") {
    return;
  }

  yield* auditRead(caller, "progress", target, reason).pipe(Effect.mapError(readFailure));

  return yield* Effect.fail(reason === "forbidden" ? deniedProgress() : unavailable);
});

/** Bind a subscriber to the authenticated session and the same database as its command handlers. */
export function progressSource(
  sql: SqlClient.SqlClient,
  caller: Caller,
  run: RunKey,
  grant: Grant,
): ProgressSource {
  const provide = Effect.provideService(SqlClient.SqlClient, sql);

  /** Verify the caller's run access using the session database and optional audit request. */
  const check: ProgressSource["check"] = (view, audit) =>
    provide(checkAccess(caller, run, grant, view, audit));

  /** Return the latest snapshot or verify and audit access before reporting a missing run. */
  const head = Effect.fn(function* (previous?: Snapshot) {
    const view = yield* provide(progressHead(run, previous)).pipe(Effect.mapError(readFailure));
    if (view) {
      return view;
    }

    // Disclosing absence also requires a current, audited run grant.
    yield* check(undefined, "open");

    return yield* Effect.fail(missingRun());
  });

  /** Read only the requested sequence interval under the session database binding. */
  function page(after: number, through: number) {
    return provide(progressPage(run, after, through)).pipe(Effect.mapError(readFailure));
  }

  return {
    check,
    head,
    page,
  };
}
