import { randomUUID } from "node:crypto";
import { Deferred, Effect, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import { migrate } from "../state/migrations.ts";
import { type DatabaseFixture, postgresSuite } from "../state/postgres-fixture.ts";
import { startExecution } from "../state/postgres.ts";
import { allowTestStart } from "../state/start-fixture.ts";
import type { ChildIdentity } from "./claude-process.ts";
import { claudeOperations, claudeStore } from "./claude-store.ts";
import { RuntimeFailure, type SubmissionGuard, Target } from "./runtime.ts";

/** Build the operations of one target and its settings on one database client. */
type Bind = ReturnType<typeof claudeOperations>;

/** The configuration that a saved operation belongs to, besides its target. */
type Settings = Parameters<Bind>[1];

const targetFields = {
  projectId: "PROJECT-a",
  runId: "RUN-one",
  executionId: "EXEC-one",
  stageId: "STAGE-build",
  attemptId: "ATTEMPT-a",
  operationId: "OP-one",
  workspace: "left",
  snapshot: "tree",
};

/** Decode the target of the first operation, changed only where stated. */
function targetWith(changes: Partial<typeof targetFields>) {
  return S.decodeUnknownSync(Target)({
    ...targetFields,
    ...changes,
  });
}

const target = targetWith({});

const secondTarget = targetWith({
  attemptId: "ATTEMPT-b",
  operationId: "OP-two",
});

const thirdTarget = targetWith({
  attemptId: "ATTEMPT-c",
  operationId: "OP-three",
});

const settings: Settings = {
  executable: "/opt/claude",
  model: "haiku",
  tools: ["Read", "Write"],
  directory: "/work/left",
};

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

const session = randomUUID();

const otherSession = randomUUID();

const thirdSession = randomUUID();

const identity: ChildIdentity = {
  pid: 4321,
  startedAt: "Fri Dec 25 10:00:00 2026",
};

const otherIdentity: ChildIdentity = {
  pid: 4322,
  startedAt: "Fri Dec 25 10:00:01 2026",
};

/** What `lookup` gives right after a reservation. */
const reserved = {
  session,
  submitted: false,
  identity: null,
  stopping: false,
};

/** What `lookup` gives after the claim of the reservation. */
const claimed = {
  ...reserved,
  submitted: true,
};

/** What `read` shows of the reservation. */
const listed = {
  operationId: "OP-one",
  session,
  submitted: false,
};

/** A permit that allows the submission and writes nothing. */
const allowed: SubmissionGuard = Effect.succeed(true);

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

/** Answer `done` for a write that succeeded, or with the reason of its failure. */
function outcomeOf<Answer, Services>(write: Effect.Effect<Answer, RuntimeFailure, Services>) {
  return answerOf(Effect.as(write, "done"));
}

/** The observed facts equal the written ones. */
function expectFacts(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

test(
  "name the one table of the Claude adapter",
  /** Installation and recovery find the store by its adapter and its tables. */
  function listClaudeTable() {
    expectFacts(
      {
        adapter: claudeStore.adapter,
        tables: claudeStore.tables,
      },
      {
        adapter: "claude",
        tables: ["tessera_claude"],
      },
    );
  },
);

postgresSuite(
  "saved operations of the Claude adapter",
  /** A reservation, its claim and its process outlive the client that wrote them. */
  function keepClaudeOperations({ database }: DatabaseFixture) {
    /** Give one test the execution that the rows refer to, without the table of the adapter. */
    async function prepareExecution() {
      await database().runPromise(migrate);

      await database().runPromise(start);
    }

    /** Give one test the execution and the table of the adapter. */
    async function prepare() {
      await prepareExecution();

      await database().runPromise(claudeStore.migrate);
    }

    /** Run one program with operations bound to the current database client. */
    function withSql<Answer, Failure>(
      use: (bind: Bind, sql: SqlClient.SqlClient) => Effect.Effect<Answer, Failure>,
    ) {
      return database().runPromise(
        Effect.gen(
          /** Bind the operations to the database client before the program runs. */
          function* useOperations() {
            const sql = yield* SqlClient.SqlClient;

            return yield* use(claudeOperations(sql), sql);
          },
        ),
      );
    }

    /** List what installation and recovery see of one execution. */
    function readSaved(key: Parameters<typeof claudeStore.read>[0] = target) {
      return database().runPromise(answerOf(claudeStore.read(key)));
    }

    /** Look up the first operation as a later client does. */
    function lookupSaved() {
      return withSql(
        /** Ask with the unchanged target and settings. */
        function lookupFirst(bind) {
          return answerOf(bind(target, settings).lookup);
        },
      );
    }

    /** Reserve the first operation. */
    function reserveFirst() {
      return withSql(
        /** Save the session of the first operation. */
        function saveSession(bind) {
          return bind(target, settings).reserve(session);
        },
      );
    }

    /** Reserve the first operation and claim its submission. */
    async function claimFirst() {
      await reserveFirst();

      await withSql(
        /** Claim with a permit that allows it. */
        function claimSubmission(bind) {
          return bind(target, settings).claim(session, allowed);
        },
      );
    }

    /** Ask whether the installed table is usable. */
    function checkTable() {
      return database().runPromise(outcomeOf(claudeStore.check));
    }

    // 1. Migration

    test(
      "fail the check before the migration and keep the rows at the next one",
      /** The check passes only with the table, and a repeated installation changes nothing. */
      async function migrateTwice() {
        await prepareExecution();

        const before = await checkTable();
        await database().runPromise(claudeStore.migrate);
        const after = await checkTable();
        await reserveFirst();
        await database().runPromise(claudeStore.migrate);

        const tables = await withSql(
          /** Ask the database which of the adapter's tables exist. */
          function listTables(_bind, sql) {
            return sql<{
              /** Receive the name of one table. */
              readonly table_name: string;
            }>`select table_name from information_schema.tables
              where table_schema='public' and table_name like 'tessera_claude%'`;
          },
        );
        const saved = await readSaved();
        expectFacts(
          {
            before,
            after,
            tables,
            saved,
          },
          {
            before: "Unavailable",
            after: "done",
            tables: [
              {
                table_name: "tessera_claude",
              },
            ],
            saved: [listed],
          },
        );
      },
      60000,
    );

    // 2. Reserve

    test(
      "reserve one session that is not submitted",
      /** There is nothing before the reservation, and one row after it. */
      async function reserveOnce() {
        await prepare();

        const before = await lookupSaved();
        await reserveFirst();

        const found = await lookupSaved();
        const saved = await readSaved();
        expectFacts(
          {
            before,
            found,
            saved,
          },
          {
            before: undefined,
            found: reserved,
            saved: [listed],
          },
        );
      },
      60000,
    );

    test.each([
      {
        change: "with the same session",
        second: session,
      },
      {
        change: "with another session",
        second: otherSession,
      },
    ])(
      "refuse a second reservation of one operation $change",
      /** The first session stays. */
      async function refuseSecondReservation({ second }) {
        await prepare();
        await reserveFirst();

        const answer = await withSql(
          /** Reserve the operation again. */
          function reserveAgain(bind) {
            return outcomeOf(bind(target, settings).reserve(second));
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
            saved: [listed],
          },
        );
      },
      60000,
    );

    test(
      "refuse one session under two operations",
      /** The second operation can still reserve a session of its own. */
      async function refuseSharedSession() {
        await prepare();
        await reserveFirst();

        const answers = await withSql(
          /** Reserve the taken session and then a new one. */
          function reserveTakenSession(bind) {
            const operations = bind(secondTarget, settings);

            return Effect.all([
              outcomeOf(operations.reserve(session)),
              outcomeOf(operations.reserve(otherSession)),
            ]);
          },
        );

        expectFacts(answers, ["UnknownOutcome", "done"]);
      },
      60000,
    );

    // 3. Binding

    test.each([
      {
        field: "project",
        changedTarget: targetWith({
          projectId: "PROJECT-b",
        }),
        changedSettings: settings,
      },
      {
        field: "run",
        changedTarget: targetWith({
          runId: "RUN-two",
        }),
        changedSettings: settings,
      },
      {
        field: "execution",
        changedTarget: targetWith({
          executionId: "EXEC-two",
        }),
        changedSettings: settings,
      },
      {
        field: "directory",
        changedTarget: target,
        changedSettings: {
          ...settings,
          directory: "/work/right",
        } satisfies Settings,
      },
      {
        field: "executable",
        changedTarget: target,
        changedSettings: {
          ...settings,
          executable: "/usr/bin/claude",
        } satisfies Settings,
      },
      {
        field: "model",
        changedTarget: target,
        changedSettings: {
          ...settings,
          model: "sonnet",
        } satisfies Settings,
      },
      {
        field: "tools",
        changedTarget: target,
        changedSettings: {
          ...settings,
          tools: ["Read"],
        } satisfies Settings,
      },
    ])(
      "refuse a saved operation under another $field",
      /** Only the unchanged target and settings find the row. */
      async function refuseOtherBinding({ changedTarget, changedSettings }) {
        await prepare();
        await reserveFirst();

        const changed = await withSql(
          /** Look the operation up with the one changed field. */
          function lookupChanged(bind) {
            return answerOf(bind(changedTarget, changedSettings).lookup);
          },
        );

        const unchanged = await lookupSaved();
        expectFacts(
          {
            changed,
            unchanged,
          },
          {
            changed: "UnknownOutcome",
            unchanged: reserved,
          },
        );
      },
      60000,
    );

    // 4. Claim

    /** Create a table that stands for the audit of a permit. */
    function createAudit() {
      return withSql(
        /** Keep the audit beside the table of the adapter. */
        function createAuditTable(_bind, sql) {
          return sql`create table claude_audit(entry text not null)`;
        },
      );
    }

    /** Report a database error of a permit as the failure that a permit may have. */
    function unavailablePermit() {
      return new RuntimeFailure({
        reason: "Unavailable",
      });
    }

    /** Write one audit entry, as a permit does inside of the transaction of the claim. */
    function writeAudit(sql: SqlClient.SqlClient) {
      return sql`insert into claude_audit(entry) values('asked')`.pipe(
        Effect.mapError(unavailablePermit),
      );
    }

    /** Count the audit entries that were committed. */
    async function auditCount() {
      const entries = await withSql(
        /** Read the whole audit. */
        function readAudit(_bind, sql) {
          return sql`select entry from claude_audit`;
        },
      );

      return entries.length;
    }

    test(
      "claim a permitted submission",
      /** The claim shows for both readers of the row. */
      async function claimPermitted() {
        await prepare();

        await claimFirst();

        const found = await lookupSaved();
        const saved = await readSaved();
        expectFacts(
          {
            found,
            saved,
          },
          {
            found: claimed,
            saved: [
              {
                ...listed,
                submitted: true,
              },
            ],
          },
        );
      },
      60000,
    );

    test.each([
      {
        permit: "denies",

        /** Refuse the submission after the audit entry. */
        decide: function deny(sql: SqlClient.SqlClient): SubmissionGuard {
          return Effect.as(writeAudit(sql), false);
        },
        answer: "Denied",
        audits: 1,
      },
      {
        permit: "fails",

        /** Fail after the audit entry, which therefore has to be rolled back. */
        decide: function fail(sql: SqlClient.SqlClient): SubmissionGuard {
          const failure = new RuntimeFailure({
            reason: "Unavailable",
          });

          return Effect.andThen(writeAudit(sql), Effect.fail(failure));
        },
        // Every failure inside of the claim leaves its outcome unknown, as for OpenCode.
        answer: "UnknownOutcome",
        audits: 0,
      },
    ])(
      "leave the operation unsubmitted if the permit $permit",
      /** A later permitted claim still succeeds. */
      async function refuseUnpermittedClaim({ decide, answer, audits }) {
        await prepare();
        await reserveFirst();
        await createAudit();

        const refused = await withSql(
          /** Claim with the permit of this case. */
          function claimRefused(bind, sql) {
            return outcomeOf(bind(target, settings).claim(session, decide(sql)));
          },
        );

        const kept = await auditCount();
        const found = await lookupSaved();
        const later = await withSql(
          /** Claim again with a permit that allows it. */
          function claimLater(bind) {
            return outcomeOf(bind(target, settings).claim(session, allowed));
          },
        );
        expectFacts(
          {
            refused,
            kept,
            found,
            later,
          },
          {
            refused: answer,
            kept: audits,
            found: reserved,
            later: "done",
          },
        );
      },
      60000,
    );

    test(
      "refuse a second claim",
      /** The first claim stays. */
      async function refuseSecondClaim() {
        await prepare();
        await claimFirst();

        const answer = await withSql(
          /** Claim the submitted operation again. */
          function claimAgain(bind) {
            return outcomeOf(bind(target, settings).claim(session, allowed));
          },
        );

        const found = await lookupSaved();
        expectFacts(
          {
            answer,
            found,
          },
          {
            answer: "UnknownOutcome",
            found: claimed,
          },
        );
      },
      60000,
    );

    test(
      "let exactly one of two claims at the same time succeed",
      /** Both permits are asked before either claim writes, unless the store locks earlier. */
      async function raceForClaim() {
        await prepare();
        await reserveFirst();

        const answers = await withSql(
          /** Hold each permit until the other one was asked, or until the deadline. */
          function claimTwice(bind) {
            return Effect.gen(
              /** Share one gate between the two claims. */
              function* raceClaims() {
                const both = yield* Deferred.make<void>();

                let asked = 0;

                /** Count the asked permits and open the gate at the second one. */
                function arrive() {
                  asked += 1;

                  const open = asked === 2 ? Deferred.succeed(both, undefined) : Effect.void;

                  return open.pipe(
                    Effect.andThen(Effect.timeoutOption(Deferred.await(both), "2 seconds")),
                    Effect.as(true),
                  );
                }

                const permit = Effect.suspend(arrive);

                const operations = bind(target, settings);

                return yield* Effect.all(
                  [
                    outcomeOf(operations.claim(session, permit)),
                    outcomeOf(operations.claim(session, permit)),
                  ],
                  {
                    concurrency: 2,
                  },
                );
              },
            );
          },
        );

        const found = await lookupSaved();
        expectFacts(
          {
            answers: answers.toSorted(),
            found,
          },
          {
            answers: ["UnknownOutcome", "done"],
            found: claimed,
          },
        );
      },
      60000,
    );

    // 5. Caller transaction

    test(
      "refuse to write inside a transaction of the caller",
      /** The refused writes leave nothing behind and succeed outside the transaction. */
      async function refuseOpenTransaction() {
        await prepare();
        await claimFirst();
        await withSql(
          /** Leave a second operation reserved and unclaimed. */
          function reserveSecond(bind) {
            return bind(secondTarget, settings).reserve(otherSession);
          },
        );

        const observed = await withSql(
          /** Write inside a transaction, look at the rows and write again outside. */
          function writeInsideAndOutside(bind, sql) {
            const first = bind(target, settings);
            const second = bind(secondTarget, settings);
            const third = bind(thirdTarget, settings);

            const writes = Effect.all({
              reserve: outcomeOf(third.reserve(thirdSession)),
              claim: outcomeOf(second.claim(otherSession, allowed)),
              started: outcomeOf(first.started(session, identity)),
              stopping: outcomeOf(first.stopping(session)),
            });

            return Effect.all({
              inside: sql.withTransaction(writes),
              untouched: Effect.all([
                answerOf(first.lookup),
                answerOf(second.lookup),
                answerOf(third.lookup),
              ]),
              outside: writes,
            });
          },
        );

        expectFacts(observed, {
          inside: {
            reserve: "UnknownOutcome",
            claim: "UnknownOutcome",
            started: "UnknownOutcome",
            stopping: "UnknownOutcome",
          },
          untouched: [
            claimed,
            {
              ...reserved,
              session: otherSession,
            },
            undefined,
          ],
          outside: {
            reserve: "done",
            claim: "done",
            started: "done",
            stopping: "done",
          },
        });
      },
      60000,
    );

    // 6. Identity

    /** Try to save the identity of the first operation. */
    function startFirst(child: ChildIdentity) {
      return withSql(
        /** Save one identity and keep its outcome. */
        function saveIdentity(bind) {
          return outcomeOf(bind(target, settings).started(session, child));
        },
      );
    }

    test(
      "refuse an identity before the claim and save it after",
      /** An unsubmitted operation has no process. */
      async function saveIdentityAfterClaim() {
        await prepare();
        await reserveFirst();

        const early = await startFirst(identity);
        const unclaimed = await lookupSaved();
        await withSql(
          /** Claim the reserved operation. */
          function claimReserved(bind) {
            return bind(target, settings).claim(session, allowed);
          },
        );
        const late = await startFirst(identity);

        const found = await lookupSaved();
        expectFacts(
          {
            early,
            unclaimed,
            late,
            found,
          },
          {
            early: "UnknownOutcome",
            unclaimed: reserved,
            late: "done",
            found: {
              ...claimed,
              identity,
            },
          },
        );
      },
      60000,
    );

    test(
      "refuse a second identity and keep the first one",
      /** A process is saved once. */
      async function refuseSecondIdentity() {
        await prepare();
        await claimFirst();
        await startFirst(identity);

        const second = await startFirst(otherIdentity);

        const found = await lookupSaved();
        expectFacts(
          {
            second,
            found,
          },
          {
            second: "UnknownOutcome",
            found: {
              ...claimed,
              identity,
            },
          },
        );
      },
      60000,
    );

    test(
      "store no half of an identity",
      /** The table refuses either half alone and takes both together. */
      async function refuseHalfIdentity() {
        await prepare();
        await claimFirst();

        const stored = await withSql(
          /** Change the only row behind the back of the store. */
          function writeHalves(_bind, sql) {
            /** Tell that the database refused the statement. */
            function rejected() {
              return "rejected";
            }

            /** Tell that the database took the statement. */
            function accepted() {
              return "stored";
            }

            const outcomes = {
              onFailure: rejected,
              onSuccess: accepted,
            };

            return Effect.all([
              Effect.match(sql`update tessera_claude set pid = 4321`, outcomes),
              Effect.match(sql`update tessera_claude set pid_started = 'then'`, outcomes),
              Effect.match(
                sql`update tessera_claude set pid = 4321, pid_started = 'then'`,
                outcomes,
              ),
            ]);
          },
        );

        expectFacts(stored, ["rejected", "rejected", "stored"]);
      },
      60000,
    );

    // 7. Stopping

    /** Try to save the wish to stop the first operation. */
    function stopFirst() {
      return withSql(
        /** Save the wish and keep its outcome. */
        function saveWish(bind) {
          return outcomeOf(bind(target, settings).stopping(session));
        },
      );
    }

    test.each([
      {
        child: "without a saved identity",
        saved: null,
      },
      {
        child: "with a saved identity",
        saved: identity,
      },
    ])(
      "save the wish to stop twice for a child $child",
      /** Neither the session nor the identity changes. */
      async function stopTwice({ saved }) {
        await prepare();
        await claimFirst();

        if (saved !== null) {
          await startFirst(saved);
        }

        const answers = [await stopFirst(), await stopFirst()];

        const found = await lookupSaved();
        expectFacts(
          {
            answers,
            found,
          },
          {
            answers: ["done", "done"],
            found: {
              ...claimed,
              identity: saved,
              stopping: true,
            },
          },
        );
      },
      60000,
    );

    test(
      "refuse the wish to stop an unclaimed operation",
      /** The reservation stays as it was. */
      async function refuseEarlyStop() {
        await prepare();
        await reserveFirst();

        const answer = await stopFirst();

        const found = await lookupSaved();
        expectFacts(
          {
            answer,
            found,
          },
          {
            answer: "UnknownOutcome",
            found: reserved,
          },
        );
      },
      60000,
    );

    /** Run one write of an operation that names a session. */
    type SessionWrite = (
      operations: ReturnType<Bind>,
      named: string,
    ) => Effect.Effect<void, RuntimeFailure>;

    test.each([
      {
        name: "claim",

        /** Claim the submission with a permit that allows it. */
        write: function claim(operations: ReturnType<Bind>, named: string) {
          return operations.claim(named, allowed);
        } satisfies SessionWrite,
        isClaimed: false,
        before: reserved,
      },
      {
        name: "started",

        /** Save the identity of a child. */
        write: function started(operations: ReturnType<Bind>, named: string) {
          return operations.started(named, identity);
        } satisfies SessionWrite,
        isClaimed: true,
        before: claimed,
      },
      {
        name: "stopping",

        /** Save the wish to stop. */
        write: function stopping(operations: ReturnType<Bind>, named: string) {
          return operations.stopping(named);
        } satisfies SessionWrite,
        isClaimed: true,
        before: claimed,
      },
    ])(
      "refuse $name with another session or other settings",
      /** The row stays as it was, and the write with the right values succeeds afterwards. */
      async function refuseMisdirectedWrite({ write, isClaimed, before }) {
        await prepare();
        await (isClaimed ? claimFirst() : reserveFirst());

        const refused = await withSql(
          /** Miss the row once by its session and once by its model. */
          function missRow(bind) {
            const otherModel = bind(target, {
              ...settings,
              model: "sonnet",
            });

            return Effect.all([
              outcomeOf(write(bind(target, settings), otherSession)),
              outcomeOf(write(otherModel, session)),
            ]);
          },
        );

        const found = await lookupSaved();
        const later = await withSql(
          /** Repeat the write with the values of the row. */
          function writeAgain(bind) {
            return outcomeOf(write(bind(target, settings), session));
          },
        );
        expectFacts(
          {
            refused,
            found,
            later,
          },
          {
            refused: ["UnknownOutcome", "UnknownOutcome"],
            found: before,
            later: "done",
          },
        );
      },
      60000,
    );

    // 8. Isolation

    test(
      "show the operation only to its own run and execution",
      /** Recovery of other work never sees this operation. */
      async function isolateExecutions() {
        await prepare();
        await reserveFirst();

        const own = await readSaved();
        const otherRun = await readSaved(
          targetWith({
            runId: "RUN-two",
          }),
        );
        const otherExecution = await readSaved(
          targetWith({
            executionId: "EXEC-two",
          }),
        );

        expectFacts(
          {
            own,
            otherRun,
            otherExecution,
          },
          {
            own: [listed],
            otherRun: [],
            otherExecution: [],
          },
        );
      },
      60000,
    );

    test(
      "keep no column for a prompt or an answer",
      /** The whole list of columns has no place for either text. */
      async function listColumns() {
        await prepare();

        const columns = await withSql(
          /** Ask the database for the columns of the table. */
          function readColumns(_bind, sql) {
            return sql<{
              /** Receive the name of one column. */
              readonly column_name: string;
            }>`select column_name from information_schema.columns
              where table_schema='public' and table_name='tessera_claude'`;
          },
        );

        /** Take the name of one column. */
        function nameOf({ column_name }: (typeof columns)[number]) {
          return column_name;
        }

        expectFacts(columns.map(nameOf).toSorted(), [
          "binding",
          "execution_id",
          "operation_id",
          "pid",
          "pid_started",
          "project_id",
          "run_id",
          "session_id",
          "stopping",
          "submitted",
        ]);
      },
      60000,
    );

    // 9. Unavailable table

    test(
      "fail to read a table that is gone instead of showing no work",
      /** The rows are readable again as soon as the table is back. */
      async function refuseMissingTable() {
        await prepare();
        await reserveFirst();
        await withSql(
          /** Move the table away behind the back of the store. */
          function hideTable(_bind, sql) {
            return sql`alter table tessera_claude rename to tessera_claude_away`;
          },
        );

        const read = await readSaved();
        const found = await lookupSaved();
        const check = await checkTable();

        await withSql(
          /** Move the table back. */
          function restoreTable(_bind, sql) {
            return sql`alter table tessera_claude_away rename to tessera_claude`;
          },
        );
        const restored = await readSaved();
        expectFacts(
          {
            read,
            found,
            check,
            restored,
          },
          {
            read: "UnknownOutcome",
            found: "UnknownOutcome",
            check: "Unavailable",
            restored: [listed],
          },
        );
      },
      60000,
    );
  },
);
