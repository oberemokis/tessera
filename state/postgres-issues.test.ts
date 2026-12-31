import { Effect, Result, Schedule } from "effect";
import { SqlClient, type SqlConnection } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import { beforeEach, expect, test } from "vitest";
import { sha256 } from "../digest.ts";
import { savedIssue } from "../memory/repository-issue-fixture.ts";
import type { SavedIssue } from "../memory/repository-issue.ts";
import { beforeRunSources, migrate } from "./migrations.ts";
import { postgresSuite } from "./postgres-fixture.ts";
import { listIssueRuns, loadRunSource, loadRunStart, recordRunSource } from "./postgres-issues.ts";
import { removeRunSource } from "./postgres-source-removal.ts";

/** Name the execution that a source belongs to. */
type ExecutionKey = {
  /** Name the project of the run. */
  readonly projectId: string;

  /** Name the run. */
  readonly runId: string;

  /** Name the attempt of the run. */
  readonly executionId: string;
};

/** Describe the source of one execution. */
type RunSource = ExecutionKey & {
  /** Name who started the execution. */
  readonly actorId: string;

  /** Name the request that started it. */
  readonly requestId: string;

  /** Name the launch profile. */
  readonly profile: string;

  /** Supply the captured issue. */
  readonly source: SavedIssue;
};

/** Build the key of one run. */
function keyFor(run: string, projectId = "PROJECT-a"): ExecutionKey {
  return {
    projectId,
    runId: `RUN-${run}`,
    executionId: `EXEC-${run}`,
  };
}

/** Build the source of one run from a captured issue. */
function sourceFor(run: string, source = savedIssue(), projectId = "PROJECT-a"): RunSource {
  return {
    ...keyFor(run, projectId),
    actorId: "ACTOR-owner",
    requestId: `REQUEST-${run}`,
    profile: "default",
    source,
  };
}

/** Build a captured issue whose first quote is replaced. */
function quoting(quote: string) {
  const saved = savedIssue();

  const [first, ...others] = saved.statements;

  return savedIssue({
    statements: first
      ? [
          {
            ...first,
            quote,
          },
          ...others,
        ]
      : others,
  });
}

/** Name the sample issue, with some parts of the name replaced. */
function targetWith(changes: object = {}) {
  const { binding, issue } = savedIssue();

  return {
    installation: binding.binding.adapter,
    repositoryId: binding.repositoryId,
    number: issue.number,
    ...changes,
  };
}

/** Store the run, the execution and the first journal event that a source refers to. */
function* insertExecution({ projectId, runId, executionId }: ExecutionKey) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`insert into tessera_runs values(${projectId},${runId},1) on conflict do nothing`;

  yield* sql`insert into tessera_executions
    values(${projectId},${runId},${executionId},'running')`;

  // The time of this event is when the execution was created.
  yield* sql`insert into tessera_journal(
      project_id,run_id,execution_id,sequence,event_id,event)
    values(${projectId},${runId},${executionId},1,${`${projectId}-${executionId}`},'{}')`;
}

/** Describe the client command that one execution was started or answered with. */
type StoredCommand = {
  /** Name the run of the command. */
  readonly run: string;

  /** Supply the stored command. */
  readonly command: {
    /** Name the issue, if the command starts from one. */
    readonly issue?: string;
  };
};

/** Describe what the client commands say about an execution without a source. */
type SourcelessCase = {
  /** Name the stored commands. */
  readonly name: string;

  /** List the stored commands. */
  readonly commands: readonly StoredCommand[];

  /** Expect this category for the execution of the run `a`. */
  readonly expected:
    /** No command of the execution names an issue. */
    | "Absent"
    /** A command names an issue, so the source was removed. */
    | "Damaged";
};

const sourcelessCases: SourcelessCase[] = [
  {
    name: "a command that names an issue",
    commands: [
      {
        run: "a",
        command: {
          issue: "widgets-a#7",
        },
      },
    ],
    expected: "Damaged",
  },
  {
    name: "a command without an issue",
    commands: [
      {
        run: "a",
        command: {},
      },
    ],
    expected: "Absent",
  },
  {
    name: "no client command",
    commands: [],
    expected: "Absent",
  },
  {
    name: "an issue named for another execution",
    commands: [
      {
        run: "b",
        command: {
          issue: "widgets-a#7",
        },
      },
    ],
    expected: "Absent",
  },
];

/** Store one client command of an execution. */
function* insertCommand(
  { projectId, runId, executionId }: ExecutionKey,
  command: StoredCommand["command"],
) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`insert into tessera_client_commands(
      project_id,actor_id,request_id,digest,run_id,execution_id,command,ticket,denied)
    values(${projectId},'ACTOR-owner',${`REQUEST-${executionId}`},${sha256("synthetic command")},
      ${runId},${executionId},${JSON.stringify(command)}::jsonb,'{}'::jsonb,false)`;
}

/** Describe one stored answer to the plan of an execution. */
type StoredApproval = {
  /** Name the answer. */
  readonly name: string;

  /** Supply the content version that the answer recorded. */
  readonly version: string | null;

  /** Supply the digest of the record that the answer recorded. */
  readonly digest: string | null;

  /** Tell whether the answer was denied. */
  readonly denied: boolean;
};

/** Digest the record of the sample issue as the source table stores it. */
const storedDigest = sha256(JSON.stringify(savedIssue()));

const fittingApprovals: StoredApproval[] = [
  {
    name: "an approval of the stored record",
    version: savedIssue().contentVersion,
    digest: storedDigest,
    denied: false,
  },
  {
    name: "an approval without a version",
    version: null,
    digest: null,
    denied: false,
  },
  {
    name: "a denied approval of another version",
    version: sha256("another content"),
    digest: sha256("another record"),
    denied: true,
  },
];

