import { Deferred, Effect, Fiber, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { waitForQuery } from "../local-api-fixture.ts";
import { migrate } from "../state/migrations.ts";
import { type DatabaseFixture, postgresSuite } from "../state/postgres-fixture.ts";
import { startExecution } from "../state/postgres.ts";
import { allowTestStart } from "../state/start-fixture.ts";
import { migrateOperations, openCodeStore } from "./operations.ts";
import { RuntimeFailure, Target } from "./runtime.ts";
import { lockAttempt } from "./work-fixture.ts";
import { type NewWork, type SavedWork, type WorkStore, workStore } from "./work-store.ts";
import { decideWork, type WorkObservation } from "./work.ts";

const target = S.decodeUnknownSync(Target)({
  projectId: "PROJECT-a",
  runId: "RUN-one",
  executionId: "EXEC-one",
  stageId: "STAGE-build",
  attemptId: "ATTEMPT-a",
  operationId: "OP-one",
  workspace: "left",
  snapshot: "tree",
});

const secondTarget = S.decodeUnknownSync(Target)({
  projectId: "PROJECT-a",
  runId: "RUN-one",
  executionId: "EXEC-one",
  stageId: "STAGE-build",
  attemptId: "ATTEMPT-b",
  operationId: "OP-two",
  workspace: "left",
  snapshot: "tree",
});

const start = startExecution(
  {
    projectId: target.projectId,
    actorId: "ACTOR-owner",
    runId: target.runId,
    executionId: target.executionId,
    taskId: "TASK-a",
    requestId: "REQUEST-one",
    expectedVersion: 0,
    schemaVersion: 1,
    _tag: "StartExecution",
  },

  allowTestStart,
);

const turn: NewWork = {
  key: "turn-1",
  kind: "turn",
  needs: "outcome",
  native: {
    session: "ses_parent",
  },
};

const child: NewWork = {
  key: "msg_2/call_1",
  kind: "child",
  needs: "outcome",
  native: {
    session: "ses_a",
  },
};

const sibling: NewWork = {
  key: "msg_2/call_3",
  kind: "child",
  needs: "outcome",
  native: {
    session: "ses_b",
  },
};

const command: NewWork = {
  key: "msg_2/call_2",
  kind: "command",
  needs: "check",
  native: {
    shell: "sh_a",
  },
};

const turnUnit = {
  operationId: "OP-one",
  attemptId: "ATTEMPT-a",
  key: "turn-1",
  kind: "turn",
  needs: "outcome",
};

const childUnit = {
  operationId: "OP-one",
  attemptId: "ATTEMPT-a",
  key: "msg_2/call_1",
  kind: "child",
  needs: "outcome",
};

const commandUnit = {
  operationId: "OP-one",
  attemptId: "ATTEMPT-a",
  key: "msg_2/call_2",
  kind: "command",
  needs: "check",
};

const siblingUnit = {
  operationId: "OP-two",
  attemptId: "ATTEMPT-b",
  key: "msg_2/call_3",
  kind: "child",
  needs: "outcome",
};

/** The saved work of the first attempt after it enrolled only the child. */
const onlyChild = {
  attemptId: "ATTEMPT-a",
  record: {
    units: [childUnit],
    observations: [],
    cancelled: false,
  },
  native: new Map([
    [
      "msg_2/call_1",
      {
        session: "ses_a",
      },
    ],
  ]),
};

const succeededTurnReport: WorkObservation = {
  key: "turn-1",
  outcome: "succeeded",
  process: "exited",
};

const succeededReport: WorkObservation = {
  key: "msg_2/call_1",
  outcome: "succeeded",
  process: "exited",
};

const failedReport: WorkObservation = {
  key: "msg_2/call_1",
  outcome: "failed",
  process: "exited",
};

const pendingReport: WorkObservation = {
  key: "msg_2/call_1",
  outcome: "pending",
  process: "running",
};

const strangeReport: WorkObservation = {
  key: "msg_9/call_9",
  outcome: "succeeded",
  process: "exited",
};

/** Answer with the value of a call, or with the reason of its failure. */
function answerOf<Answer, Services>(call: Effect.Effect<Answer, RuntimeFailure, Services>) {
  /** Name the failure by its stable reason. */
  function reasonOf(failure: RuntimeFailure) {
    return failure.reason;
  }

  /** Keep a successful answer as it is. */
  function keepAnswer(answer: Answer) {
    return answer;
  }

  return Effect.match(call, {
    onFailure: reasonOf,
    onSuccess: keepAnswer,
  });
}

/** Find the saved work of one attempt, because the order of attempts is not promised. */
function entryOf(saved: readonly SavedWork[], attempt: Target) {
  /** Tell whether an entry belongs to the wanted attempt. */
  function belongsToAttempt(entry: SavedWork) {
    return entry.attemptId === attempt.attemptId;
  }

  return saved.find(belongsToAttempt);
}

/** List the enrolled units of one entry. */
function unitsOf(entry: SavedWork) {
  return entry.record.units;
}

/** Count the enrolled units of all attempts. */
function countUnits(saved: readonly SavedWork[]) {
  return saved.flatMap(unitsOf).length;
}

/** Decide from a saved record, if there is one. */
function decisionOf(entry: SavedWork | undefined) {
  return entry === undefined ? undefined : decideWork(entry.record);
}

/** The observed facts equal the written ones. */
function expectFacts(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** OpenCode declares the work table as one of its own. */
function expectListedTable(observed: readonly string[], expected: string) {
  expect(observed).toContain(expected);
}

test(
  "name the work table among the tables of OpenCode",
  /** Installation finds the tables of an adapter by this list. */
  function listWorkTable() {
    expectListedTable(openCodeStore.tables, "tessera_work");
  },
);

postgresSuite(
  "native work of stage attempts",
  /** The work of an attempt survives its store and stays apart from other attempts. */
  function keepNativeWork({ database }: DatabaseFixture) {
    /** Give one test the execution and the tables it needs. */
    async function prepare() {
      await database().runPromise(migrate);

      await database().runPromise(start);

      await database().runPromise(migrateOperations);
    }

    /** Open a new store on the current database and run one program with it. */
    function withStore<Answer, Failure>(
      use: (store: WorkStore, sql: SqlClient.SqlClient) => Effect.Effect<Answer, Failure>,
    ) {
      return database().runPromise(
        Effect.gen(
          /** Bind the store to the database client before the program runs. */
          function* useNewStore() {
            const sql = yield* SqlClient.SqlClient;

            return yield* use(workStore(sql), sql);
          },
        ),
      );
    }

    /** Read the work of the execution through a store that has written nothing. */
    function readSaved() {
      return withStore(
        /** Select the execution of both attempts. */
        function readExecution(store) {
          return store.read(target);
        },
      );
    }

    test(
      "keep the enrolled units and their identities for a new store",
      /** The units stay in the order of enrollment, without reports or a cancellation. */
      async function readEnrolledUnits() {
        await prepare();

        const answers = await withStore(
          /** Enroll one unit of each kind that OpenCode starts. */
          function enrollUnits(store) {
            return Effect.all([
              store.enroll(target, turn, 4),
              store.enroll(target, child, 4),
              store.enroll(target, command, 4),
            ]);
          },
        );

        const saved = await readSaved();

        expectFacts(
          {
            answers,
            saved,
          },
          {
            answers: ["enrolled", "enrolled", "enrolled"],
            saved: [
              {
                attemptId: "ATTEMPT-a",
                record: {
                  units: [turnUnit, childUnit, commandUnit],
                  observations: [],
                  cancelled: false,
                },
                native: new Map<string, object>([
                  [
                    "turn-1",
                    {
                      session: "ses_parent",
                    },
                  ],
                  [
                    "msg_2/call_1",
                    {
                      session: "ses_a",
                    },
                  ],
                  [
                    "msg_2/call_2",
                    {
                      shell: "sh_a",
                    },
                  ],
                ]),
              },
            ],
          },
        );
      },
      60000,
    );

    test(
      "accept a repeated enrollment without counting it again",
      /** With one place, the same unit is enrolled twice and saved once. */
      async function repeatEnrollment() {
        await prepare();

        const answers = await withStore(
          /** Ask twice for the only place with the same unit. */
          function enrollTwice(store) {
            return Effect.all([store.enroll(target, child, 1), store.enroll(target, child, 1)]);
          },
        );

        const saved = await readSaved();

        expectFacts(
          {
            answers,
            saved,
          },
          {
            answers: ["enrolled", "enrolled"],
            saved: [onlyChild],
          },
        );
      },
      60000,
    );

    test.each([
      {
        change: "with another kind",
        attempt: target,
        work: {
          ...child,
          kind: "command",
        } satisfies NewWork,
      },
      {
        change: "with another need",
        attempt: target,
        work: {
          ...child,
          needs: "nothing",
        } satisfies NewWork,
      },
      {
        change: "with another native identity",
        attempt: target,
        work: {
          ...child,
          native: {
            session: "ses_b",
          },
        } satisfies NewWork,
      },
      {
        change: "by another attempt",
        attempt: secondTarget,
        work: child,
      },
    ])(
      "refuse a key that is enrolled again $change",
      /** One unit has one owner and one description. */
      async function refuseChangedEnrollment({ attempt, work }) {
        await prepare();

        const answers = await withStore(
          /** Enroll the child and then claim its key differently. */
          function claimKeyAgain(store) {
            return Effect.all([
              answerOf(store.enroll(target, child, 4)),
              answerOf(store.enroll(attempt, work, 4)),
            ]);
          },
        );

        const saved = await readSaved();

        expectFacts(
          {
            answers,
            saved,
          },
          {
            answers: ["enrolled", "UnknownOutcome"],
            saved: [onlyChild],
          },
        );
      },
      60000,
    );

    test.each([
      {
        form: "an empty",
        session: "",
      },
      {
        form: "a blank",
        session: " ",
      },
    ])(
      "save no unit with $form native identity",
      /** Nothing could find such work again after a restart. */
      async function refuseBlankIdentity({ session }) {
        await prepare();

        const answer = await withStore(
          /** Enroll the child without a usable session. */
          function enrollWithoutSession(store) {
            return answerOf(
              store.enroll(
                target,
                {
                  ...child,
                  native: {
                    session,
                  },
                },
                4,
              ),
            );
          },
        );

        const saved = await readSaved();

        expectFacts(
          {
            answer,
            saved,
          },
          {
            answer: "UnknownOutcome",
            saved: [],
          },
        );
      },
      60000,
    );

    test.each([
      {
        limit: 1,
        answers: ["enrolled", "refused"],
        units: 1,
      },
      {
        limit: 2,
        answers: ["enrolled", "enrolled"],
        units: 2,
      },
    ])(
      "share a limit of $limit between two children enrolled at once",
      /** Concurrent clients never take more places than the attempt has. */
      async function raceForPlaces({ limit, answers, units }) {
        await prepare();

        const observed = await withStore(
          /** Start both enrollments together. */
          function enrollBoth(store) {
            return Effect.all(
              [
                answerOf(store.enroll(target, child, limit)),
                answerOf(store.enroll(target, sibling, limit)),
              ],
              {
                concurrency: 2,
              },
            );
          },
        );

        const saved = await readSaved();

        expectFacts(
          {
            answers: observed.toSorted(),
            units: countUnits(saved),
          },
          {
            answers,
            units,
          },
        );
      },
      60000,
    );

    test(
      "leave the turn out of the limit",
      /** The one place stays free for a child after the turn, but not for a command after it. */
      async function excludeTurnFromLimit() {
        await prepare();

        const answers = await withStore(
          /** Fill the only place after the turn. */
          function enrollAfterTurn(store) {
            return Effect.all([
              store.enroll(target, turn, 1),
              store.enroll(target, child, 1),
              store.enroll(target, command, 1),
            ]);
          },
        );

        expectFacts(answers, ["enrolled", "enrolled", "refused"]);
      },
      60000,
    );

    test(
      "enroll a turn without free places and refuse a second turn",
      /** The limit never refuses the turn, and an attempt has only one. */
      async function keepOneTurn() {
        await prepare();

        const answers = await withStore(
          /** Ask for a turn without places and for another one with many. */
          function enrollTurns(store) {
            return Effect.all([
              store.enroll(target, child, 1),
              store.enroll(target, turn, 0),
              store.enroll(
                target,
                {
                  ...turn,
                  key: "turn-2",
                },
                5,
              ),
            ]);
          },
        );

        const saved = await readSaved();

        expectFacts(
          {
            answers,
            units: saved.flatMap(unitsOf),
          },
          {
            answers: ["enrolled", "enrolled", "refused"],
            units: [childUnit, turnUnit],
          },
        );
      },
      60000,
    );

    test(
      "refuse a command under a limit of zero",
      /** The same command is enrolled as soon as there is one place. */
      async function refuseWithoutPlaces() {
        await prepare();

        const answers = await withStore(
          /** Ask without a place and then with one. */
          function enrollCommand(store) {
            return Effect.all([store.enroll(target, command, 0), store.enroll(target, command, 1)]);
          },
        );

        expectFacts(answers, ["refused", "enrolled"]);
      },
      60000,
    );

    test(
      "keep a proven success after a late pending report",
      /** A late report never undoes a proven end. */
      async function joinLateReport() {
        await prepare();

        const answers = await withStore(
          /** Report the success before the older pending state. */
          function reportOutOfOrder(store) {
            return Effect.all([
              store.enroll(target, child, 4),
              store.record(target, succeededReport),
              store.record(target, pendingReport),
            ]);
          },
        );

        const saved = await readSaved();

        expectFacts(
          {
            answers,
            observations: entryOf(saved, target)?.record.observations,
          },
          {
            answers: ["enrolled", "recorded", "recorded"],
            observations: [succeededReport],
          },
        );
      },
      60000,
    );

    test(
      "keep a contradiction for a decision after a restart",
      /** A new store returns both reports, so the decision still blocks. */
      async function keepContradiction() {
        await prepare();

        const answers = await withStore(
          /** Report two final outcomes of the same child. */
          function reportBothOutcomes(store) {
            return Effect.all([
              store.enroll(target, child, 4),
              store.record(target, succeededReport),
              store.record(target, failedReport),
            ]);
          },
        );

        const saved = await readSaved();

        const entry = entryOf(saved, target);

        expectFacts(
          {
            answers,
            observations: entry?.record.observations,
            decision: decisionOf(entry),
          },
          {
            answers: ["enrolled", "recorded", "recorded"],
            observations: [succeededReport, failedReport],
            decision: {
              decision: "block",
              key: "msg_2/call_1",
              reason: "contradiction",
              next: "inspect-host",
            },
          },
        );
      },
      60000,
    );

    test(
      "save nothing about work that the attempt did not enroll",
      /** An unknown key and a key of another attempt are both unassociated. */
      async function rejectStrangeReports() {
        await prepare();

        const answers = await withStore(
          /** Report a strange key, a foreign key and finally a known one. */
          function reportStrangeWork(store) {
            return Effect.all([
              store.enroll(target, child, 4),
              store.enroll(secondTarget, sibling, 4),
              store.record(target, strangeReport),
              store.record(secondTarget, failedReport),
              store.record(target, succeededReport),
            ]);
          },
        );

        const saved = await readSaved();

        expectFacts(
          {
            answers,
            first: entryOf(saved, target)?.record.observations,
            second: entryOf(saved, secondTarget)?.record.observations,
          },
          {
            answers: ["enrolled", "enrolled", "unassociated", "unassociated", "recorded"],
            first: [succeededReport],
            second: [],
          },
        );
      },
      60000,
    );

    test(
      "keep a cancellation for one attempt and its later units",
      /** A later report or unit does not undo it, and the other attempt goes on. */
      async function keepCancellation() {
        await prepare();

        await withStore(
          /** Cancel the first attempt while both have work. */
          function cancelFirstAttempt(store) {
            return Effect.all([
              store.enroll(target, child, 4),
              store.enroll(secondTarget, sibling, 4),
              store.cancel(target, keptRight(letsAdvance)),
              store.record(target, succeededReport),
              store.enroll(target, command, 4),
            ]);
          },
        );

        const saved = await readSaved();

        const first = entryOf(saved, target);

        expectFacts(
          {
            attempts: saved.length,
            units: first?.record.units,
            observations: first?.record.observations,
            first: first?.record.cancelled,
            second: entryOf(saved, secondTarget)?.record.cancelled,
          },
          {
            attempts: 2,
            units: [childUnit, commandUnit],
            observations: [succeededReport],
            first: true,
            second: false,
          },
        );
      },
      60000,
    );

    /** Judge a saved record as a caller does that trusts every report about its units. */
    function letsAdvance(saved: SavedWork) {
      return decideWork(saved.record).decision === "advance";
    }

    /** Write the rules of a caller whose right to cancel lasts, with its judgement of the end. */
    function keptRight(hasEnded: (saved: SavedWork) => boolean) {
      return {
        confirmAccess: Effect.void,
        hasEnded,
      };
    }

    /** Enroll the turn and its child, and save the end of the turn only. */
    function enrollAndEndTurn(store: WorkStore) {
      return Effect.all([
        store.enroll(target, turn, 4),
        store.enroll(target, child, 4),
        store.record(target, succeededTurnReport),
      ]);
    }

    test(
      "refuse a cancellation once every end is saved",
      /** The saved record proves both ends, so the cancellation writes nothing. */
      async function keepSavedEnds() {
        await prepare();

        await withStore(
          /** Save the end of every unit of the attempt. */
          function saveEveryEnd(store) {
            return Effect.andThen(enrollAndEndTurn(store), store.record(target, succeededReport));
          },
        );

        const before = await readSaved();

        const answer = await withStore(
          /** Cancel the finished attempt through a new store. */
          function cancelFinished(store) {
            return store.cancel(target, keptRight(letsAdvance));
          },
        );

        const after = await readSaved();

        expectFacts(
          {
            answer,
            ends: entryOf(after, target)?.record.observations,
            after,
          },
          {
            answer: "ended",
            ends: [succeededTurnReport, succeededReport],
            after: before,
          },
        );
      },
      60000,
    );

    test.each([
      {
        saved: "no report",
        reports: [],
      },
      {
        saved: "only a running report",
        reports: [pendingReport],
      },
    ])(
      "cancel an attempt whose child has $saved",
      /** One end is not proven, so the cancellation is written beside the saved end of the turn. */
      async function cancelUnfinished({ reports }) {
        await prepare();

        const answer = await withStore(
          /** Save what is known and cancel the attempt. */
          function cancelWithOpenChild(store) {
            /** Save one report about the child. */
            function saveReport(report: WorkObservation) {
              return store.record(target, report);
            }

            return enrollAndEndTurn(store).pipe(
              Effect.andThen(Effect.forEach(reports, saveReport)),
              Effect.andThen(store.cancel(target, keptRight(letsAdvance))),
            );
          },
        );

        const saved = await readSaved();

        expectFacts(
          {
            answer,
            marked: entryOf(saved, target)?.record.cancelled,
          },
          {
            answer: "cancelled",
            marked: true,
          },
        );
      },
      60000,
    );

    test(
      "answer a repeated cancellation of a cancelled attempt as before",
      /** The end that was saved after the cancellation does not make the second call too late. */
      async function repeatCancellation() {
        await prepare();

        const answers = await withStore(
          /** Cancel, save the end and cancel again. */
          function cancelAroundEnd(store) {
            return Effect.all([
              store.enroll(target, child, 4),
              store.cancel(target, keptRight(letsAdvance)),
              store.record(target, succeededReport),
              store.cancel(target, keptRight(letsAdvance)),
            ]);
          },
        );

        const saved = await readSaved();

        expectFacts(
          {
            answers,
            marked: entryOf(saved, target)?.record.cancelled,
          },
          {
            answers: ["enrolled", "cancelled", "recorded", "cancelled"],
            marked: true,
          },
        );
      },
      60000,
    );

    test(
      "fail to cancel an attempt without units",
      /** An attempt with a unit can be cancelled in the same execution. */
      async function refuseEmptyCancellation() {
        await prepare();

        const answers = await withStore(
          /** Cancel the empty attempt beside one that has work. */
          function cancelBoth(store) {
            return Effect.all([
              answerOf(store.enroll(target, child, 4)),
              answerOf(store.cancel(secondTarget, keptRight(letsAdvance))),
              answerOf(store.cancel(target, keptRight(letsAdvance))),
            ]);
          },
        );

        expectFacts(answers, ["enrolled", "UnknownOutcome", "cancelled"]);
      },
      60000,
    );

    /** Give a fixed verdict and keep what the store showed to its caller. */
    function judgeAs(ended: boolean, shown: SavedWork[]) {
      /** Keep the saved record and answer as told. */
      return function judge(saved: SavedWork) {
        shown.push(saved);

        return ended;
      };
    }

    test(
      "cancel or keep an attempt as the judgement of the caller says",
      /** The saved ends alone decide nothing, and the caller sees one attempt at a time. */
      async function followTheJudgement() {
        await prepare();

        const finishedShown: SavedWork[] = [];

        const openShown: SavedWork[] = [];

        await withStore(
          /** Save every end of the first attempt and one open unit of the second. */
          function saveBothAttempts(store) {
            return Effect.all([
              enrollAndEndTurn(store),
              store.record(target, succeededReport),
              store.enroll(secondTarget, sibling, 4),
            ]);
          },
        );

        const cancellations = await withStore(
          /** Judge the finished attempt as unfinished and the open one as finished. */
          function cancelAgainstSavedEnds(store) {
            return Effect.all([
              store.cancel(target, keptRight(judgeAs(false, finishedShown))),
              store.cancel(secondTarget, keptRight(judgeAs(true, openShown))),
            ]);
          },
        );

        const saved = await readSaved();

        expectFacts(
          {
            cancellations,
            finished: entryOf(saved, target)?.record.cancelled,
            open: entryOf(saved, secondTarget)?.record.cancelled,
            finishedShown,
            openShown,
          },
          {
            cancellations: ["cancelled", "ended"],
            finished: true,
            open: false,
            finishedShown: [
              {
                attemptId: "ATTEMPT-a",
                record: {
                  units: [turnUnit, childUnit],
                  observations: [succeededTurnReport, succeededReport],
                  cancelled: false,
                },
                native: new Map<string, object>([
                  [
                    "turn-1",
                    {
                      session: "ses_parent",
                    },
                  ],
                  [
                    "msg_2/call_1",
                    {
                      session: "ses_a",
                    },
                  ],
                ]),
              },
            ],
            openShown: [
              {
                attemptId: "ATTEMPT-b",
                record: {
                  units: [siblingUnit],
                  observations: [],
                  cancelled: false,
                },
                native: new Map<string, object>([
                  [
                    "msg_2/call_3",
                    {
                      session: "ses_b",
                    },
                  ],
                ]),
              },
            ],
          },
        );
      },
      60000,
    );

    /** Hold the lock of the attempt until another write waits for it, then act under it. */
    function actBehindLock<Failure, Services>(
      sql: SqlClient.SqlClient,
      held: Deferred.Deferred<void>,
      act: Effect.Effect<unknown, Failure, Services>,
    ) {
      const holding = Effect.gen(
        /** Hold the lock until the competitor is blocked. */
        function* holdUntilBlocked() {
          yield* lockAttempt(sql, target);

          yield* Deferred.succeed(held, undefined);

          // The wait is bounded, and its failure ends the transaction.
          yield* waitForQuery("blocked").pipe(Effect.provideService(SqlClient.SqlClient, sql));

          yield* act;
        },
      );

      // A holder that fails before it has the lock must not leave the competitor waiting.
      return sql.withTransaction(holding).pipe(Effect.ensuring(Deferred.succeed(held, undefined)));
    }

    /** Run a write of the store that has to wait for another connection to act under the lock. */
    function writeBehind<Answer, Failure, Services>(
      sql: SqlClient.SqlClient,
      act: Effect.Effect<unknown, Failure, Services>,
      write: Effect.Effect<Answer, RuntimeFailure>,
    ) {
      return Effect.gen(
        /** Start the write only after the other connection holds the lock. */
        function* raceHolder() {
          const held = yield* Deferred.make<void>();

          const holder = yield* actBehindLock(sql, held, act).pipe(Effect.forkChild);

          yield* Deferred.await(held);

          const answer = yield* answerOf(write);

          yield* Fiber.join(holder);

          return answer;
        },
      );
    }

    /** Save the end of the child with plain SQL, past the store and its lock. */
    function saveChildEnd(sql: SqlClient.SqlClient) {
      const report = JSON.stringify(succeededReport);

      return sql`update tessera_work set report=${report}::jsonb where key=${child.key}`;
    }

    test(
      "judge the end of an attempt under its lock",
      /** The last end is saved while the cancellation waits, so the cancellation is too late. */
      async function judgeUnderLock() {
        await prepare();

        await withStore(enrollAndEndTurn);

        const answer = await withStore(
          /** Cancel while another connection holds the lock and saves the last end. */
          function cancelBehindWriter(store, sql) {
            return writeBehind(
              sql,
              saveChildEnd(sql),
              store.cancel(target, keptRight(letsAdvance)),
            );
          },
        );

        const saved = await readSaved();

        expectFacts(
          {
            answer,
            marked: entryOf(saved, target)?.record.cancelled,
            ends: entryOf(saved, target)?.record.observations,
          },
          {
            answer: "ended",
            marked: false,
            ends: [succeededTurnReport, succeededReport],
          },
        );
      },
      60000,
    );

    /** A right to cancel that a case can take away during the wait. */
    type ChangingRight = {
      /** Tell whether the caller may cancel at this moment. */
      held: boolean;
    };

    /** Allow a cancellation only while the right is held, as an adapter does. */
    function confirmHeld(right: ChangingRight) {
      return Effect.suspend(
        /** Look at the right at the time of the question. */
        function judgeRight() {
          const denied = new RuntimeFailure({
            reason: "Denied",
          });

          return right.held ? Effect.void : Effect.fail(denied);
        },
      );
    }

    test.each([
      {
        change: "ends",
        keeps: false,
        answer: "Denied",
        marked: false,
      },
      {
        change: "stays",
        keeps: true,
        answer: "cancelled",
        marked: true,
      },
    ])(
      "judge a right to cancel that $change while the cancellation waits for the lock",
      /** Only a right that still holds under the lock lets the cancellation be saved. */
      async function judgeRightUnderLock({ keeps, answer, marked }) {
        await prepare();

        await withStore(enrollAndEndTurn);

        const right = {
          held: true,
        };

        /** Change the right while the cancellation is blocked. */
        const changeRight = Effect.sync(
          /** Keep or withdraw the right. */
          function setRight() {
            right.held = keeps;
          },
        );

        const observed = await withStore(
          /** Cancel while another connection holds the lock and the right changes. */
          function cancelBehindHolder(store, sql) {
            const rules = {
              confirmAccess: confirmHeld(right),
              hasEnded: letsAdvance,
            };

            return writeBehind(sql, changeRight, store.cancel(target, rules));
          },
        );

        const saved = await readSaved();

        expectFacts(
          {
            answer: observed,
            marked: entryOf(saved, target)?.record.cancelled,
          },
          {
            answer,
            marked,
          },
        );
      },
      60000,
    );

    /** Make one write of each kind and collect the answers. */
    function writeEachKind(store: WorkStore) {
      return Effect.all({
        enroll: answerOf(store.enroll(target, command, 4)),
        record: answerOf(store.record(target, succeededReport)),
        cancel: answerOf(store.cancel(target, keptRight(letsAdvance))),
      });
    }

    test(
      "refuse to write inside a transaction of the caller",
      /** The refused writes leave nothing behind and succeed outside the transaction. */
      async function refuseOpenTransaction() {
        await prepare();

        const observed = await withStore(
          /** Write inside a transaction, look at the rows and write again outside. */
          function writeInsideAndOutside(store, sql) {
            return Effect.all({
              enrolled: store.enroll(target, child, 4),
              inside: sql.withTransaction(writeEachKind(store)),
              untouched: store.read(target),
              outside: writeEachKind(store),
            });
          },
        );

        expectFacts(observed, {
          enrolled: "enrolled",
          inside: {
            enroll: "UnknownOutcome",
            record: "UnknownOutcome",
            cancel: "UnknownOutcome",
          },
          untouched: [onlyChild],
          outside: {
            enroll: "enrolled",
            record: "recorded",
            cancel: "cancelled",
          },
        });
      },
      60000,
    );

    test.each([
      {
        damage: "an extra field",
        patch: {
          extra: true,
        },
      },
      {
        damage: "an unknown outcome",
        patch: {
          outcome: "lost",
        },
      },
    ])(
      "fail to read a saved report with $damage",
      /** The untouched row is readable, so only the damage explains the failure. */
      async function refuseDamagedReport({ patch }) {
        await prepare();

        await withStore(
          /** Save one valid report. */
          function saveReport(store) {
            return Effect.all([
              store.enroll(target, child, 4),
              store.record(target, succeededReport),
            ]);
          },
        );

        const untouched = await readSaved();

        const damaged = await withStore(
          /** Change the only row behind the back of the store and read it. */
          function readDamagedRow(store, sql) {
            const change = JSON.stringify(patch);

            return Effect.andThen(
              sql`update tessera_work set report = report || ${change}::jsonb`,
              answerOf(store.read(target)),
            );
          },
        );

        expectFacts(
          {
            untouched: entryOf(untouched, target)?.record.observations,
            damaged,
          },
          {
            untouched: [succeededReport],
            damaged: "UnknownOutcome",
          },
        );
      },
      60000,
    );

    test(
      "keep the rows when the tables are migrated again",
      /** A repeated installation leaves the saved work as it was. */
      async function migrateTwice() {
        await prepare();

        await withStore(
          /** Save one unit before the next migration. */
          function saveUnit(store) {
            return store.enroll(target, child, 4);
          },
        );

        await database().runPromise(migrateOperations);

        await database().runPromise(migrateOperations);

        expectFacts(await readSaved(), [onlyChild]);
      },
      60000,
    );

    /** Ask OpenCode whether its installed tables are usable. */
    function checkTables() {
      return database().runPromise(answerOf(Effect.as(openCodeStore.check, "installed")));
    }

    test(
      "report a missing work table until the next migration",
      /** The check and the store both notice the loss, and a migration repairs it. */
      async function detectMissingTable() {
        await prepare();

        const before = await checkTables();

        await withStore(
          /** Remove the table behind the back of the store. */
          function dropWorkTable(_store, sql) {
            return sql`drop table tessera_work`;
          },
        );

        const dropped = await checkTables();

        const read = await withStore(
          /** Read from the missing table. */
          function readMissingTable(store) {
            return answerOf(store.read(target));
          },
        );

        await database().runPromise(migrateOperations);

        const repaired = await checkTables();

        expectFacts(
          {
            before,
            dropped,
            read,
            repaired,
          },
          {
            before: "installed",
            dropped: "Unavailable",
            read: "UnknownOutcome",
            repaired: "installed",
          },
        );
      },
      60000,
    );
  },
);
