import { DBOS } from "@dbos-inc/dbos-sdk";

/** The workflow supplies its next ticket or stops at the current durable boundary. */
export type NextStep<Ticket> =
  /** Stop the run and leave resumption to the caller. */
  | undefined
  /** Continue with another step, immediately or after a durable sleep. */
  | {
      /** Input of the next step, chosen by the decision. */
      ticket: Ticket;
      /** Finite milliseconds to sleep first. Omit it to skip the sleep; zero still calls it. */
      delay?: number;
    };

/**
 * Build a next step that continues immediately with this ticket.
 * @param ticket Ticket that the next step starts from.
 * @returns A next step holding only the ticket, with no delay key.
 */
export function continueWith<Ticket>(ticket: Ticket) {
  return {
    ticket,
  };
}

/**
 * Run one step under its persisted name without a DBOS retry after a failure.
 * @param step Work to run, unless recovery already holds its recorded result.
 * @returns A promise for the recorded result. It rejects with the step's failure.
 */
function runStepWithoutRetry<Result>(step: () => Promise<Result>) {
  return DBOS.runStep(step, {
    // DBOS checks a recorded step against this name, so renaming it breaks recovery of older runs.
    name: "advance",
    retriesAllowed: false,
  });
}

/**
 * Tell a requested sleep, even one of zero milliseconds, from an omitted one.
 * @param delay Delay chosen by the decision.
 * @returns True unless the decision omitted the delay.
 */
function requestsSleep(
  delay:
    /** Finite milliseconds to sleep, including zero. */
    | number
    /** The next step starts without a sleep. */
    | undefined,
): delay is number {
  return delay !== undefined;
}

/**
 * Run one ticket per durable step inside a DBOS workflow until a decision stops the run.
 * @param initial Ticket that starts the first step.
 * @param executeStep Advances one ticket. DBOS persists its result and never retries a failure.
 * Recovery runs it again if the process stopped before DBOS recorded the result.
 * @param decideNextStep Compares the step's own ticket with its result to stop, continue or wait.
 * It runs again during recovery, so it must be deterministic and free of side effects.
 * @returns A promise that resolves when a decision stops the run. It rejects with the first
 * failure of a step, a decision or a durable sleep, and starts no further step.
 */
export async function runWorkflow<Ticket, Result>(
  initial: Ticket,
  executeStep: (ticket: Ticket) => Promise<Result>,
  decideNextStep: (current: Ticket, result: Result) => NextStep<Ticket>,
) {
  let ticket = initial;

  for (;;) {
    // The loop replaces its ticket later, so bind this step's callback and decision to the current one.
    const current = ticket;

    /** Execute the step with the ticket that started it. */
    function executeCurrentTicket() {
      return executeStep(current);
    }

    // Recovery belongs to the domain journal; a DBOS retry could repeat an external action.
    const result = await runStepWithoutRetry(executeCurrentTicket);

    // Decide outside the step: recovery returns a recorded result without calling the callback.
    const next = decideNextStep(current, result);
    if (!next) {
      return;
    }

    // Even a zero-length sleep reserves a DBOS function ID. Skipping it would shift
    // the IDs of later steps and break recovery of runs that already recorded them.
    const { delay } = next;
    if (requestsSleep(delay)) {
      await DBOS.sleep(delay);
    }

    ticket = next.ticket;
  }
}
