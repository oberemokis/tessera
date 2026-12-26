import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { beforeEach, expect, test } from "vitest";
import type { StoreStep } from "./host-receipts.ts";
import { migrate } from "./migrations.ts";
import { beginCheck, saveIntent, saveTarget, settleCheck } from "./postgres-browser.ts";
import { postgresSuite } from "./postgres-fixture.ts";
import { holdRestore } from "./restore-hold.ts";

/** Name the row of one check. */
type CheckKey = Parameters<typeof beginCheck>[0];

/** What a caller wants to have checked. */
type CheckRequest = Parameters<typeof beginCheck>[1];

/** The answer of the store to a beginning. */
type Begun = Effect.Success<ReturnType<typeof beginCheck>>;

// The lease of a check, in milliseconds.
const leaseMs = 150_000;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const firstKey: CheckKey = {
  projectId: "PROJECT-a",
  runId: "RUN-a",
  executionId: "EXEC-a",
  operationId: "OP-1",
};

const foreignKey: CheckKey = {
  ...firstKey,
  projectId: "PROJECT-b",
};

const unknownKey: CheckKey = {
  ...firstKey,
  operationId: "OP-unknown",
};

const candidate = {
  project: "PROJECT-app",
  revision: "c".repeat(40),
  inputs: "d".repeat(64),
};

const request: CheckRequest = {
  digest: "a".repeat(64),
  candidate,
};

const address = "http://0123456789abcdef.localhost:4001/form";

const intent = {
  address,
};

const target = {
  identity: {
    adapter: "controlled",
    build: "BUILD-1",
    instance: "INSTANCE-1",
    profile: "PROFILE-1",
  },
  page: "PAGE-1",
  address,
};

const report = {
  candidate,
  host: {
    adapter: "controlled",
    build: "BUILD-1",
  },
  gate: {
    refused: 0,
  },
  capture: null,
  report: null,
  cleanup: "closed",
};

const passed = {
  ...report,
  status: "passed",
  assertions: [
    {
      id: "title",
      status: "passed",
    },
  ],
};

const failed = {
  ...report,
  status: "failed",
  assertions: [
    {
      id: "title",
      status: "failed",
    },
  ],
};

const inconclusive = {
  ...report,
  status: "inconclusive",
  reason: "uncertain",
  assertions: [],
};

const running = {
  _tag: "running",
};

const conflict = {
  _tag: "conflict",
};

