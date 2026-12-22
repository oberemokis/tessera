import assert from "node:assert/strict";
import { Effect } from "effect";

/** One row of the connection probe, before the value has been checked. */
type Probe = {
  /** The integer returned by the first column of the query. */
  value: number;
};

/** A completed phase may reject, but the next cleanup phase must still run. */
type Phase = () => Promise<void>;

/** Resources owned by a single stack check, listed in release order. */
type StackCheck = {
  /** Verify the workflow, its query result and its exported span. */
  check: Phase;
  /** Stop the durable worker before disposing its SQL runtime. */
  shutdown: Phase;
  /** Release the remaining connections and telemetry resources. */
  dispose: Phase;
};

/** Fail on an absent row or any value other than the query's expected sentinel. */
function expectSentinel(
  observed:
    /** A returned PostgreSQL row carries the selected integer. */
    | Probe
    /** No row was returned for the probe. */
    | undefined,
  expected: number,
): asserts observed is Probe {
  assert.equal(observed?.value, expected, "PostgreSQL returned an unexpected result");
}

/** Forward the validated number to the workflow without reissuing the query. */
function checkedValue(rows: readonly Probe[]) {
  const row = rows[0];

  expectSentinel(row, 1);

  return row.value;
}

/** Run the probe once, with a ten-second timeout around the entire traced query. */
export function checkQuery<E, R>(query: Effect.Effect<readonly Probe[], E, R>) {
  return query.pipe(
    Effect.map(checkedValue),
    Effect.withSpan("stack-check.sql"),
    Effect.timeout("10 seconds"),
  );
}

/** Bound the lifetime of a CLI even if DBOS is still retrying shutdown. */
function terminateCheck() {
  console.error("Stack check exceeded its 60-second deadline; terminating the check process.");

  process.exit(1);
}

/** Preserve a single failure by identity and multiple failures in execution order. */
function reportFailures(failures: readonly unknown[]) {
  if (failures.length === 1) {
    throw failures[0];
  }

  if (failures.length > 1) {
    throw new AggregateError(failures, "Multiple stack check failures");
  }
}

/** Attempt all phases before surfacing a failure, even when the probe fails. */
async function runPhases(phases: readonly Phase[]) {
  const failures: unknown[] = [];

  for (const phase of phases) {
    try {
      await phase();
    } catch (error) {
      failures.push(error);
    }
  }

  reportFailures(failures);
}

/** Bound the probe and its cleanup together, clearing the deadline on every exit. */
export async function runStackCheck({ check, shutdown, dispose }: StackCheck): Promise<void> {
  const deadline = setTimeout(terminateCheck, 60_000);

  try {
    // Stop DBOS before releasing the runtime used by its steps.
    await runPhases([check, shutdown, dispose]);
  } finally {
    clearTimeout(deadline);
  }
}
