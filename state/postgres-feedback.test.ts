import { inspect } from "node:util";
import { Effect, Result } from "effect";
import { SqlClient, type SqlConnection } from "effect/sql";
import { beforeEach, expect, test } from "vitest";
import { decodeFeedbackReceipt, type FeedbackReceipt } from "../core/host-feedback.ts";
import { decodeReviewReceipt } from "../core/review-request.ts";
import type { ReceiptKey, StoredReceipt } from "./host-receipts.ts";
import { migrate } from "./migrations.ts";
import { postgresSuite } from "./postgres-fixture.ts";
import { readFeedbackReceipts, recordFeedback } from "./postgres-feedback.ts";
import { readReviewReceipts, recordReview } from "./postgres-review-requests.ts";
import { holdRestore } from "./restore-hold.ts";

// Synthetic text that stands for the content of a comment.
const secret = "SECRET-comment-text";

// Synthetic path that stands for the file of a finding.
const secretPath = "src/SECRET-widget.ts";

const reviewDefect = "A review receipt has another shape";

const firstKey: ReceiptKey = {
  projectId: "PROJECT-a",
  actorId: "ACTOR-owner",
  requestId: "REQUEST-1",
  runId: "RUN-a",
};

const seenComment: NonNullable<FeedbackReceipt["observed"]> = {
  id: "5001",
  url: "https://git.example.test/owner/widgets/pull/7#discussion_r5001",
  outdated: false,
};

/** Build a complete valid receipt with some fields replaced. */
function receiptFor(changes: object = {}): FeedbackReceipt {
  return Result.getOrThrow(
    decodeFeedbackReceipt({
      kind: "change.finding",
      result: "published",
      reason: null,
      operationId: "OP-1",
      repository: {
        apiRoot: "https://git.example.test/api/v3",
        repositoryId: "100",
      },
      target: {
        id: "9007",
        number: 7,
      },
      visibility: "private",
      payloadDigest: "d".repeat(64),
      effect: {
        effectId: "5001",
        revision: null,
      },
      observed: null,
      ...changes,
    }),
  );
}

/** Build a review receipt, which the other table holds. */
function reviewReceipt() {
  return Result.getOrThrow(
    decodeReviewReceipt({
      kind: "open",
      result: "uncertain",
      reason: null,
      operationId: null,
      source: {
        apiRoot: "https://git.example.test/api/v3",
        repositoryId: "200",
      },
      destination: {
        apiRoot: "https://git.example.test/api/v3",
        repositoryId: "100",
      },
      approved: {
        source: "a".repeat(40),
        target: "b".repeat(40),
      },
      effect: null,
      observed: null,
    }),
  );
}

/** Name the command of one request in the first run. */
function keyFor(requestId: string): ReceiptKey {
  return {
    ...firstKey,
    requestId,
  };
}

/** Read the receipts of the first run. */
function readFirstRun() {
  return readFeedbackReceipts(firstKey.projectId, firstKey.runId);
}

/** Read every column of every stored receipt. */
function* selectRows() {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`select * from tessera_feedback_receipts order by request_id`;
}

/** Read the database clock in milliseconds since the Unix epoch. */
function* selectClock() {
  const sql = yield* SqlClient.SqlClient;

  const [clock] = yield* sql<{
    /** Receive the database time in milliseconds, with a fraction. */
    at: number;
  }>`select (extract(epoch from clock_timestamp())*1000)::float8 as at`;

  if (!clock) {
    return yield* Effect.die(Error("Missing database clock"));
  }

  return Math.floor(clock.at);
}

/** Call a store step while the caller holds a transaction. */
function inOuterTransaction<A, E>(step: Effect.Effect<A, E, SqlClient.SqlClient>) {
  /** Wrap the step as a careless caller would. */
  function* callInside() {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql.withTransaction(step);
  }

  return Effect.gen(callInside);
}

/** Pick the receipt of a stored entry. */
function receiptOf<A>({ receipt }: StoredReceipt<A>) {
  return receipt;
}

/** List the stored receipts in their order. */
function receiptsOf<A>(stored: readonly StoredReceipt<A>[]) {
  return stored.map(receiptOf);
}

/** Put a text, which no receipt declares, at the top. */
function textAtTop(receipt: FeedbackReceipt): FeedbackReceipt {
  return Object.assign({}, receipt, {
    text: secret,
  });
}

/** Put a text, which no receipt declares, into the observed comment. */
function textInObserved(receipt: FeedbackReceipt): FeedbackReceipt {
  return {
    ...receipt,
    observed: Object.assign({}, seenComment, {
      text: secret,
    }),
  };
}

/** Put a path, which no receipt declares, into the target. */
function pathInTarget(receipt: FeedbackReceipt): FeedbackReceipt {
  return {
    ...receipt,
    target: Object.assign({}, receipt.target, {
      path: secretPath,
    }),
  };
}