/** The store holds or returns exactly this value. */
function expectValue(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The time lies between both database times, shifted by the offset. */
function expectBetween(observed: number | undefined, earliest: number, latest: number, offset = 0) {
  expect(observed).toBeGreaterThanOrEqual(earliest + offset);

  expect(observed).toBeLessThanOrEqual(latest + offset + 1);
}

/** Read the owner of an answer that gives the check to its caller. */
function ownerOf(answer: Begun) {
  const hasOwner = answer._tag === "new" || answer._tag === "abandoned";

  if (!hasOwner) {
    throw Error(`The check has no new owner: ${answer._tag}`);
  }

  return answer.owner;
}

/** Order answers by their kind. */
function byTag(left: Begun, right: Begun) {
  return left._tag.localeCompare(right._tag);
}

/** Read the tag of a failure. */
function tagOf({
  _tag,
}: {
  /** Name the kind of the failure. */
  readonly _tag: string;
}) {
  return _tag;
}

/** The row of a check that has only begun. */
function begunRow(key: CheckKey, owner: unknown) {
  return {
    project_id: key.projectId,
    operation_id: key.operationId,
    run_id: key.runId,
    execution_id: key.executionId,
    check_digest: request.digest,
    candidate,
    owner,
    lease_until: expect.any(Date),
    address: null,
    target: null,
    result: null,
    created_at: expect.any(Date),
    settled_at: null,
  };
}

/** Store the runs and executions that checks belong to. */
function* insertRuns() {
  const sql = yield* SqlClient.SqlClient;

  for (const { projectId, runId, executionId } of [firstKey, foreignKey]) {
    yield* sql`insert into tessera_runs(project_id,run_id,version)
      values(${projectId},${runId},1)`;

    yield* sql`insert into tessera_executions(project_id,run_id,execution_id,status)
      values(${projectId},${runId},${executionId},'running')`;
  }
}

/** Read every column of every check. */
function* selectRows() {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql<{
    /** Receive the end of the lease. */
    lease_until: Date;

    /** Receive the time of the beginning. */
    created_at: Date;

    /** Receive the time of the result, or null. */
    settled_at: Date | null;
  }>`select * from tessera_browser_checks order by project_id,operation_id`;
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

/** Let every lease end. */
function* endLeases() {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_browser_checks
    set lease_until=clock_timestamp()-interval '1 second'`;
}

/** Remove the mark of a restored copy. */
function* liftHold() {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`drop table public.tessera_restore_hold`;
}

postgresSuite(
  "browser check store",
  /** One operation has one row, one owner at a time and at most one result. */
  function verifyBrowserStore({ database, reconnect }) {
    beforeEach(
      /** Install the schema and the runs in the fresh database of each test. */
      async function installSchema() {
        await database().runPromise(migrate);

        await database().runPromise(Effect.gen(insertRuns));
      },
    );

    /** Begin or ask for one check. */
    function begin(key = firstKey, wanted = request) {
      return database().runPromise(beginCheck(key, wanted));
    }

    /** Begin a new check and return its owner. */
    async function beginOwned(key = firstKey) {
      return ownerOf(await begin(key));
    }

    /** Ask ten times at once and order the answers by their kind. */
    async function beginTenTimes() {
      /** Ask for the same check. */
      function ask() {
        return begin();
      }

      const answers = await Promise.all(
        Array.from(
          {
            length: 10,
          },
          ask,
        ),
      );

      return answers.toSorted(byTag);
    }

    /** Save the address of the page. */
    function writeIntent(owner: string, key = firstKey) {
      return database().runPromise(saveIntent(key, owner, address));
    }

    /** Save the opened page. */
    function writeTarget(owner: string, key = firstKey) {
      return database().runPromise(saveTarget(key, owner, target));
    }

    /** Save the result of the check. */
    function settle(owner: string, result: typeof passed | typeof inconclusive = passed) {
      return database().runPromise(settleCheck(firstKey, owner, result));
    }

    /** Read every stored row. */
    function rows() {
      return database().runPromise(Effect.gen(selectRows));
    }

    /** Read the database clock. */
    function clock() {
      return database().runPromise(Effect.gen(selectClock));
    }

    /** Let the lease of every check be over. */
    function expire() {
      return database().runPromise(Effect.gen(endLeases));
    }

    test(
      "begin a check with one row, a lease of the database and an owner",
      /** The lease ends 150 seconds after the beginning by the clock of the database. */
      async function beginNewCheck() {
        const earliest = await clock();

        const answer = await begin();

        const latest = await clock();

        const stored = await rows();

        expectValue(answer, {
          _tag: "new",
          owner: expect.stringMatching(uuid),
        });

        expectValue(stored, [begunRow(firstKey, ownerOf(answer))]);

        expectBetween(stored[0]?.lease_until.getTime(), earliest, latest, leaseMs);

        expectBetween(stored[0]?.created_at.getTime(), earliest, latest);
      },
    );

    test(
      "give the same operation of another project a row of its own",
      /** The first row stays, and its owner cannot write the other one. */
      async function separateProjects() {
        const owner = await beginOwned();

        const before = await rows();

        const other = await begin(foreignKey);

        const crossed = await writeIntent(owner, foreignKey);

        const stored = await rows();

        expectValue(
          {
            other,
            crossed,
            stored,
            sameOwner: ownerOf(other) === owner,
          },
          {
            other: {
              _tag: "new",
              owner: expect.stringMatching(uuid),
            },
            crossed: false,
            stored: [...before, begunRow(foreignKey, ownerOf(other))],
            sameOwner: false,
          },
        );
      },
    );

    test(
      "give one of ten equal calls at once the new check",
      /** The nine others learn that it runs, and one row exists. */
      async function raceBeginnings() {
        const answers = await beginTenTimes();

        const [winner] = answers;

        if (!winner) {
          throw Error("Missing answer");
        }

        expectValue(
          {
            answers,
            stored: await rows(),
          },
          {
            answers: [
              {
                _tag: "new",
                owner: expect.stringMatching(uuid),
              },
              ...Array<typeof running>(9).fill(running),
            ],
            stored: [begunRow(firstKey, ownerOf(winner))],
          },
        );
      },
    );

    const changedRequests: readonly CheckRequest[] = [
      {
        ...request,
        digest: "b".repeat(64),
      },
      {
        ...request,
        candidate: {
          ...candidate,
          revision: "e".repeat(40),
        },
      },
    ];

    // The same operation, claimed for another run or another execution.
    const changedKeys: readonly CheckKey[] = [
      {
        ...firstKey,
        runId: "RUN-b",
      },
      {
        ...firstKey,
        executionId: "EXEC-b",
      },
    ];

    // The same candidate with its fields in another order.
    const reorderedRequest: CheckRequest = {
      candidate: {
        inputs: candidate.inputs,
        revision: candidate.revision,
        project: candidate.project,
      },
      digest: request.digest,
    };

    /** Leave the check as it is. */
    async function keepRunning() {}

    test.each([
      {
        name: "a check that runs",
        prepare: keepRunning,
        answer: running,
      },
      {
        name: "a settled check",
        prepare: settle,
        answer: {
          _tag: "settled",
          result: passed,
        },
      },
      {
        name: "an abandoned check",
        prepare: expire,
        answer: {
          _tag: "abandoned",
          owner: expect.stringMatching(uuid),
          intent: null,
          target: null,
        },
      },
    ])(
      "refuse another digest, candidate, run and execution for $name",
      /** A conflict changes nothing, and the equal call gets its usual answer afterwards. */
      async function refuseConflicts({ prepare, answer }) {
        const owner = await beginOwned();

        await prepare(owner);

        const before = await rows();

        const conflicts = [];

        for (const changed of changedRequests) {
          conflicts.push(await begin(firstKey, changed));
        }

        for (const changed of changedKeys) {
          conflicts.push(await begin(changed));
        }

        const left = await rows();

        const sound = await begin(firstKey, reorderedRequest);

        expectValue(
          {
            conflicts,
            left,
            sound,
          },
          {
            conflicts: Array<typeof conflict>(4).fill(conflict),
            left: before,
            sound: answer,
          },
        );
      },
    );

    test.each([
      {
        status: "passed",
        result: passed,
      },
      {
        status: "failed",
        result: failed,
      },
      {
        status: "inconclusive",
        result: inconclusive,
      },
    ])(
      "answer a $status check with its whole saved result",
      /** A lease that is over does not reopen it, and the row keeps its times. */
      async function returnSavedResult({ result }) {
        const owner = await beginOwned();

        const earliest = await clock();

        const saved = await settle(owner, result);

        const latest = await clock();

        await expire();

        const before = await rows();

        const answers = [await begin(), await begin()];

        const after = await rows();

        const settled = {
          _tag: "settled",
          result,
        };

        expectValue(
          {
            saved,
            answers,
            before,
            after,
          },
          {
            saved: true,
            answers: [settled, settled],
            before: [
              {
                ...begunRow(firstKey, owner),
                result,
                settled_at: expect.any(Date),
              },
            ],
            after: before,
          },
        );

        expectBetween(after[0]?.settled_at?.getTime(), earliest, latest);
      },
    );

    /** Save nothing before the lease ends. */
    async function saveNothing() {}

    /** Save the address and the page. */
    async function saveBoth(owner: string) {
      await writeIntent(owner);

      await writeTarget(owner);
    }

    test.each([
      {
        name: "nothing",
        prepare: saveNothing,
        saved: {
          intent: null,
          target: null,
        },
        columns: {
          address: null,
          target: null,
        },
      },
      {
        name: "the intent",
        prepare: writeIntent,
        saved: {
          intent,
          target: null,
        },
        columns: {
          address,
          target: null,
        },
      },
      {
        name: "the intent and the target",
        prepare: saveBoth,
        saved: {
          intent,
          target,
        },
        columns: {
          address,
          target,
        },
      },
    ])(
      "give one of ten calls an abandoned check that saved $name",
      /** The winner gets what was saved, a new owner and a new lease. The old owner is shut out. */
      async function takeOverCheck({ prepare, saved, columns }) {
        const oldOwner = await beginOwned();

        await prepare(oldOwner);

        await expire();

        const earliest = await clock();

        const answers = await beginTenTimes();

        const latest = await clock();

        const [winner] = answers;

        if (!winner) {
          throw Error("Missing answer");
        }

        const owner = ownerOf(winner);

        const taken = await rows();

        const late = [
          await writeIntent(oldOwner),
          await writeTarget(oldOwner),
          await settle(oldOwner),
        ];

        const left = await rows();

        const sound = await settle(owner, inconclusive);

        const ended = await rows();

        const takenRow = {
          ...begunRow(firstKey, owner),
          ...columns,
        };

        expectValue(
          {
            answers,
            sameOwner: owner === oldOwner,
            taken,
            late,
            left,
            sound,
            ended,
          },
          {
            answers: [
              {
                _tag: "abandoned",
                owner: expect.stringMatching(uuid),
                ...saved,
              },
              ...Array<typeof running>(9).fill(running),
            ],
            sameOwner: false,
            taken: [takenRow],
            late: [false, false, false],
            left: taken,
            sound: true,
            ended: [
              {
                ...takenRow,
                result: inconclusive,
                settled_at: expect.any(Date),
              },
            ],
          },
        );

        expectBetween(taken[0]?.lease_until.getTime(), earliest, latest, leaseMs);
      },
    );

    test(
      "save the intent, the target and the result one after another",
      /** Each step changes its own columns of the one row and says so. */
      async function writeInOrder() {
        const owner = await beginOwned();

        const intentSaved = await writeIntent(owner);

        const withIntent = await rows();

        const targetSaved = await writeTarget(owner);

        const withTarget = await rows();

        const resultSaved = await settle(owner);

        const withResult = await rows();

        const row = begunRow(firstKey, owner);

        expectValue(
          {
            written: [intentSaved, targetSaved, resultSaved],
            withIntent,
            withTarget,
            withResult,
          },
          {
            written: [true, true, true],
            withIntent: [
              {
                ...row,
                address,
              },
            ],
            withTarget: [
              {
                ...row,
                address,
                target,
              },
            ],
            withResult: [
              {
                ...row,
                address,
                target,
                result: passed,
                settled_at: expect.any(Date),
              },
            ],
          },
        );
      },
    );

    /** Try to save another result for one key. */
    function writeResult(owner: string, key = firstKey) {
      return database().runPromise(settleCheck(key, owner, failed));
    }

    test.each([
      {
        name: "the intent",
        write: writeIntent,
      },
      {
        name: "the target",
        write: writeTarget,
      },
      {
        name: "the result",
        write: writeResult,
      },
    ])(
      "save $name only for the owner of a known check without a result",
      /** Every other call changes nothing and says so. */
      async function refuseForeignWrites({ write }) {
        const owner = await beginOwned();

        const before = await rows();

        const refused = [
          await write(randomUUID()),
          await write(owner, unknownKey),
          await write(owner, foreignKey),
        ];

        const left = await rows();

        const sound = await write(owner);

        // The result is already there if it was the write under test, and this call changes nothing.
        await settle(owner);

        const settled = await rows();

        const late = await write(owner);

        const kept = await rows();

        expectValue(
          {
            refused,
            left,
            sound,
            late,
            kept,
          },
          {
            refused: [false, false, false],
            left: before,
            sound: true,
            late: false,
            kept: settled,
          },
        );
      },
    );

    /** One writing step with the answer that it gives when nothing blocks it. */
    type Writing = {
      /** Name the step in the case title. */
      readonly name: string;

      /** Say whether the lease of the first check ends before the step. */
      readonly expired: boolean;

      /** Build the step for the owner of the first check. */
      readonly step: (owner: string) => StoreStep<unknown>;

      /** Expect this answer outside of any block. */
      readonly answer: unknown;
    };

    const writings: readonly Writing[] = [
      {
        name: "the beginning of a new check",
        expired: false,
        step: /** Begin the check of the other project. */ function beginOther() {
          return beginCheck(foreignKey, request);
        },
        answer: {
          _tag: "new",
          owner: expect.stringMatching(uuid),
        },
      },
      {
        name: "the take-over of an abandoned check",
        expired: true,
        step: /** Ask for the first check again. */ function takeOver() {
          return beginCheck(firstKey, request);
        },
        answer: {
          _tag: "abandoned",
          owner: expect.stringMatching(uuid),
          intent: null,
          target: null,
        },
      },
      {
        name: "the intent",
        expired: false,
        step: /** Save the address. */ function intentStep(owner) {
          return saveIntent(firstKey, owner, address);
        },
        answer: true,
      },
      {
        name: "the target",
        expired: false,
        step: /** Save the page. */ function targetStep(owner) {
          return saveTarget(firstKey, owner, target);
        },
        answer: true,
      },
      {
        name: "the result",
        expired: false,
        step: /** Save the result. */ function resultStep(owner) {
          return settleCheck(firstKey, owner, passed);
        },
        answer: true,
      },
    ];

    /** Begin the first check and let its lease end if the step needs that. */
    async function prepareWriting({ expired }: Writing) {
      const owner = await beginOwned();

      if (expired) {
        await expire();
      }

      return owner;
    }

    test.each(writings)(
      "block $name inside a transaction of the caller",
      /** The same step succeeds outside of it, and its row survives a new connection. */
      async function blockInsideTransaction(writing) {
        const sql = await database().runPromise(SqlClient.SqlClient);

        const owner = await prepareWriting(writing);

        const before = await rows();

        const blocked = await database().runPromise(
          Effect.flip(sql.withTransaction(writing.step(owner))),
        );

        const left = await rows();

        const answer = await database().runPromise(writing.step(owner));

        const after = await rows();

        await reconnect();

        expectValue(
          {
            blocked: tagOf(blocked),
            left,
            answer,
            kept: await rows(),
          },
          {
            blocked: "GuidedBlocked",
            left: before,
            answer: writing.answer,
            kept: after,
          },
        );
      },
    );

    test.each(writings)(
      "block $name on a restored copy",
      /** The mark keeps every row, and the same step succeeds once it is gone. */
      async function blockRestoredCopy(writing) {
        const owner = await prepareWriting(writing);

        const before = await rows();

        await database().runPromise(holdRestore);

        const blocked = await database().runPromise(Effect.flip(writing.step(owner)));

        const left = await rows();

        await database().runPromise(Effect.gen(liftHold));

        const answer = await database().runPromise(writing.step(owner));

        const after = await rows();

        await reconnect();

        expectValue(
          {
            blocked: tagOf(blocked),
            left,
            answer,
            kept: await rows(),
          },
          {
            blocked: "GuidedBlocked",
            left: before,
            answer: writing.answer,
            kept: after,
          },
        );
      },
    );

    /** Read every column of every check that no clock or random source fills. */
    function* selectContent() {
      const sql = yield* SqlClient.SqlClient;

      return yield* sql`
        select to_jsonb(c)-'owner'-'lease_until'-'created_at'-'settled_at' as fields
        from tessera_browser_checks c`;
    }

    test(
      "store no cookie, no local path and no page text",
      /** The row holds the declared values only, even if the caller supplies more. */
      async function storeDeclaredContent() {
        const undeclared = {
          cookie: "session=COOKIE-value",
          file: "/Users/somebody/PATH-value",
          text: "PAGE-text",
        };

        const wideKey = {
          ...firstKey,
          ...undeclared,
        };

        const wideRequest = {
          ...request,
          ...undeclared,
        };

        const owner = ownerOf(await begin(wideKey, wideRequest));

        await writeIntent(owner, wideKey);

        await writeTarget(owner, wideKey);

        await settle(owner);

        const content = await database().runPromise(Effect.gen(selectContent));

        expectValue(
          {
            content,
            leaked: /COOKIE|PATH-value|PAGE-text/u.test(JSON.stringify(await rows())),
          },
          {
            content: [
              {
                fields: {
                  project_id: "PROJECT-a",
                  operation_id: "OP-1",
                  run_id: "RUN-a",
                  execution_id: "EXEC-a",
                  check_digest: request.digest,
                  candidate,
                  address,
                  target,
                  result: passed,
                },
              },
            ],
            leaked: false,
          },
        );
      },
    );
  },
);
