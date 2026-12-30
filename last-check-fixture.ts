import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import type { HostStore } from "./orchestration/host-operation.ts";
import { callerAfter, type OwnerAuthority, type ReaderOf } from "./owner-fixture.ts";
import { hostOperationStore } from "./state/postgres-host-operations.ts";

/** Receive the step that the store takes as the last check of a marked request. */
export type ConfirmStep = ReturnType<HostStore["confirmDispatched"]>;

/** Give the last check of one write in place of the real one. */
export type LastCheck = (confirm: ConfirmStep, authority: OwnerAuthority) => ConfirmStep;

/**
 * Supply the real store with another last check of a marked request.
 * @param check Check that takes the place of the real one and can run it.
 * @param authority Consumed approval of the write.
 * @returns The store for one call.
 */
export function storeCheckedBy(check: LastCheck, authority: OwnerAuthority): HostStore {
  /** Give the check the real step. */
  function confirmDispatched(...marked: Parameters<HostStore["confirmDispatched"]>) {
    return check(hostOperationStore.confirmDispatched(...marked), authority);
  }

  return {
    ...hostOperationStore,
    confirmDispatched,
  };
}

/**
 * Supply the real store with a step between the read checks of a mark and its approval.
 * @param step Step that runs inside the transaction of the mark. It fails nothing.
 * @returns The store for one call.
 */
export function storeAfterReadChecks(step: Effect.Effect<void>): HostStore {
  /** Mark in the real store, with the step behind the read checks. */
  function markDispatched(
    ...[ticket, command, checks, idempotencyMs]: Parameters<HostStore["markDispatched"]>
  ) {
    const read = Effect.tap(checks.read, step);

    return hostOperationStore.markDispatched(
      ticket,
      command,
      {
        ...checks,
        read,
      },
      idempotencyMs,
    );
  }

  return {
    ...hostOperationStore,
    markDispatched,
  };
}

/**
 * Change something, then run the real check.
 * @param change Step that ends before the check begins.
 * @returns The check, which sees the change.
 */
export function changeThenCheck(change: () => void): LastCheck {
  /** Run both steps one after the other. */
  function changed(confirm: ConfirmStep): ConfirmStep {
    return Effect.andThen(Effect.sync(change), confirm);
  }

  return changed;
}

/**
 * Run the real check, then change something before its answer returns.
 * @param change Step that begins after the check has ended.
 * @returns The check, which cannot see the change.
 */
export function checkThenChange(change: () => void): LastCheck {
  /** Keep the answer of the check. */
  function checked(confirm: ConfirmStep): ConfirmStep {
    return Effect.tap(confirm, Effect.sync(change));
  }

  return checked;
}

/**
 * Ask the database for a table that it does not have, so that the step fails.
 * @returns The failing step.
 */
export function failingStatement(): ConfirmStep {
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

/**
 * Revoke the approval and run the real check, then change something before its denial returns.
 * @param change Step that begins after the check has denied the write.
 * @returns The check, which denies the write and cannot see the change.
 */
export function denyThenChange(change: () => void): LastCheck {
  /** Put the change behind the denied check. */
  function denied(confirm: ConfirmStep, authority: OwnerAuthority): ConfirmStep {
    return checkThenChange(change)(revokedCheck(confirm, authority), authority);
  }

  return denied;
}

/** Tell where the last check of a call stood among the reads of the access facts. */
export type SeenCheck = {
  /** Count the last checks. */
  readonly checks: number;

  /** Count the reads of the facts before the first check. */
  readonly factsBefore: number;

  /** Count the reads of the facts between a check and the first write that arrived. */
  readonly factsBehind: number;
};

/**
 * Watch the last check of one call. The request that writes asks for the access facts itself, so a
 * check that runs too early has a read of them behind it.
 * @param readerOf Reader whose facts are asked for.
 * @param authority Consumed approval of the write.
 * @param countWrites Gives the number of writes that have arrived at the host.
 * @returns The store and the reader for the call, and a function that tells what was seen.
 */
export function watchLastCheck(
  readerOf: ReaderOf,
  authority: OwnerAuthority,
  countWrites: () => number,
) {
  let checks = 0;

  let factsBefore = 0;

  let factsBehind = 0;

  /** Count one check that has ended. */
  function countCheck() {
    checks += 1;
  }

  /** Count one read of the facts on its side of the check. A read behind the write is ignored. */
  function countFacts() {
    if (checks === 0) {
      factsBefore += 1;

      return;
    }

    if (countWrites() === 0) {
      factsBehind += 1;
    }
  }

  /** Count each read before its facts resolve. */
  function beforeFacts() {
    return Effect.sync(countFacts);
  }

  /** Tell what was seen so far. */
  function seen(): SeenCheck {
    return {
      checks,
      factsBefore,
      factsBehind,
    };
  }

  return {
    store: storeCheckedBy(checkThenChange(countCheck), authority),
    caller: callerAfter(readerOf, beforeFacts),
    seen,
  };
}

/**
 * Require one last check that stands behind every read of the access facts before the write.
 * @param seen Observation of a call that wrote.
 */
export function expectCheckedLast({ checks, factsBefore, factsBehind }: SeenCheck) {
  expect(checks).toBe(1);

  expect(factsBefore).toBeGreaterThan(0);

  expect(factsBehind).toBe(0);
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
    check: failingStatement,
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
 * Require a refusal for this reason, with nothing written at the host and an absent operation.
 * @param writes Writes that arrived at the host, or their number.
 * @param receipt Receipt of the call.
 * @param rows Stored operations of the test.
 * @param reason Expected reason.
 */
export function expectUnsentRefusal(
  writes: number | readonly unknown[],
  receipt: unknown,
  rows: unknown,
  reason: string,
) {
  const sent = typeof writes === "number" ? writes : writes.length;

  expect(sent).toBe(0);

  expect(receipt).toMatchObject({
    result: "refused",
    reason,
    operationId: null,
  });

  expect(rows).toMatchObject([
    {
      state: "absent",
    },
  ]);
}
