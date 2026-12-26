import { Effect } from "effect";
import { SqlClient, type Statement } from "effect/sql";
import type { BrowserResult } from "../core/browser.ts";
import { commitStep, type StoreStep } from "./host-receipts.ts";

/** The time in seconds after which another caller may take a check over. */
const leaseSeconds = 150;

/** Name one check together with the execution that asked for it. */
export type CheckKey = {
  /** Identify the project of the run. */
  readonly projectId: string;

  /** Identify the run. */
  readonly runId: string;

  /** Identify the execution within the run. */
  readonly executionId: string;

  /** Identify the operation. A project has at most one check under this ID. */
  readonly operationId: string;
};

/** Select the row of one check. */
type RowKey = Pick<
  CheckKey,
  /** Select the project of the check. */
  | "projectId"
  /** Select the operation within the project. */
  | "operationId"
>;

/** Supply what is to be checked. Another request under the same operation is a conflict. */
export type CheckRequest = {
  /** Supply the digest of the whole input of the check. */
  readonly digest: string;

  /** Identify what is checked. It is stored and compared with every field that it has. */
  readonly candidate: BrowserResult["candidate"];
};

/** Receive what the last owner was about to open. */
export type CheckIntent = {
  /** Receive the address that was saved before the page was opened. */
  readonly address: string;
};

/** Receive the answer to a beginning. */
export type CheckBeginning =
  /** The check did not exist. The caller runs it. */
  | {
      /** Mark a new check. */
      readonly _tag: "new";

      /** Receive the ID that every later write has to name. */
      readonly owner: string;
    }
  /** The check has ended, also if its result is inconclusive. */
  | {
      /** Mark a check with a result. */
      readonly _tag: "settled";

      /** Receive the saved JSON object. The caller decodes it. */
      readonly result: unknown;
    }
  /** Another caller works on the check, and its lease is not over. */
  | {
      /** Mark a check that must not be touched. */
      readonly _tag: "running";
    }
  /** The last owner left no result. The caller only cleans up and settles the check. */
  | {
      /** Mark a check that now belongs to the caller. */
      readonly _tag: "abandoned";

      /** Receive the new ID that every later write has to name. */
      readonly owner: string;

      /** Receive what the last owner was about to open. */
      readonly intent:
        /** A page may have been opened under this address. */
        | CheckIntent
        /** No address was saved, so no page was opened. */
        | null;

      /** Receive the opened page as the saved JSON object, or null. The caller decodes it. */
      readonly target: unknown;
    }
  /** The operation belongs to another check, candidate, run or execution. */
  | {
      /** Mark a refusal that tells nothing else about the row. */
      readonly _tag: "conflict";
    };

/** Hold what decides about a known check, as it was read under the lock of its row. */
type Standing = {
  /** The run, the execution, the digest and the candidate are those of the caller. */
  readonly isSame: boolean;

  /** Receive the saved result, or null for a check that has none. */
  readonly result: unknown;
};

/** Receive the row of a new check. */
type CreatedRow = {
  /** Receive the ID of the first owner. */
  readonly owner: string;
};

/** Receive the row of a check just after it changed its owner. */
type TakenRow = {
  /** Receive the ID of the new owner. */
  readonly owner: string;

  /** Receive the address that the last owner saved. */
  readonly address:
    /** The last owner was about to open this address. */
    | string
    /** The last owner saved no address. */
    | null;

  /** Receive the page that the last owner saved, or null. */
  readonly target: unknown;
};

/** Build the columns that a write sets. */
type Assignment = (sql: SqlClient.SqlClient) => Statement.Fragment;

/** Tell the caller that somebody else works on the check. */
const running: CheckBeginning = {
  _tag: "running",
};

/** Tell the caller that its operation belongs to something else. */
const conflict: CheckBeginning = {
  _tag: "conflict",
};

/** Give a new check to its caller. */
function newCheck({ owner }: CreatedRow): CheckBeginning {
  return {
    _tag: "new",
    owner,
  };
}

/** Return the saved result of a check that has ended. */
function settledCheck(result: unknown): CheckBeginning {
  return {
    _tag: "settled",
    result,
  };
}

/** Give an abandoned check to its caller, together with everything that finds its page. */
function abandonedCheck({ owner, address, target }: TakenRow): CheckBeginning {
  const intent =
    address === null
      ? null
      : {
          address,
        };

  return {
    _tag: "abandoned",
    owner,
    intent,
    target,
  };
}

/** Match the row of one check. */
function ofKey(sql: SqlClient.SqlClient, { projectId, operationId }: RowKey) {
  return sql`project_id=${projectId} and operation_id=${operationId}`;
}

/** Match a check that this owner holds and that has no result. */
function ofHolder(sql: SqlClient.SqlClient, key: RowKey, owner: string) {
  // The lease is left out on purpose: its end alone takes the check from nobody.
  return sql`${ofKey(sql, key)} and owner=${owner}::uuid and result is null`;
}

/** Compute the end of a lease that begins now by the clock of the database. */
function leaseEnd(sql: SqlClient.SqlClient) {
  return sql`clock_timestamp()+make_interval(secs => ${leaseSeconds}::float8)`;
}

