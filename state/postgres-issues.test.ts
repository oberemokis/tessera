import { Effect, Result } from "effect";
import { SqlClient, type SqlConnection } from "effect/sql";
import { beforeEach, expect, test } from "vitest";
import { sha256 } from "../digest.ts";
import { savedIssue } from "../memory/repository-issue-fixture.ts";
import type { SavedIssue } from "../memory/repository-issue.ts";
import { beforeRunSources, migrate } from "./migrations.ts";
import { postgresSuite } from "./postgres-fixture.ts";
import { listIssueRuns, loadRunSource, loadRunStart, recordRunSource } from "./postgres-issues.ts";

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

  /** Tell whether the answer was denied. */
  readonly denied: boolean;
};

const fittingApprovals: StoredApproval[] = [
  {
    name: "an approval of the stored version",
    version: savedIssue().contentVersion,
    denied: false,
  },
  {
    name: "an approval without a version",
    version: null,
    denied: false,
  },
  {
    name: "a denied approval of another version",
    version: sha256("another content"),
    denied: true,
  },
];

/** Store one approval of an execution together with the version that it recorded. */
function* insertApproval(
  { projectId, runId, executionId }: ExecutionKey,
  { version, denied }: StoredApproval,
) {
  const sql = yield* SqlClient.SqlClient;

  const command = JSON.stringify({
    action: "approve",
  });

  yield* sql`insert into tessera_client_commands(
      project_id,actor_id,request_id,digest,run_id,execution_id,command,ticket,denied,
      content_version)
    values(${projectId},'ACTOR-lead',${`REQUEST-answer-${executionId}`},
      ${sha256("synthetic approval")},${runId},${executionId},
      ${command}::jsonb,'{}'::jsonb,${denied},${version})`;
}

/** Require the refusal of a source under one category. */
function expectRefusedSource(observed: Result.Result<unknown, unknown>, reason: string) {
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
            denied: false,
          }),
        );

        expectRefusedSource(await load(keyFor("a")), "Damaged");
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
  },
);