/** Store one approval of an execution together with the content that it recorded. */
function* insertApproval(
  { projectId, runId, executionId }: ExecutionKey,
  { version, digest, denied }: StoredApproval,
) {
  const sql = yield* SqlClient.SqlClient;

  const command = JSON.stringify({
    action: "approve",
  });

  yield* sql`insert into tessera_client_commands(
      project_id,actor_id,request_id,digest,run_id,execution_id,command,ticket,denied,
      content_version,source_digest)
    values(${projectId},'ACTOR-lead',${`REQUEST-answer-${executionId}`},
      ${sha256("synthetic approval")},${runId},${executionId},
      ${command}::jsonb,'{}'::jsonb,${denied},${version},${digest})`;
}

/** Describe one request to remove the captured text of an execution. */
type Removal = ExecutionKey & {
  /** Name who removes the text. */
  readonly actorId: string;

  /** Name the request key of the removal. */
  readonly requestId: string;

  /** Say why the text is removed. */
  readonly reason: string;
};

/** Build the removal of one run, with some parts replaced. */
function removalOf(run: string, changes: Partial<Removal> = {}): Removal {
  return {
    ...keyFor(run),
    actorId: "ACTOR-owner",
    requestId: `REQUEST-remove-${run}`,
    reason: "The issue quoted a private address.",
    ...changes,
  };
}

/** Build a captured record with a quote and a content version of its own. */
function recordQuoting(quote: string): SavedIssue {
  return {
    ...quoting(quote),
    contentVersion: sha256(quote),
  };
}

/** Name the second execution of the run `a`, with a record of its own. */
function secondExecution(): RunSource {
  return {
    ...sourceFor("a", recordQuoting("A requirement of the second execution")),
    executionId: "EXEC-second",
    requestId: "REQUEST-second",
  };
}

/** Name the run `b` whose execution has the ID of the execution of the run `a`. */
function namesakeExecution(): RunSource {
  return {
    ...sourceFor("b", recordQuoting("A requirement of the other run")),
    executionId: sourceFor("a").executionId,
  };
}

/** Build the removal of the second execution of the run `a` under a request key. */
function removalOfSecondExecution(requestId: string) {
  return removalOf("a", {
    executionId: secondExecution().executionId,
    requestId,
  });
}

/** Build the removal of the run `b` under a request key. */
function removalOfNamesake(requestId: string) {
  return removalOf("b", {
    executionId: sourceFor("a").executionId,
    requestId,
  });
}

/** Pair the receipt of a repeated removal with the record that it removed. */
type RepeatedRemoval = {
  /** Supply the receipt that the repeat returned. */
  readonly receipt: unknown;

  /** Supply the record as it was captured. */
  readonly record: SavedIssue;
};

/** Require that every repeat named the version and the digest of its own record. */
function expectOwnReceipts(repeats: readonly RepeatedRemoval[]) {
  for (const { receipt, record } of repeats) {
    expect(receipt).toMatchObject({
      contentVersion: record.contentVersion,
      sourceDigest: sha256(JSON.stringify(record)),
    });
  }
}

/** Name the facts of the start that a removal leaves readable. */
function removalFreeStart(run: string) {
  return {
    actorId: "ACTOR-owner",
    requestId: `REQUEST-${run}`,
    profile: "default",
  };
}

/** Describe the removal columns that one direct write leaves in a row. */
type RemovalColumns = {
  /** Tell whether the text stays. */
  readonly keepsText: boolean;

  /** Tell whether a time of removal is set. */
  readonly timed: boolean;

  /** Name who removed the text. */
  readonly removedBy: string | null;

  /** Name the request key of the removal. */
  readonly request: string | null;

  /** Say why the text was removed. */
  readonly reason: string | null;
};

/** Hold every column of a removal, without the text. */
const completeRemoval: RemovalColumns = {
  keepsText: false,
  timed: true,
  removedBy: "ACTOR-owner",
  request: "REQUEST-remove-a",
  reason: "A reason.",
};

/** Change some columns of a complete removal. */
function removalWith(changes: Partial<RemovalColumns>): RemovalColumns {
  return {
    ...completeRemoval,
    ...changes,
  };
}

const inconsistentRemovals = [
  {
    state: "a removed row that still has text",
    columns: removalWith({
      keepsText: true,
    }),
  },
  {
    state: "a missing text without a removal",
    columns: removalWith({
      timed: false,
      removedBy: null,
      request: null,
      reason: null,
    }),
  },
  {
    state: "a removal without its time",
    columns: removalWith({
      timed: false,
    }),
  },
  {
    state: "a removal without its actor",
    columns: removalWith({
      removedBy: null,
    }),
  },
  {
    state: "a removal without its request",
    columns: removalWith({
      request: null,
    }),
  },
  {
    state: "a removal without its reason",
    columns: removalWith({
      reason: null,
    }),
  },
  {
    state: "an actor of a removal beside the text",
    columns: removalWith({
      keepsText: true,
      timed: false,
      request: null,
      reason: null,
    }),
  },
];

/** Count the statements that wait for a lock. */
type LockWaiters = {
  /** Count the waiting backends. */
  readonly waiting: number;
};

/** Wait until this many competing statements wait for a lock, and require that they do. */
const waitForWaiters = Effect.fn(
  /** Read the live lock table, which a transaction does not cache. */
  function* countWaiters(expected: number) {
    const sql = yield* SqlClient.SqlClient;

    /** Ask again until all of them wait. */
    function stillArriving([row]: readonly LockWaiters[]) {
      return row?.waiting !== expected;
    }

    const [row] = yield* sql<LockWaiters>`
      select count(distinct pid)::int as waiting from pg_locks where not granted`.pipe(
      Effect.repeat({
        while: stillArriving,
        schedule: Schedule.spaced(10),
        times: 200,
      }),
    );

    expectEqual(row?.waiting, expected);
  },
);