/** Add a check with its first owner. A known operation keeps its row, and nothing is returned. */
const insertCheck = Effect.fn(function* (key: CheckKey, { digest, candidate }: CheckRequest) {
  const sql = yield* SqlClient.SqlClient;

  const { projectId, runId, executionId, operationId } = key;

  const [created] = yield* sql<CreatedRow>`insert into tessera_browser_checks(
      project_id,operation_id,run_id,execution_id,check_digest,candidate,owner,lease_until)
    values(${projectId},${operationId},${runId},${executionId},
      ${digest},${JSON.stringify(candidate)}::jsonb,gen_random_uuid(),${leaseEnd(sql)})
    on conflict(project_id,operation_id) do nothing
    returning owner`;

  return created;
});

/** Lock a known check until the end of the transaction and compare it with the request. */
const lockCheck = Effect.fn(function* (key: CheckKey, { digest, candidate }: CheckRequest) {
  const sql = yield* SqlClient.SqlClient;

  // The candidate is compared as jsonb, so the order of its fields does not matter.
  const [standing] = yield* sql<Standing>`select
      (run_id=${key.runId} and execution_id=${key.executionId} and check_digest=${digest}
        and candidate=${JSON.stringify(candidate)}::jsonb) as "isSame",
      result
    from tessera_browser_checks
    where ${ofKey(sql, key)}
    for update`;

  if (standing === undefined) {
    return yield* Effect.die(Error("The browser check does not exist."));
  }

  return standing;
});

/** Give a check whose lease is over a new owner and a new lease, or return nothing. */
const takeOver = Effect.fn(function* (key: CheckKey) {
  const sql = yield* SqlClient.SqlClient;

  // One statement finds the end of the lease and changes the owner, so only one caller can win.
  const [taken] = yield* sql<TakenRow>`update tessera_browser_checks
    set owner=gen_random_uuid(),lease_until=${leaseEnd(sql)}
    where ${ofKey(sql, key)} and result is null and lease_until<=clock_timestamp()
    returning owner,address,target`;

  return taken;
});

/** Decide what the caller may do with the check of an operation. */
const claimCheck = Effect.fn(function* (key: CheckKey, request: CheckRequest) {
  const created = yield* insertCheck(key, request);

  if (created !== undefined) {
    return newCheck(created);
  }

  const { isSame, result } = yield* lockCheck(key, request);

  // This comes first, so that a foreign run never receives the result or takes the check over.
  if (!isSame) {
    return conflict;
  }

  if (result !== null) {
    return settledCheck(result);
  }

  const taken = yield* takeOver(key);

  return taken === undefined ? running : abandonedCheck(taken);
});

/**
 * Begin a check, or learn what became of it. The caller owns the check for 150 seconds by the
 * clock of the database. After that the next equal call takes a check without a result over.
 * @param key Key of the check. Its run and execution must be stored.
 * @param request What is to be checked.
 * @returns Whether the caller runs the check, cleans up after it, gets its result or must stop.
 */
export function beginCheck(key: CheckKey, request: CheckRequest): StoreStep<CheckBeginning> {
  return commitStep(claimCheck(key, request));
}

/** Change a check that its owner still holds, and tell whether a row changed. */
const updateHeld = Effect.fn(function* (key: RowKey, owner: string, assign: Assignment) {
  const sql = yield* SqlClient.SqlClient;

  const changed = yield* sql`update tessera_browser_checks set ${assign(sql)}
    where ${ofHolder(sql, key, owner)}
    returning operation_id`;

  return changed.length !== 0;
});

/**
 * Save the address before the page is opened, so that a page with a lost answer can be found.
 * @param key Key of the check.
 * @param owner ID that the beginning gave to the caller.
 * @param address Address that the caller is about to open.
 * @returns False if the check has another owner or a result. The caller must stop then.
 */
export function saveIntent(key: RowKey, owner: string, address: string): StoreStep<boolean> {
  /** Set the address. */
  function assignAddress(sql: SqlClient.SqlClient) {
    return sql`address=${address}`;
  }

  return commitStep(updateHeld(key, owner, assignAddress));
}

/**
 * Save the opened page before the first action on it.
 * @param key Key of the check.
 * @param owner ID that the beginning gave to the caller.
 * @param target Identity of the page as a JSON object. It is stored as it is.
 * @returns False if the check has another owner or a result. The caller must stop then.
 */
export function saveTarget(key: RowKey, owner: string, target: object): StoreStep<boolean> {
  /** Set the page. */
  function assignTarget(sql: SqlClient.SqlClient) {
    return sql`target=${JSON.stringify(target)}::jsonb`;
  }

  return commitStep(updateHeld(key, owner, assignTarget));
}

/**
 * End a check with its one result, which never changes afterwards.
 * @param key Key of the check.
 * @param owner ID that the beginning gave to the caller.
 * @param result Result as a JSON object. It is stored as it is, so it must hold no page text.
 * @returns False if the check has another owner or a result. This result is not saved then.
 */
export function settleCheck(key: RowKey, owner: string, result: object): StoreStep<boolean> {
  /** Set the result and its time together. */
  function assignResult(sql: SqlClient.SqlClient) {
    return sql`result=${JSON.stringify(result)}::jsonb,settled_at=clock_timestamp()`;
  }

  return commitStep(updateHeld(key, owner, assignResult));
}
