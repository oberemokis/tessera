import assert from "node:assert/strict";
import { Effect, Schedule } from "effect";
import { SqlClient } from "effect/sql";
import type { Options } from "./opencode.ts";

/** Name each protected request by its purpose, so a trace never holds a session or workspace ID. */
const operations = [
  ["read service", /^GET \/api\/info$/u],
  ["read location", /^GET \/api\/location$/u],
  ["list models", /^GET \/api\/model$/u],
  ["create session", /^POST \/api\/session$/u],
  ["list children", /^GET \/api\/session$/u],
  ["list activity", /^GET \/api\/session\/active$/u],
  ["read session", /^GET \/api\/session\/[^/]+$/u],
  ["read history", /^GET \/api\/session\/[^/]+\/message$/u],
  ["send prompt", /^POST \/api\/session\/[^/]+\/prompt$/u],
  ["list inbox", /^GET \/api\/session\/[^/]+\/inbox$/u],
  ["cancel marker", /^DELETE \/api\/session\/[^/]+\/inbox\/[^/]+$/u],
  ["read context", /^GET \/api\/experimental\/session\/[^/]+\/context\/raw$/u],
  ["list permissions", /^GET \/api\/session\/[^/]+\/permission$/u],
  ["reply to permission", /^POST \/api\/session\/[^/]+\/permission\/[^/]+\/reply$/u],
  ["list saved permissions", /^GET \/api\/permission\/saved$/u],
  ["read agent", /^GET \/api\/agent\/[^/]+$/u],
  ["list sources", /^GET \/api\/mcp$/u],
  ["read catalog", /^GET \/api\/mcp\/resource$/u],
  ["interrupt session", /^POST \/api\/session\/[^/]+\/interrupt$/u],
  ["read command", /^GET \/api\/shell\/[^/]+$/u],
  ["list jobs", /^GET \/api\/experimental\/job$/u],
  ["cancel job", /^POST \/api\/experimental\/job\/[^/]+\/cancel$/u],
] as const;

/** One protected request the adapters can make. */
export type Operation = (typeof operations)[number][0];

/** End access as soon as the service answers the selected request. */
export type Boundary = {
  /** Select the request whose reply ends access. */
  readonly on: Operation;

  /** Skip earlier occurrences until this request has been made. */
  readonly after?: Operation;

  /** Wait for the history page that has no continuation. */
  readonly last?: true;
};

/** Record what one call released and requested once its access had ended. */
export type Crossing = {
  /** Name the outcome of the call that lost access midway. */
  readonly outcome: string;

  /** List requests made after access ended. */
  readonly later: readonly Operation[];

  /** Name the outcome of the same call repeated without access. */
  readonly retry: string;

  /** List requests made by the repeated call. */
  readonly retried: readonly Operation[];
};

/** The only acceptable crossing: a typed denial and no further requests. */
const refused: Crossing = {
  outcome: "Denied",
  later: [],
  retry: "Denied",
  retried: [],
};

/** Require a refused crossing and name its boundary when it differs. */
export function expectCrossing(boundary: Boundary, observed: Crossing) {
  assert.deepEqual(
    {
      ...boundary,
      ...observed,
    },
    {
      ...boundary,
      ...refused,
    },
  );
}

/** Repeat the checks on the connection that is already open. */
export function keepConnection() {
  return Promise.resolve();
}

/** Answer one kind of request with the given data and forward every other reply unchanged. */
export function replaceReply(send: typeof fetch, replaced: Operation, data: unknown) {
  /** Send every request, then change only the selected reply. */
  const transport: typeof fetch = async (...args) => {
    const operation = operationOf(...args);

    const response = await send(...args);
    if (operation !== replaced) {
      return response;
    }

    return Response.json({
      data,
    });
  };

  return transport;
}

/** Find the known operation for a method and path, if there is one. */
function describeRequest(line: string) {
  /** Match the method and path of this request. */
  function describesRequest([, pattern]: (typeof operations)[number]) {
    return pattern.test(line);
  }

  return operations.find(describesRequest);
}

/** Refuse a request the trace cannot name instead of leaving it out of the count. */
function operationOf(...args: Parameters<typeof fetch>) {
  const request = new Request(...args);

  const operation = describeRequest(`${request.method} ${new URL(request.url).pathname}`);

  assert(operation, "The adapter made an unnamed request");

  return operation[0];
}

/** Read a copy of the page, leaving the original reply for the adapter. */
async function endsHistory(response: Response) {
  const page: unknown = await response.clone().json();

  assert(page instanceof Object);

  assert("cursor" in page);

  assert(page.cursor instanceof Object);

  return !("next" in page.cursor) || page.cursor.next == null;
}

/** Name how a call ended without copying its result or error text. */
export function nameOutcome<A, R>(
  call: Effect.Effect<
    A,
    {
      /** Give the public category of the failure. */
      readonly reason: string;
    },
    R
  >,
) {
  return call.pipe(
    Effect.match({
      /** Keep only the public category. */
      onFailure: ({ reason }) => reason,

      /** Any result counts as released, whatever it contains. */
      onSuccess: () => "Released",
    }),

    Effect.catchDefect(
      /** An untyped failure must not pass for a denial. */
      function nameDefect() {
        return Effect.succeed("Defect");
      },
    ),
  );
}

/** Answer policy questions while access holds. */
function grantAccess() {
  return true;
}

/** Answer policy questions once access has ended. */
export function refuseAccess() {
  return false;
}

