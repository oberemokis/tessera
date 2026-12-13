import assert from "node:assert/strict";
import { Effect } from "effect";

export function checkQuery<E, R>(query: Effect.Effect<readonly { value: number }[], E, R>) {
  return query.pipe(
    Effect.map((rows) => {
      assert.equal(rows[0]?.value, 1, "PostgreSQL returned an unexpected result");
      return rows[0].value;
    }),
    Effect.withSpan("stack-check.sql"),
    Effect.timeout("10 seconds"),
  );
}

function startDeadline() {
  // DBOS may retry persistence indefinitely; this CLI must also bound shutdown.
  return setTimeout(() => {
    console.error("Stack check exceeded its 60-second deadline; terminating the check process.");
    process.exit(1);
  }, 60_000);
}

async function runPhases(phases: readonly (() => Promise<void>)[]) {
  const failures: unknown[] = [];

  for (const phase of phases) {
    try {
      await phase();
    } catch (error) {
      failures.push(error);
    }
  }

  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "Multiple stack check failures");
}

export async function runStackCheck({
  check,
  shutdown,
  dispose,
}: {
  check: () => Promise<void>;
  shutdown: () => Promise<void>;
  dispose: () => Promise<void>;
}): Promise<void> {
  const deadline = startDeadline();

  try {
    // Stop DBOS before releasing the runtime used by its steps.
    await runPhases([check, shutdown, dispose]);
  } finally {
    clearTimeout(deadline);
  }
}