/** Put a path, which no receipt declares, into the repository. */
function pathInRepository(receipt: FeedbackReceipt): FeedbackReceipt {
  return {
    ...receipt,
    repository: Object.assign({}, receipt.repository, {
      path: secretPath,
    }),
  };
}

/** The store returns exactly this value. */
function expectValue(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The stored entries include these fields. */
function expectFields(observed: unknown, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** The time lies between both database times, in whole milliseconds. */
function expectBetween(
  observed:
    /** The entry has this time. */
    | number
    /** No entry was read. */
    | undefined,
  earliest: number,
  latest: number,
) {
  expect(observed).toBeGreaterThanOrEqual(earliest);

  expect(observed).toBeLessThanOrEqual(latest + 1);
}

/** The step refuses to run here. */
async function expectBlocked(observed: Promise<unknown>) {
  await expect(observed).rejects.toMatchObject({
    _tag: "GuidedBlocked",
    reason: "Uncertain",
  });
}

/** The call succeeds. */
async function expectAccepted(observed: Promise<unknown>) {
  await expect(observed).resolves.toBeDefined();
}

/** The text of a defect contains no value of the receipt. */
function expectOmitted(observed: string, marker: string) {
  expect(observed).not.toContain(marker);
}

/** The defect names a feedback receipt and not a review. */
function expectFeedbackDefect(observed: string) {
  expect(observed).toMatch(/feedback receipt/iu);

  expect(observed).not.toContain(reviewDefect);
}

/** Fail a scenario whose call resolves although it has to reject. */
function rejectResolved(): never {
  throw Error("The call did not reject");
}

/** Print a rejection with all its causes and fields. */
function printRejection(rejection: unknown) {
  return inspect(rejection, {
    depth: null,
  });
}

/** Print the defect of a call, and fail if the call resolves. */
function printedRejection(call: Promise<unknown>) {
  return call.then(rejectResolved, printRejection);
}

postgresSuite(
  "feedback receipt store",
  /** Receipts stay strict, ordered and bound to their run. */
  function verifyFeedbackStore({ database }) {
    beforeEach(
      /** Install the schema in the fresh database of each test. */
      async function installSchema() {
        await database().runPromise(migrate);
      },
    );

    /** Store one receipt. */
    function store(key: ReceiptKey, receipt: FeedbackReceipt) {
      return database().runPromise(recordFeedback(key, receipt));
    }

    /** Read the receipts of the first run. */
    function stored() {
      return database().runPromise(readFirstRun());
    }

    /** Read every stored row. */
    function rows() {
      return database().runPromise(Effect.gen(selectRows));
    }

    /** Name one receipt that the store has to keep. */
    type KeptCase = {
      /** Name the receipt in the case title. */
      readonly name: string;

      /** Supply the fields of the receipt. */
      readonly changes: object;
    };

    test.each<KeptCase>([
      {
        name: "a published receipt without an observation",
        changes: {},
      },
      {
        name: "a refused receipt without a payload",
        changes: {
          kind: "issue.update",
          result: "refused",
          reason: "secret",
          operationId: null,
          payloadDigest: null,
          effect: null,
        },
      },
      {
        name: "an uncertain receipt",
        changes: {
          kind: "change.comment",
          result: "uncertain",
          operationId: null,
          effect: null,
        },
      },
      {
        name: "a receipt with an observed comment",
        changes: {
          observed: seenComment,
        },
      },
      {
        name: "a receipt whose comment does not tell its age",
        changes: {
          observed: {
            ...seenComment,
            outdated: null,
          },
        },
      },
    ])(
      "reads back $name as written",
      /** The entry keeps the command, the receipt and the database time. */
      async function readBack({ changes }) {
        const before = await database().runPromise(Effect.gen(selectClock));

        await store(firstKey, receiptFor(changes));

        const after = await database().runPromise(Effect.gen(selectClock));

        const entries = await stored();

        expectFields(entries, [
          {
            actorId: firstKey.actorId,
            requestId: firstKey.requestId,
          },
        ]);

        expectValue(receiptsOf(entries), [receiptFor(changes)]);

        expectBetween(entries[0]?.recordedAt, before, after);
      },
    );

    test(
      "keep both receipts of one command, the older first",
      /** A repeated command adds a row and replaces none. */
      async function keepBothReceipts() {
        const lost = receiptFor({
          result: "uncertain",
          operationId: null,
          effect: null,
        });

        await store(firstKey, lost);

        await store(firstKey, receiptFor());

        expectValue(receiptsOf(await stored()), [lost, receiptFor()]);
      },
    );

    test(
      "order the receipts of one run by the time of writing",
      /** The order does not follow the request keys. */
      async function orderByWriting() {
        await store(keyFor("REQUEST-3"), receiptFor());

        await store(keyFor("REQUEST-1"), receiptFor());

        await store(keyFor("REQUEST-2"), receiptFor());

        expectFields(await stored(), [
          {
            requestId: "REQUEST-3",
          },
          {
            requestId: "REQUEST-1",
          },
          {
            requestId: "REQUEST-2",
          },
        ]);
      },
    );

    test(
      "hide receipts from another run and another project",
      /** The project and the run together select the receipts. */
      async function separateRuns() {
        await store(firstKey, receiptFor());

        expectValue(await database().runPromise(readFeedbackReceipts("PROJECT-a", "RUN-b")), []);

        expectValue(await database().runPromise(readFeedbackReceipts("PROJECT-b", "RUN-a")), []);

        expectValue(receiptsOf(await stored()), [receiptFor()]);
      },
    );

    test(
      "keep the receipts of reviews and of comments apart",
      /** One command can have a receipt in each table. */
      async function separateTables() {
        await database().runPromise(recordReview(firstKey, reviewReceipt()));

        await store(firstKey, receiptFor());

        expectValue(receiptsOf(await stored()), [receiptFor()]);

        expectValue(
          receiptsOf(
            await database().runPromise(readReviewReceipts(firstKey.projectId, firstKey.runId)),
          ),
          [reviewReceipt()],
        );
      },
    );

    /** Name one place that could carry the text or the path of a comment. */
    type UndeclaredCase = {
      /** Name the place in the case title. */
      readonly name: string;

      /** Supply the value that must not be repeated. */
      readonly marker: string;

      /** Add the undeclared field. */
      readonly extend: (receipt: FeedbackReceipt) => FeedbackReceipt;
    };

    test.each<UndeclaredCase>([
      {
        name: "at the top",
        marker: secret,
        extend: textAtTop,
      },
      {
        name: "in the observed comment",
        marker: secret,
        extend: textInObserved,
      },
      {
        name: "in the target",
        marker: secretPath,
        extend: pathInTarget,
      },
      {
        name: "in the repository",
        marker: secretPath,
        extend: pathInRepository,
      },
    ])(
      "refuses an undeclared field $name and stores nothing",
      /** The same receipt without the field is stored. */
      async function refuseUndeclaredField({ extend, marker }) {
        const receipt = receiptFor({
          observed: seenComment,
        });

        const defect = await printedRejection(store(firstKey, extend(receipt)));

        expectFeedbackDefect(defect);

        expectOmitted(defect, marker);

        expectValue(await rows(), []);

        await store(firstKey, receipt);

        expectValue(receiptsOf(await stored()), [receipt]);
      },
    );

    test(
      "fail on a stored row of another shape without repeating its text",
      /** A changed row is a defect of the reader. */
      async function rejectChangedRow() {
        await store(firstKey, receiptFor());

        expectValue(receiptsOf(await stored()), [receiptFor()]);

        const sql = await database().runPromise(SqlClient.SqlClient);

        await database().runPromise(
          sql`update tessera_feedback_receipts
            set receipt=receipt || jsonb_build_object('text',${secret}::text)`,
        );

        const defect = await printedRejection(stored());

        expectFeedbackDefect(defect);

        expectOmitted(defect, secret);
      },
    );

    test(
      "block both steps inside a transaction of the caller",
      /** Outside of the transaction the same calls succeed. */
      async function blockInsideTransaction() {
        await expectBlocked(
          database().runPromise(inOuterTransaction(recordFeedback(firstKey, receiptFor()))),
        );

        await expectBlocked(database().runPromise(inOuterTransaction(readFirstRun())));

        expectValue(await rows(), []);

        await store(firstKey, receiptFor());

        expectValue(receiptsOf(await stored()), [receiptFor()]);
      },
    );

    test(
      "block both steps on a restored copy",
      /** The calls succeed before the copy is marked. */
      async function blockOnRestoredCopy() {
        await expectAccepted(store(firstKey, receiptFor()).then(stored));

        await database().runPromise(holdRestore);

        await expectBlocked(store(keyFor("REQUEST-held"), receiptFor()));

        await expectBlocked(stored());

        expectFields(await rows(), [
          {
            request_id: firstKey.requestId,
          },
        ]);
      },
    );

    /** No operation and no run has a row. */
    function expectNoRows(observed: readonly SqlConnection.Row[], expected: unknown) {
      expect(observed).toEqual(expected);
    }

    test(
      "store a receipt without an operation and a run",
      /** A refused command has neither, so no foreign key applies. */
      async function storeWithoutOperation() {
        const sql = await database().runPromise(SqlClient.SqlClient);

        await store(firstKey, receiptFor());

        expectNoRows(
          await database().runPromise(sql`select
            (select count(*)::int from tessera_host_operations) operations,
            (select count(*)::int from tessera_runs) runs`),
          [
            {
              operations: 0,
              runs: 0,
            },
          ],
        );

        expectValue(receiptsOf(await stored()), [receiptFor()]);
      },
    );
  },
);