/** Name what one held transaction does while the competing work waits for it. */
type HeldWork<E, R> = {
  /** Take the locks and write what must stay uncommitted. */
  readonly prepare: Effect.Effect<unknown, E, R>;

  /** Count the statements that must wait before the release. */
  readonly waiters: number;

  /** Start the competing work. */
  readonly begin: () => void;
};

/** Prepare a transaction, start the competing work and release once all of it waits. */
const holdUntilWaiting = Effect.fn(
  /** Keep the preparation uncommitted in one transaction of the test. */
  function* holdTransaction<E, R>({ prepare, waiters, begin }: HeldWork<E, R>) {
    const sql = yield* SqlClient.SqlClient;

    /** Prepare before the work starts, so that no part of it finishes early. */
    function* prepareAndBegin() {
      yield* prepare;

      // The work starts outside this fiber, so that it does not share the transaction.
      yield* Effect.sync(begin);

      yield* waitForWaiters(waiters);
    }

    yield* sql.withTransaction(Effect.gen(prepareAndBegin));
  },
);

/** Name an effect that takes one lock for the transaction around it. */
type OneLock = Effect.Effect<void, SqlError, SqlClient.SqlClient>;

/** Lock the rows of all stored sources. */
const lockSources: OneLock = Effect.gen(
  /** Lock them as an update would. */
  function* lockRows() {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`select 1 from tessera_run_sources for update`;
  },
);

/** Lock every stored source, start two removals and release once both wait. */
function holdSources(begin: () => void) {
  return holdUntilWaiting({
    prepare: lockSources,
    waiters: 2,
    begin,
  });
}

/** Keep every reader of the stored commands waiting until this transaction ends. */
const lockCommands: OneLock = Effect.gen(
  /** Take the only table lock that also stops a read. */
  function* lockTable() {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`lock table tessera_client_commands in access exclusive mode`;
  },
);

/** Identify the advisory lock that the trigger of `pauseAfterUpdate` asks for. */
const updateLock = 1;

/** Let every later update of the sources wait at its end while `lockUpdates` holds the lock. */
const pauseAfterUpdate = Effect.gen(
  /** Add a trigger of the statement, which also fires if the update matched no row. */
  function* installPause() {
    const sql = yield* SqlClient.SqlClient;

    // The body is a string literal, where a bound parameter cannot stand.
    yield* sql.unsafe(`create function pause_after_update() returns trigger language plpgsql as
      'begin perform pg_advisory_xact_lock(${updateLock}); return null; end'`);

    yield* sql`create trigger pause_after_update after update on tessera_run_sources
      for each statement execute function pause_after_update()`;
  },
);

/** Keep every update behind `pauseAfterUpdate` waiting until this transaction ends. */
const lockUpdates: OneLock = Effect.gen(
  /** Take the lock that the trigger asks for. */
  function* lockTrigger() {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`select pg_advisory_xact_lock(${updateLock}::bigint)`;
  },
);

/** Take a lock, then write a started run, which stays uncommitted with the transaction. */
const writeStart = Effect.fn(
  /** Write the execution, its source and the command that names its issue. */
  function* writeRows(source: RunSource, lock: OneLock) {
    yield* lock;

    yield* Effect.fn(insertExecution)(source);

    yield* recordRunSource(source);

    yield* Effect.fn(insertCommand)(source, {
      issue: "widgets-a#7",
    });
  },
);

/** Commit a started run only once the work that was begun before the commit waits for this lock. */
function holdStart(source: RunSource, lock: OneLock, begin: () => void) {
  return holdUntilWaiting({
    prepare: writeStart(source, lock),
    waiters: 1,
    begin,
  });
}

/** Require that exactly one of two competing removals succeeded and the other one conflicted. */
function expectOneRemoval(results: readonly Result.Result<unknown, unknown>[]) {
  expect(results.filter(Result.isSuccess)).toHaveLength(1);

  expect(results.filter(Result.isFailure)).toMatchObject([
    {
      failure: {
        _tag: "RequestConflict",
      },
    },
  ]);
}

/** Name the event of one audit row. */
function eventOf(row: SqlConnection.Row) {
  return row["event"];
}

/** Build the audit row that an allowed removal of the first run leaves. */
function allowedRemovalRow(event: "write" | "replay") {
  return {
    project_id: "PROJECT-a",
    request_id: "REQUEST-remove-a",
    actor_id: "ACTOR-owner",
    action: "write.removeSource",
    target: "RUN-a:EXEC-a",
    policy: "client-v1",
    event,
    result: "allowed",
    reason: "allow",
  };
}

/** Require a successful operation. */
function expectSuccess(observed: Result.Result<unknown, unknown>) {
  expect(observed).toMatchObject({
    _tag: "Success",
  });
}

/** Require the refusal of a request that differs from the stored one. */
function expectConflict(observed: Result.Result<unknown, unknown>) {
  expect(observed).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "RequestConflict",
    },
  });
}

/** Require the refusal of a source under one category. */
function expectRefusedSource(observed: unknown, reason: string) {
  expect(observed).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "RunSourceRefused",
      reason,
    },
  });
}

