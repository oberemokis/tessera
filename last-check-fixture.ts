import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import type { HostStore } from "./orchestration/host-operation.ts";
import type { OwnerAuthority } from "./owner-fixture.ts";
import type { DatabaseFixture } from "./state/postgres-fixture.ts";

/** Receive the step that the store takes as the last check of a marked request. */
export type ConfirmStep = ReturnType<HostStore["confirmDispatched"]>;

/** Give the last check of one write in place of the real one. */
export type LastCheck = (confirm: ConfirmStep, authority: OwnerAuthority) => ConfirmStep;

/**
 * Ask the database for a table that it does not have, so that the check fails.
 * @returns The failing check.
 */
export function failingCheck(): ConfirmStep {
  /** Run the rejected statement. */
  function* readMissingTable() {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`select * from tessera_no_such_table`;

    return true;
  }

  return Effect.gen(readMissingTable);
}

/**
 * Confirm, then let this time pass on the test clock before the answer returns.
 * @param duration Time below the limit of the preparation, or exactly at it.
 * @returns The check, which needs the layer of the test clock.
 */
export function confirmAfter(duration: "29 seconds" | "30 seconds") {
  /** Delay the answer of the real check. */
  function delayed(confirm: ConfirmStep): ConfirmStep {
    /** Move the test clock. */
    function pass() {
      return TestClock.adjust(duration);
    }

    return Effect.tap(confirm, pass);
  }

  return delayed;
}

/**
 * Revoke the approval, then run the real check.
 * @param confirm Real check of the marked request.
 * @param authority Consumed approval of the write.
 * @returns The check, which denies the write.
 */
export function revokedCheck(confirm: ConfirmStep, { scope }: OwnerAuthority): ConfirmStep {
  /** Run both steps one after the other. */
  function* revokeThenConfirm() {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`update tessera_approvals set status='revoked'
      where approval_id=${scope.approvalId}`;

    return yield* confirm;
  }

  return Effect.gen(revokeThenConfirm);
}

/** Describe a last check that stops the write. */
type FailedCheck = {
  /** Name the cause in the title. */
  readonly cause: string;

  /** Supply the check. */
  readonly check: LastCheck;

  /** List the expected fields of the receipt. */
  readonly expected: {
    /** Name the reported reason. */
    readonly reason:
      /** The check could not be completed in time. */
      | "unconfirmed"
      /** The check denied the authority. */
      | "forbidden";
  };
};

/** List the last checks that stop a write. Only one that denied the authority says "forbidden". */
export const failedChecks: readonly FailedCheck[] = [
  {
    cause: "the database fails",
    check: failingCheck,
    expected: {
      reason: "unconfirmed",
    },
  },
  {
    cause: "a confirmed check takes 30 seconds",
    check: confirmAfter("30 seconds"),
    expected: {
      reason: "unconfirmed",
    },
  },
  {
    cause: "the approval is revoked",
    check: revokedCheck,
    expected: {
      reason: "forbidden",
    },
  },
];

/**
 * Read the audit entries that deny something, without their times.
 * @param database Database of the test.
 * @returns The entries in the order in which they were stored.
 */
export async function deniedEntries(database: DatabaseFixture["database"]) {
  const sql = await database().runPromise(SqlClient.SqlClient);

  return database().runPromise(
    sql`select actor_id,action,target,event,result,reason from tessera_audit
      where result='denied' order by id`,
  );
}