/** Fail with private text, as a broken host policy could. */
export function failPolicy(): boolean {
  throw Error("private-policy");
}

/**
 * Put one policy and one request trace behind every client of a service.
 * @param options - Working options of the isolated service.
 * @returns Client options plus controls that end and restore access at a chosen reply.
 */
export function controlledAccess(options: Options) {
  const requests: Operation[] = [];

  let answer = grantAccess;

  /** Length of the trace when access last ended. */
  let ended = 0;

  /** The next withdrawal, its policy answer and the start of the trace it watches. */
  let armed:
    /** A withdrawal waits for its reply. */
    | {
        /** Select the reply that ends access. */
        boundary: Boundary;
        /** Answer policy questions from then on. */
        refusal: () => boolean;
        /** Ignore requests made before the withdrawal was armed. */
        from: number;
      }
    /** Replies leave access unchanged. */
    | undefined;

  /** End access immediately and mark that moment in the trace. */
  function withdraw(refusal = refuseAccess) {
    answer = refusal;

    armed = undefined;

    ended = requests.length;
  }

  /** Give access back without changing the trace. */
  function restore() {
    answer = grantAccess;
  }

  /** Check whether this reply is the selected occurrence. */
  async function reaches(operation: Operation, response: Response) {
    if (armed?.boundary.on !== operation) {
      return false;
    }

    const { after, last } = armed.boundary;

    /** The prerequisite request belongs to the watched call. */
    function hasPrerequisite() {
      return !after || requests.slice(armed?.from).includes(after);
    }

    if (!hasPrerequisite()) {
      return false;
    }

    return !last || (await endsHistory(response));
  }

  /** Bind another transport to the same trace and policy. */
  function connect(send: typeof fetch): Options {
    /** Record a request before sending it, then end access if its reply is the selected one. */
    const transport: typeof fetch = async (...args) => {
      const operation = operationOf(...args);

      requests.push(operation);

      const response = await send(...args);

      if (await reaches(operation, response)) {
        withdraw(armed?.refusal);
      }

      return response;
    };

    return {
      ...options,
      fetch: transport,

      /** Ask the policy in force at this moment. */
      allow: () => answer(),
    };
  }

  /** Run a call across the boundary, repeat it without access, then give access back. */
  const cross = Effect.fn(function* <A, R>(
    boundary: Boundary,
    call: Effect.Effect<
      A,
      {
        /** Give the public category of the failure. */
        readonly reason: string;
      },
      R
    >,
    refusal = refuseAccess,
  ) {
    armed = {
      boundary,
      refusal,
      from: requests.length,
    };

    const outcome = yield* nameOutcome(call);

    // A call that never reached the boundary proves nothing about it.
    assert.equal(armed, undefined, "The call never reached the selected reply");

    const later = requests.slice(ended);

    const from = requests.length;

    const retry = yield* nameOutcome(call);

    restore();

    return {
      outcome,
      later,
      retry,
      retried: requests.slice(from),
    };
  });

  /** Count one kind of request across every client. */
  function count(operation: Operation) {
    /** Match the requested kind only. */
    function isSameOperation(observed: Operation) {
      return observed === operation;
    }

    return requests.filter(isSameOperation).length;
  }

  return {
    options: connect(options.fetch ?? fetch),
    connect,
    withdraw,
    restore,
    cross,
    count,

    /** Copy the trace, so a later request cannot change an earlier observation. */
    trace: () => [...requests],
  };
}

/** Run an action after one kind of reply arrives and before the adapter sees it. */
export function actAfterReply(
  send: typeof fetch,
  awaited: Operation,
  action: () => Promise<unknown>,
) {
  /** Send every request, then finish the action if this is the awaited reply. */
  const transport: typeof fetch = async (...args) => {
    const operation = operationOf(...args);

    const response = await send(...args);
    if (operation === awaited) {
      await action();
    }

    return response;
  };

  return transport;
}

/**
 * Lock the operation table, wait until a statement queues behind the lock, then apply a change.
 * @param announce - Runs once the lock is held, so the call under test can start.
 * @param change - Runs in the locking transaction while the statement still waits.
 */
export function changeWhileQueued<E>(
  announce: () => void,
  change: Effect.Effect<unknown, E, SqlClient.SqlClient>,
) {
  /** Keep the lock until the waiting statement is visible, so the order never depends on timing. */
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const queued = sql`select 1 from pg_locks where not granted
      and relation='tessera_opencode'::regclass`;

    /** Release the statement only after the change. */
    const hold = Effect.gen(function* () {
      yield* sql`lock table tessera_opencode in access exclusive mode`;

      announce();

      yield* queued.pipe(
        Effect.repeat({
          while: hasNoRows,
          times: 100,
          schedule: Schedule.spaced(50),
        }),
        Effect.tap(requireRow),
      );

      yield* change;
    });

    yield* sql.withTransaction(hold);
  });
}

/** Keep waiting while no statement is queued. */
function hasNoRows(rows: readonly unknown[]) {
  return rows.length === 0;
}

/** Stop the test if the statement never reached the lock. */
function requireRow(rows: readonly unknown[]) {
  /** Check the last poll. */
  function verifyQueue() {
    assert.equal(rows.length, 1);
  }

  return Effect.sync(verifyQueue);
}

/** Read the durable identity of every operation in a fixed order. */
export const savedOperations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select operation_id,session_id,submitted,read_grant from tessera_opencode
    order by operation_id`;
});