/** Require an exact value. */
function expectEqual(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Require a failed operation. */
function expectFailure(observed: Result.Result<unknown, unknown>) {
  expect(observed).toMatchObject({
    _tag: "Failure",
  });
}

postgresSuite(
  "PostgreSQL migration of run sources",
  /** The migration keeps the commands that were stored before it. */
  function verifyRunSourceMigration({ database }) {
    test(
      "give the commands of the previous schema no content version",
      /** A command from before the migration recorded no version. */
      async function migrateOldCommands() {
        await database().runPromise(beforeRunSources);

        await database().runPromise(Effect.fn(insertExecution)(keyFor("a")));

        await database().runPromise(Effect.fn(insertCommand)(keyFor("a"), {}));

        await database().runPromise(migrate);

        const sql = await database().runPromise(SqlClient.SqlClient);

        expectEqual(
          await database().runPromise(sql`select content_version from tessera_client_commands`),
          [
            {
              content_version: null,
            },
          ],
        );
      },
    );
  },
);

postgresSuite(
  "PostgreSQL run sources",
  /** A source is stored once with its execution, read back exactly and listed by its issue. */
  function verifyRunSources({ database }) {
    beforeEach(
      /** Create the journal tables and the source table. */
      async function migrateSources() {
        await database().runPromise(migrate);
      },
    );

    /** Store the execution of a source, then the source. */
    async function store(source: RunSource) {
      await database().runPromise(Effect.fn(insertExecution)(source));

      await database().runPromise(recordRunSource(source));
    }

    /** Read the stored source of one execution, keeping its failure. */
    function load(key: ExecutionKey) {
      return database().runPromise(loadRunSource(key).pipe(Effect.result));
    }

    /** Read the captured issue of one execution that must load. */
    async function loadedSource(key: ExecutionKey) {
      return Result.getOrThrow(await load(key)).source;
    }

    /** Require the facts of the start beside the source. */
    function expectStart(observed: unknown, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    /** List the runs of one issue in one project. */
    function runsOf(projectId: string, target: ReturnType<typeof targetWith>) {
      return database().runPromise(listIssueRuns(projectId, target));
    }

    /** List the stored rows of the source table. */
    async function storedRows() {
      const sql = await database().runPromise(SqlClient.SqlClient);

      return database().runPromise(
        sql`select run_id,request_id from tessera_run_sources order by run_id`,
      );
    }

    test.each([
      {
        name: "plain text",
        source: savedIssue(),
      },
      {
        name: "a NUL character",
        source: quoting("before\u0000after"),
      },
      {
        name: "a character outside the basic plane",
        source: quoting("a widget 🧩 𝔘"),
      },
    ])(
      "load the recorded source with $name unchanged",
      /** The loaded record equals the captured one. */
      async function loadRecordedSource({ source }) {
        await store(sourceFor("a", source));

        expectStart(Result.getOrThrow(await load(keyFor("a"))), {
          actorId: "ACTOR-owner",
          requestId: "REQUEST-a",
          profile: "default",
        });

        expectEqual(await loadedSource(keyFor("a")), source);
      },
    );

    test.each([
      {
        part: "bytes",
        /** Change one byte of the stored record. */
        alter(sql: SqlClient.SqlClient) {
          return sql`update tessera_run_sources
            set source=set_byte(source,0,get_byte(source,0)#1) where run_id='RUN-a'`;
        },
      },
      {
        part: "digest",
        /** Replace the stored digest with the digest of other content. */
        alter(sql: SqlClient.SqlClient) {
          return sql`update tessera_run_sources
            set source_digest=${sha256("another content")} where run_id='RUN-a'`;
        },
      },
    ])(
      "refuse a stored source with changed $part",
      /** The altered row is refused, and the untouched one still loads. */
      async function refuseAlteredSource({ alter }) {
        await store(sourceFor("a"));

        await store(sourceFor("b"));

        const sql = await database().runPromise(SqlClient.SqlClient);

        await database().runPromise(alter(sql));

        expectFailure(await load(keyFor("a")));

        expectEqual(await loadedSource(keyFor("b")), savedIssue());
      },
    );

    test.each(sourcelessCases)(
      "report an execution without a source as $expected with $name",
      /** Both loaders report the same category. */
      async function judgeSourceless({ commands, expected }) {
        await database().runPromise(Effect.fn(insertExecution)(keyFor("a")));

        await database().runPromise(Effect.fn(insertExecution)(keyFor("b")));

        for (const { run, command } of commands) {
          await database().runPromise(Effect.fn(insertCommand)(keyFor(run), command));
        }

        expectRefusedSource(await load(keyFor("a")), expected);

        expectRefusedSource(
          await database().runPromise(loadRunStart(keyFor("a")).pipe(Effect.result)),
          expected,
        );
      },
    );

    test(
      "refuse a source that is not the approved one",
      /** The record is consistent in itself, and the approval names another version. */
      async function refuseUnapprovedSource() {
        await store(sourceFor("a"));

        expectEqual(await loadedSource(keyFor("a")), savedIssue());

        await database().runPromise(
          Effect.fn(insertApproval)(keyFor("a"), {
            name: "an approval of another version",
            version: sha256("another content"),
            digest: storedDigest,
            denied: false,
          }),
        );

        expectRefusedSource(await load(keyFor("a")), "Damaged");
      },
    );

    /** Store one approval of the run. */
    function approve(run: string, approval: StoredApproval) {
      return database().runPromise(Effect.fn(insertApproval)(keyFor(run), approval));
    }

    /** Overwrite the record of one run with other bytes that carry their own digest. */
    async function overwrite(run: string, record: string) {
      const sql = await database().runPromise(SqlClient.SqlClient);

      await database().runPromise(
        sql`update tessera_run_sources
          set source=${Buffer.from(record)},source_digest=${sha256(record)}
          where run_id=${`RUN-${run}`}`,
      );
    }

    /** Approve the record of one run as it was captured. */
    function approveStored(run: string) {
      return approve(run, {
        name: "an approval of the stored record",
        version: savedIssue().contentVersion,
        digest: storedDigest,
        denied: false,
      });
    }

    test(
      "refuse a record replaced under its approved version and load an untouched one",
      /** The replacement keeps the version and brings a digest of its own. */
      async function refuseReplacedRecord() {
        await store(sourceFor("a"));

        await store(sourceFor("b"));

        await approveStored("a");

        await approveStored("b");

        expectEqual(await loadedSource(keyFor("a")), savedIssue());

        await overwrite("a", JSON.stringify(quoting("Another requirement")));

        expectRefusedSource(await load(keyFor("a")), "Damaged");

        expectEqual(await loadedSource(keyFor("b")), savedIssue());
      },
    );

    test(
      "refuse a source whose approval names a version and no digest",
      /** An approval of the version alone does not say which record it accepted. */
      async function refuseApprovalWithoutDigest() {
        await store(sourceFor("a"));

        await store(sourceFor("b"));

        await approve("a", {
          name: "an approval without a digest",
          version: savedIssue().contentVersion,
          digest: null,
          denied: false,
        });

        await approveStored("b");

        expectRefusedSource(await load(keyFor("a")), "Damaged");

        expectEqual(await loadedSource(keyFor("b")), savedIssue());
      },
    );

    test.each([
      {
        layout: "as recorded",
        record: JSON.stringify(savedIssue()),
      },
      {
        layout: "in another layout",
        record: JSON.stringify(savedIssue(), null, 2),
      },
    ])(
      "give the digest of the bytes stored $layout",
      /** The digest is the stored one, not one of the decoded source written again. */
      async function giveStoredDigest({ record }) {
        await store(sourceFor("a"));

        await overwrite("a", record);

        const loaded = Result.getOrThrow(await load(keyFor("a")));

        expectEqual(loaded.digest, sha256(record));

        expectEqual(loaded.source, savedIssue());
      },
    );

    test.each(fittingApprovals)(
      "load the source after $name",
      /** Only an accepted approval with a version is compared. */
      async function loadApprovedSource(approval) {
        await store(sourceFor("a"));

        await database().runPromise(Effect.fn(insertApproval)(keyFor("a"), approval));

        expectEqual(await loadedSource(keyFor("a")), savedIssue());
      },
    );

    test(
      "record one source for each execution",
      /** A second source is refused, and the first row stays. */
      async function refuseSecondSource() {
        await store(sourceFor("a"));

        const second = {
          ...sourceFor("a", quoting("Another title")),
          requestId: "REQUEST-second",
        };

        expectFailure(await database().runPromise(recordRunSource(second).pipe(Effect.result)));

        expectEqual(await storedRows(), [
          {
            run_id: "RUN-a",
            request_id: "REQUEST-a",
          },
        ]);

        expectEqual(await loadedSource(keyFor("a")), savedIssue());
      },
    );

    test(
      "refuse a source without its execution",
      /** The same source is accepted once the execution exists. */
      async function requireExecution() {
        const source = sourceFor("a");

        expectFailure(await database().runPromise(recordRunSource(source).pipe(Effect.result)));

        expectEqual(await storedRows(), []);

        await store(source);

        expectEqual(await loadedSource(keyFor("a")), savedIssue());
      },
    );

    test(
      "leave neither execution nor source after a rolled back transaction",
      /** A later failure removes both rows, and a committed transaction keeps both. */
      async function rollBackTogether() {
        const sql = await database().runPromise(SqlClient.SqlClient);

        /** Store the execution and its source, then optionally fail. */
        function write(source: RunSource, fails: boolean) {
          return sql.withTransaction(
            Effect.gen(
              /** Keep both writes in one transaction. */
              function* writeBoth() {
                yield* Effect.fn(insertExecution)(source);

                yield* recordRunSource(source);

                if (fails) {
                  return yield* Effect.fail("interrupted");
                }
              },
            ),
          );
        }

        expectFailure(await database().runPromise(write(sourceFor("a"), true).pipe(Effect.result)));

        await database().runPromise(write(sourceFor("b"), false));

        expectStoredExecutions(
          await database().runPromise(sql`select run_id from tessera_executions`),
          [
            {
              run_id: "RUN-b",
            },
          ],
        );

        expectEqual(await storedRows(), [
          {
            run_id: "RUN-b",
            request_id: "REQUEST-b",
          },
        ]);
      },
    );

    /** Only the committed execution is stored. */
    function expectStoredExecutions(observed: readonly SqlConnection.Row[], expected: unknown) {
      expect(observed).toEqual(expected);
    }

    test(
      "list the runs of one issue in the order of their creation",
      /** Runs of another project, repository, installation or number are left out. */
      async function listByIssue() {
        const saved = savedIssue();

        await store(sourceFor("z"));

        await store(sourceFor("a"));

        await store(sourceFor("other-project", saved, "PROJECT-b"));

        await store(
          sourceFor(
            "other-repository",
            savedIssue({
              binding: {
                ...saved.binding,
                repositoryId: "999",
              },
            }),
          ),
        );

        await store(
          sourceFor(
            "other-installation",
            savedIssue({
              binding: {
                ...saved.binding,
                binding: {
                  ...saved.binding.binding,
                  adapter: "other-forge",
                },
              },
            }),
          ),
        );

        await store(
          sourceFor(
            "other-number",
            savedIssue({
              issue: {
                ...saved.issue,
                number: saved.issue.number + 1,
              },
            }),
          ),
        );

        expectEqual(await runsOf("PROJECT-a", targetWith()), [keyFor("z"), keyFor("a")]);

        expectEqual(await runsOf("PROJECT-b", targetWith()), [
          keyFor("other-project", "PROJECT-b"),
        ]);

        expectEqual(
          await runsOf(
            "PROJECT-a",
            targetWith({
              repositoryId: "999",
            }),
          ),
          [keyFor("other-repository")],
        );
      },
    );

    /** Ask to remove the text of one run, keeping the failure. */
    function remove(removal: Removal) {
      return database().runPromise(removeRunSource(removal).pipe(Effect.result));
    }

    /** Remove the text of a run where the removal must succeed. */
    async function removed(removal: Removal) {
      return Result.getOrThrow(await remove(removal));
    }

    /** Read what a removal writes into the row of one run. */
    async function removalRecord(run: string) {
      const sql = await database().runPromise(SqlClient.SqlClient);

      const rows = await database().runPromise(
        sql`select source is null as emptied,removed_by,removal_request,removal_reason,
            floor(extract(epoch from removed_at)*1000)::float8 as removed_at
          from tessera_run_sources where run_id=${`RUN-${run}`}`,
      );

      return rows[0];
    }

    /** Read the columns that a removal must leave as they are. */
    async function keptColumns(run: string) {
      const sql = await database().runPromise(SqlClient.SqlClient);

      return database().runPromise(
        sql`select actor_id,request_id,profile,installation,repository_id,issue_id,
            issue_number,content_version,source_digest,created_at
          from tessera_run_sources where run_id=${`RUN-${run}`}`,
      );
    }

    /** List the audit rows of removals. */
    async function removalAudit() {
      const sql = await database().runPromise(SqlClient.SqlClient);

      return database().runPromise(
        sql`select project_id,request_id,actor_id,action,target,policy,event,result,reason
          from tessera_audit where action='write.removeSource' order by event`,
      );
    }

    /** Require that the audit holds one removal that wrote, and no other removal row. */
    function expectOneWrite(rows: Awaited<ReturnType<typeof removalAudit>>) {
      const events = rows.map(eventOf);

      expectEqual(events, ["write"]);
    }

    /** Require one answer to the removal, and that it succeeded. */
    function expectSingleSuccess(results: readonly Awaited<ReturnType<typeof remove>>[]) {
      const successes = results.map(Result.isSuccess);

      expectEqual(successes, [true]);
    }

    /** Start removals while their rows are locked, so that they overlap. */
    async function removeAtOnce(removals: readonly Removal[]) {
      const pending: ReturnType<typeof remove>[] = [];

      /** Ask for every removal. */
      function begin() {
        pending.push(...removals.map(remove));
      }

      await database().runPromise(holdSources(begin));

      return Promise.all(pending);
    }

    test(
      "empty the captured text and keep its digest, version and issue",
      /** The approved run reads as removed, and the other run keeps its text. */
      async function removeApprovedSource() {
        await store(sourceFor("a"));

        await store(sourceFor("b"));

        await approveStored("a");

        const kept = await keptColumns("a");

        const receipt = await removed(removalOf("a"));

        const record = await removalRecord("a");

        expectEqual(receipt, {
          runId: "RUN-a",
          executionId: "EXEC-a",
          contentVersion: savedIssue().contentVersion,
          sourceDigest: storedDigest,
          removedAt: record?.["removed_at"],
        });

        expectEqual(record, {
          emptied: true,
          removed_by: "ACTOR-owner",
          removal_request: "REQUEST-remove-a",
          removal_reason: removalOf("a").reason,
          removed_at: expect.any(Number),
        });

        expectEqual(await keptColumns("a"), kept);

        expectRefusedSource(await load(keyFor("a")), "Removed");

        expectStart(await database().runPromise(loadRunStart(keyFor("a"))), removalFreeStart("a"));

        expectEqual(await runsOf("PROJECT-a", targetWith()), [keyFor("a"), keyFor("b")]);

        expectEqual(await loadedSource(keyFor("b")), savedIssue());
      },
    );

    test(
      "audit an allowed removal without its reason",
      /** The one row names who removed the text of which execution. */
      async function auditRemoval() {
        await store(sourceFor("a"));

        await removed(removalOf("a"));

        expectEqual(await removalAudit(), [allowedRemovalRow("write")]);
      },
    );

    test(
      "return the first receipt for a repeated removal",
      /** A lost answer can be asked for again, and nothing is written over the record. */
      async function repeatRemoval() {
        await store(sourceFor("a"));

        const first = await removed(removalOf("a"));

        const record = await removalRecord("a");

        const second = await removed(removalOf("a"));

        expectEqual(second, first);

        expectEqual(await removalRecord("a"), record);

        expectEqual(await removalAudit(), [
          allowedRemovalRow("replay"),
          allowedRemovalRow("write"),
        ]);
      },
    );

    test.each([
      {
        change: "another actor",
        changes: {
          actorId: "ACTOR-other",
        },
      },
      {
        change: "another request",
        changes: {
          requestId: "REQUEST-remove-again",
        },
      },
      {
        change: "another reason",
        changes: {
          reason: "Another reason.",
        },
      },
    ])(
      "refuse a second removal with $change",
      /** The first removal stays, and its own repeat still gets the receipt. */
      async function refuseOtherRemoval({ changes }) {
        await store(sourceFor("a"));

        const first = await removed(removalOf("a"));

        const record = await removalRecord("a");

        const other = await remove(removalOf("a", changes));

        expectConflict(other);

        expectEqual(await removed(removalOf("a")), first);

        expectEqual(await removalRecord("a"), record);
      },
    );

    test(
      "keep one removal when two actors ask at once",
      /** The row is locked, so the second removal sees the first one. */
      async function removeTogether() {
        await store(sourceFor("a"));

        const results = await removeAtOnce([
          removalOf("a"),
          removalOf("a", {
            actorId: "ACTOR-other",
            requestId: "REQUEST-remove-other",
          }),
        ]);

        expectOneRemoval(results);

        expectOneWrite(await removalAudit());
      },
    );

    test(
      "refuse a removal key that already removed the text of another execution",
      /** The key is one per actor, so a new key and another actor's key remove their texts. */
      async function refuseReusedRemovalKey() {
        await store(sourceFor("a"));

        await store(sourceFor("b"));

        await store(sourceFor("c"));

        const first = await removed(removalOf("a"));

        const reused = await remove(
          removalOf("b", {
            requestId: "REQUEST-remove-a",
          }),
        );

        expectConflict(reused);

        expectEqual(await loadedSource(keyFor("b")), savedIssue());

        expectEqual(await removed(removalOf("a")), first);

        await removed(removalOf("b"));

        await removed(
          removalOf("c", {
            actorId: "ACTOR-other",
            requestId: "REQUEST-remove-a",
          }),
        );
      },
    );

    test(
      "remove one text when one removal key asks for two executions at once",
      /** The key is locked, so the second removal sees what the first one removed. */
      async function reuseRemovalKeyTogether() {
        await store(sourceFor("a"));

        await store(sourceFor("b"));

        const results = await removeAtOnce([
          removalOf("a"),
          removalOf("b", {
            requestId: "REQUEST-remove-a",
          }),
        ]);

        expectOneRemoval(results);

        expectOneWrite(await removalAudit());
      },
    );

    /** Remove the text of the run `a`, whose start commits once the removal waits for this lock. */
    async function removeDuringStart(lock: OneLock) {
      const pending: ReturnType<typeof remove>[] = [];

      /** Ask for the removal. */
      function begin() {
        pending.push(remove(removalOf("a")));
      }

      await database().runPromise(holdStart(sourceFor("a"), lock, begin));

      return Promise.all(pending);
    }

    test(
      "remove a text whose start commits while the removal looks for it",
      /** A start that commits in between is no lost record, so its text is removed. */
      async function removeCommittedText() {
        const results = await removeDuringStart(lockCommands);

        expectSingleSuccess(results);

        expectEqual(await removalAudit(), [allowedRemovalRow("write")]);

        expectRefusedSource(await load(keyFor("a")), "Removed");
      },
    );

    test(
      "refuse a removal as absent when the start commits after its update",
      /** The text was not there yet, which is no conflict. The same request removes it later. */
      async function removeBeforeStart() {
        await database().runPromise(pauseAfterUpdate);

        const [result] = await removeDuringStart(lockUpdates);

        expectRefusedSource(result, "Absent");

        expectEqual(await removalAudit(), []);

        expectEqual(await loadedSource(keyFor("a")), savedIssue());

        await removed(removalOf("a"));

        expectOneWrite(await removalAudit());
      },
    );

    /**
     * Store the run, the execution and the source of a neighbor. No journal event is written,
     * because a neighbor may already hold its ID and sequence.
     */
    async function storeNeighbor(source: RunSource) {
      const { projectId, runId, executionId } = source;

      const sql = await database().runPromise(SqlClient.SqlClient);

      await database().runPromise(
        sql`insert into tessera_runs values(${projectId},${runId},1) on conflict do nothing`,
      );

      await database().runPromise(
        sql`insert into tessera_executions
          values(${projectId},${runId},${executionId},'running')`,
      );

      await database().runPromise(recordRunSource(source));
    }

    /** Store the run `a`, its second execution and the run that shares its execution ID. */
    async function storeNeighbors() {
      await store(sourceFor("a"));

      await storeNeighbor(secondExecution());

      await storeNeighbor(namesakeExecution());
    }

    /** Read every column of one execution, the captured text included. */
    async function wholeRow({ projectId, runId, executionId }: ExecutionKey) {
      const sql = await database().runPromise(SqlClient.SqlClient);

      return database().runPromise(
        sql`select * from tessera_run_sources
          where project_id=${projectId} and run_id=${runId} and execution_id=${executionId}`,
      );
    }

    test(
      "empty one execution and keep every column of its neighbors",
      /** A neighbor shares the run or the execution ID, and each is emptied only when asked. */
      async function removeBesideNeighbors() {
        await storeNeighbors();

        const second = await wholeRow(secondExecution());

        const namesake = await wholeRow(namesakeExecution());

        await removed(removalOf("a"));

        expectRefusedSource(await load(keyFor("a")), "Removed");

        expectEqual(await wholeRow(secondExecution()), second);

        expectEqual(await wholeRow(namesakeExecution()), namesake);

        await removed(removalOfSecondExecution("REQUEST-remove-second"));

        expectRefusedSource(await load(secondExecution()), "Removed");

        expectEqual(await wholeRow(namesakeExecution()), namesake);
      },
    );

    test(
      "refuse the key of a removal for a neighbor of the removed execution",
      /** Both neighbors keep their rows, and a key of their own removes each of them. */
      async function reuseKeyForNeighbor() {
        await storeNeighbors();

        await removed(removalOf("a"));

        const second = await wholeRow(secondExecution());

        const namesake = await wholeRow(namesakeExecution());

        const usedKey = removalOf("a").requestId;

        expectConflict(await remove(removalOfSecondExecution(usedKey)));

        expectConflict(await remove(removalOfNamesake(usedKey)));

        expectEqual(await wholeRow(secondExecution()), second);

        expectEqual(await wholeRow(namesakeExecution()), namesake);

        await removed(removalOfSecondExecution("REQUEST-remove-second"));

        await removed(removalOfNamesake("REQUEST-remove-b"));
      },
    );

    test(
      "repeat a removal and receive the receipt of its own record",
      /** Three records differ, and their executions share a run or an execution ID. */
      async function repeatBesideNeighbors() {
        await storeNeighbors();

        const removals = [
          {
            removal: removalOf("a"),
            record: sourceFor("a").source,
          },
          {
            removal: removalOfSecondExecution("REQUEST-remove-second"),
            record: secondExecution().source,
          },
          {
            removal: removalOfNamesake("REQUEST-remove-b"),
            record: namesakeExecution().source,
          },
        ];

        for (const { removal } of removals) {
          await removed(removal);
        }

        const repeats: RepeatedRemoval[] = [];

        for (const { removal, record } of removals) {
          repeats.push({
            receipt: await removed(removal),
            record,
          });
        }

        expectOwnReceipts(repeats);
      },
    );

    test(
      "report no source to remove for a run started without an issue",
      /** A run of the same project with a source can be removed. */
      async function removeMissingSource() {
        await database().runPromise(Effect.fn(insertExecution)(keyFor("a")));

        await database().runPromise(Effect.fn(insertCommand)(keyFor("a"), {}));

        await store(sourceFor("b"));

        expectRefusedSource(await remove(removalOf("a")), "Absent");

        await removed(removalOf("b"));
      },
    );

    test(
      "keep a removal and its request key inside one project",
      /** Both projects hold runs of the same names, and only the asked text goes. */
      async function removeInsideProject() {
        const other = quoting("A requirement of the second project");

        await store(sourceFor("a"));

        await store(sourceFor("b"));

        await store(sourceFor("a", other, "PROJECT-b"));

        await store(sourceFor("b", other, "PROJECT-b"));

        await removed(removalOf("a"));

        expectEqual(await loadedSource(keyFor("a", "PROJECT-b")), other);

        await removed(
          removalOf("b", {
            projectId: "PROJECT-b",
            requestId: "REQUEST-remove-a",
          }),
        );

        expectRefusedSource(await load(keyFor("b", "PROJECT-b")), "Removed");

        expectEqual(await loadedSource(keyFor("b")), savedIssue());
      },
    );

    test(
      "answer a repeated removal only in the project that removed the text",
      /** The second project has no such execution, so it learns nothing of the first one. */
      async function repeatAcrossProjects() {
        await store(sourceFor("a"));

        const first = await removed(removalOf("a"));

        const foreign = await remove(
          removalOf("a", {
            projectId: "PROJECT-b",
          }),
        );

        expectRefusedSource(foreign, "Absent");

        expectEqual(await removed(removalOf("a")), first);
      },
    );

    test(
      "remove a damaged record with its stored version and digest",
      /** The text goes although it can no longer be read. */
      async function removeDamagedRecord() {
        await store(sourceFor("a"));

        const sql = await database().runPromise(SqlClient.SqlClient);

        await database().runPromise(
          sql`update tessera_run_sources
            set source=set_byte(source,0,get_byte(source,0)#1) where run_id='RUN-a'`,
        );

        expectRefusedSource(await load(keyFor("a")), "Damaged");

        const receipt = await removed(removalOf("a"));

        expectEqual(receipt, {
          runId: "RUN-a",
          executionId: "EXEC-a",
          contentVersion: savedIssue().contentVersion,
          sourceDigest: storedDigest,
          removedAt: expect.any(Number),
        });

        expectRefusedSource(await load(keyFor("a")), "Removed");
      },
    );

    test(
      "refuse to remove a lost record of a run that named an issue",
      /** The refusal leaves no audit row, and a run beside it is removed. */
      async function removeLostRecord() {
        await store(sourceFor("a"));

        await store(sourceFor("b"));

        await database().runPromise(
          Effect.fn(insertCommand)(keyFor("a"), {
            issue: "widgets-a#7",
          }),
        );

        const sql = await database().runPromise(SqlClient.SqlClient);

        await database().runPromise(sql`delete from tessera_run_sources where run_id='RUN-a'`);

        expectRefusedSource(await remove(removalOf("a")), "Damaged");

        expectEqual(await removalAudit(), []);

        await removed(removalOf("b"));
      },
    );

    test(
      "keep the text when the audit row of its removal cannot be written",
      /** The removal and its audit row are one transaction. */
      async function removeWithoutAudit() {
        await store(sourceFor("a"));

        const sql = await database().runPromise(SqlClient.SqlClient);

        await database().runPromise(
          sql`alter table tessera_audit
            add constraint refused_removal check(action not like '%removeSource')`,
        );

        expectFailure(await remove(removalOf("a")));

        expectEqual(await loadedSource(keyFor("a")), savedIssue());

        await database().runPromise(sql`alter table tessera_audit drop constraint refused_removal`);

        await removed(removalOf("a"));

        expectRefusedSource(await load(keyFor("a")), "Removed");
      },
    );

    /** Write the removal columns of one run directly, past the store. */
    async function writeRemoval(run: string, columns: RemovalColumns) {
      const sql = await database().runPromise(SqlClient.SqlClient);

      const { keepsText, timed, removedBy, request, reason } = columns;

      return database().runPromise(
        sql`update tessera_run_sources
          set source=case when ${keepsText}::boolean then source end,
            removed_at=case when ${timed}::boolean then now() end,
            removed_by=${removedBy},removal_request=${request},removal_reason=${reason}
          where run_id=${`RUN-${run}`}`.pipe(Effect.result),
      );
    }

    test.each(inconsistentRemovals)(
      "let the database refuse $state",
      /** The same row accepts a complete removal without its text. */
      async function refuseInconsistentRow({ columns }) {
        await store(sourceFor("a"));

        expectFailure(await writeRemoval("a", columns));

        expectSuccess(await writeRemoval("a", completeRemoval));
      },
    );
  },
);
