import { Effect, Result } from "effect";
import { SqlClient, type SqlConnection } from "effect/sql";
import { expect, test } from "vitest";
import {
  beforeAcceptedEffects,
  beforeBrowserChecks,
  beforeClientCommands,
  beforeDecisions,
  beforeFeedbackReceipts,
  beforeHostOperations,
  beforeImports,
  beforeReviewRequests,
  beforeRunSources,
  beforeSourceBindings,
  beforeTriggers,
  beforeWebhookInbox,
  migrate,
  initialMigration,
} from "./migrations.ts";
import { sha256 } from "../digest.ts";
import { savedIssue } from "../memory/repository-issue-fixture.ts";
import { insertSourcedExecution } from "./run-source-fixture.ts";
import { startExecution } from "./postgres.ts";
import { recordRunSource } from "./postgres-issues.ts";
import { holdRestore, requireDatabase } from "./restore-hold.ts";
import { allowTestStart, denyTestStart } from "./start-fixture.ts";
import { postgresSuite } from "./postgres-fixture.ts";

import { auditHistory } from "./postgres-approvals.ts";

postgresSuite(
  "PostgreSQL journal",
  /** Journal writes respect authorization, run versions, and request ownership across retries and migrations. */
  function verifyPostgresJournal({ database, reconnect, backup }) {
    const start = {
      _tag: "StartExecution",
      schemaVersion: 1,
      projectId: "PROJECT-a",
      actorId: "ACTOR-a",
      requestId: "REQUEST-1",
      runId: "RUN-a",
      executionId: "EXEC-a",
      taskId: "TASK-a",
      expectedVersion: 0,
    };

    /** Submit a start request, allowing access by default, and return its receipt or failure. */
    function submit(input: unknown, authorize = allowTestStart) {
      return database().runPromise(startExecution(input, authorize).pipe(Effect.result));
    }

    /** Return journal events with execution status, receipts, run versions, and outbox identifiers. */
    const snapshot = () =>
      database().runPromise(
        Effect.gen(
          /** Join runs, executions, events, receipts, and outbox entries, sorting by run and sequence. */
          function* queryJournalRecords() {
            const sql = yield* SqlClient.SqlClient;

            return yield* sql`select r.run_id,r.version,e.execution_id,e.status,j.sequence,j.event,c.receipt,o.event_id
      from tessera_runs r join tessera_executions e using(project_id,run_id)
      join tessera_journal j using(project_id,run_id,execution_id)
      join tessera_receipts c using(event_id) join tessera_outbox o using(event_id)
      order by r.run_id,j.sequence`;
          },
        ),
      );

    /** Read the schema of the public tables by name, without the marker of a restored copy. */
    function* selectSchema() {
      const sql = yield* SqlClient.SqlClient;

      const columns = yield* sql`select table_name,column_name,data_type,udt_name,is_nullable,
        column_default,identity_generation from information_schema.columns
        where table_schema='public' and table_name<>'tessera_restore_hold'
        order by table_name,column_name`;

      const constraints = yield* sql`select c.conrelid::regclass::text as table_name,c.conname,
        pg_get_constraintdef(c.oid) as definition
        from pg_constraint c join pg_namespace n on n.oid=c.connamespace
        where n.nspname='public' order by table_name,c.conname`;

      const indexes = yield* sql`select tablename,indexname,indexdef from pg_indexes
        where schemaname='public' order by tablename,indexname`;

      return {
        columns,
        constraints,
        indexes,
      };
    }

    /** Read the complete rows that a restored copy of an earlier schema holds. */
    function* selectHeldRows() {
      const sql = yield* SqlClient.SqlClient;

      return {
        runs: yield* sql`select * from tessera_runs`,
        executions: yield* sql`select * from tessera_executions`,
        journal: yield* sql`select * from tessera_journal`,
        receipts: yield* sql`select * from tessera_receipts`,
        outbox: yield* sql`select * from tessera_outbox`,
        approvals: yield* sql`select * from tessera_approvals`,
      };
    }

    /** Store a start and a pending approval in an earlier schema. */
    async function seedHeldRows() {
      Result.getOrThrow(await submit(start));

      const sql = await database().runPromise(SqlClient.SqlClient);

      const scope = JSON.stringify({
        actorId: start.actorId,
      });

      await database().runPromise(
        sql`insert into tessera_approvals(project_id,approval_id,request_id,scope,status)
          values(${start.projectId},'APPROVAL-held','REQUEST-held',${scope}::jsonb,'pending')`,
      );
    }

    /** Require that the database refuses live use. */
    async function expectHeld() {
      await expect(database().runPromise(requireDatabase("live"))).rejects.toMatchObject({
        _tag: "GuidedBlocked",
        reason: "Uncertain",
      });
    }

    /** The upgraded copy equals the expected observations. */
    function expectRestored(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /** Name one published prefix of the migrations and what its upgrade still applies. */
    type RestoredPrefix = {
      /** Name the number of the last migration of the prefix. */
      readonly last: number;

      /** Build the schema of the prefix. */
      readonly build: typeof beforeImports;

      /** List the migrations that the upgrade applies. */
      readonly pending: readonly (readonly [number, string])[];
    };

    const afterHostOperations: RestoredPrefix["pending"] = [
      [7, "host_operations"],
      [8, "run_sources"],
      [9, "review_requests"],
      [10, "feedback_receipts"],
      [11, "webhook_inbox"],
      [12, "pending_decisions"],
      [13, "triggers"],
      [14, "browser_checks"],
      [15, "source_bindings"],
      [16, "accepted_effects"],
    ];

    test.each<RestoredPrefix>([
      {
        last: 5,
        build: beforeImports,
        pending: [[6, "imports"], ...afterHostOperations],
      },
      {
        last: 6,
        build: beforeHostOperations,
        pending: afterHostOperations,
      },
    ])(
      "upgrade a restored backup at migration $last to the schema of a new database",
      /** The held rows stay as they were, and the copy stays held after the upgrade. */
      async function upgradeRestoredPrefix({ build, pending }) {
        const restoreEmpty = backup();

        await database().runPromise(migrate);

        const fresh = await database().runPromise(Effect.gen(selectSchema));

        await restoreEmpty();

        await database().runPromise(build);

        await seedHeldRows();

        const held = await database().runPromise(Effect.gen(selectHeldRows));

        const restore = backup();

        await restore();

        // The control of the refusal below: the copy is usable until it is held.
        await database().runPromise(requireDatabase("live"));

        await database().runPromise(holdRestore);

        const applied = await database().runPromise(migrate);

        const repeated = await database().runPromise(migrate);

        expectRestored(applied, pending);

        expectRestored(repeated, []);

        expectRestored(await database().runPromise(Effect.gen(selectSchema)), fresh);

        expectRestored(await database().runPromise(Effect.gen(selectHeldRows)), held);

        await expectHeld();
      },
    );

    test(
      "preserve an existing run through the journal upgrade",
      /** The journal upgrade preserves an existing run at version 3. */
      async function preserveRunThroughUpgrade() {
        expectSingleInitialMigration(await database().runPromise(initialMigration), 1);

        const sql = await database().runPromise(SqlClient.SqlClient);

        await database().runPromise(sql`insert into tessera_runs values('PROJECT-a','RUN-old',3)`);

        expectUpgradeMigrations(await database().runPromise(migrate), [
          [2, "pending"],
          [3, "approvals"],
          [4, "artifacts"],
          [5, "client_commands"],
          [6, "imports"],
          [7, "host_operations"],
          [8, "run_sources"],
          [9, "review_requests"],
          [10, "feedback_receipts"],
          [11, "webhook_inbox"],
          [12, "pending_decisions"],
          [13, "triggers"],
          [14, "browser_checks"],
          [15, "source_bindings"],
          [16, "accepted_effects"],
        ]);

        expectOriginalRunVersion(
          await database().runPromise(sql`select version from tessera_runs where run_id='RUN-old'`),
          [
            {
              version: 3,
            },
          ],
        );
      },
    );

    /** Initial database setup applies exactly one migration. */
    function expectSingleInitialMigration(observed: unknown, expected: number) {
      expect(observed).toHaveLength(expected);
    }

    /** Upgrading from the initial schema applies every later migration in order. */
    function expectUpgradeMigrations(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /** The existing run retains version 3 after the journal upgrade. */
    function expectOriginalRunVersion(observed: readonly SqlConnection.Row[], expected: unknown) {
      expect(observed).toEqual(expected);
    }

    test(
      "preserve outstanding approvals while scoping their request keys to the actor",
      /** The upgrade preserves pending approvals and lets different actors reuse request keys. */
      async function scopeApprovalKeysByActor() {
        await database().runPromise(beforeClientCommands);

        const sql = await database().runPromise(SqlClient.SqlClient);

        /** Insert the actor's pending approval, returning its ID or no rows on conflict. */
        const open = (id: string, actorId: string) =>
          database().runPromise(
            sql`insert into tessera_approvals(project_id,approval_id,request_id,scope,status)
          values('PROJECT-a',${id},'REQUEST-shared',${JSON.stringify({
            actorId,
          })}::jsonb,'pending')
          on conflict do nothing returning approval_id`,
          );

        expectFirstApprovalCreated(await open("APPROVAL-old", "ACTOR-first"), 1);

        expectSharedRequestBlocked(await open("APPROVAL-new", "ACTOR-second"), 0);

        expectLaterMigrations(await database().runPromise(migrate), [
          [5, "client_commands"],
          [6, "imports"],
          [7, "host_operations"],
          [8, "run_sources"],
          [9, "review_requests"],
          [10, "feedback_receipts"],
          [11, "webhook_inbox"],
          [12, "pending_decisions"],
          [13, "triggers"],
          [14, "browser_checks"],
          [15, "source_bindings"],
          [16, "accepted_effects"],
        ]);

        expectSecondActorApproval(await open("APPROVAL-new", "ACTOR-second"), 1);

        expectSameActorDuplicateBlocked(await open("APPROVAL-copy", "ACTOR-first"), 0);

        const rows = await database().runPromise(
          sql`select approval_id,status from tessera_approvals order by approval_id`,
        );

        expectBothApprovalsPending(rows, [
          {
            approval_id: "APPROVAL-new",
            status: "pending",
          },
          {
            approval_id: "APPROVAL-old",
            status: "pending",
          },
        ]);
      },
    );

    /** Before migration, the first actor creates one pending approval. */
    function expectFirstApprovalCreated(observed: readonly SqlConnection.Row[], expected: number) {
      expect(observed).toHaveLength(expected);
    }

    /** Before migration, the shared request key blocks the second actor's approval. */
    function expectSharedRequestBlocked(observed: readonly SqlConnection.Row[], expected: number) {
      expect(observed).toHaveLength(expected);
    }

    /** The upgrade applies the approval key migration and every later one. */
    function expectLaterMigrations(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /** After migration, the second actor can reuse the same request key. */
    function expectSecondActorApproval(observed: readonly SqlConnection.Row[], expected: number) {
      expect(observed).toHaveLength(expected);
    }

    /** The first actor still cannot reuse the same approval request key. */
    function expectSameActorDuplicateBlocked(
      observed: readonly SqlConnection.Row[],
      expected: number,
    ) {
      expect(observed).toHaveLength(expected);
    }

    /** Both the original and new approvals remain pending after migration. */
    function expectBothApprovalsPending(observed: readonly SqlConnection.Row[], expected: unknown) {
      expect(observed).toEqual(expected);
    }

    test(
      "a denied start leaves only an audit record across restarts",
      /** A denied start leaves an audit record but no run after reconnection. */
      async function retainDeniedStartAudit() {
        await database().runPromise(migrate);

        expectUnauthorizedStart(await submit(start, denyTestStart), {
          failure: {
            _tag: "Unauthorized",
          },
        });

        await reconnect();

        const sql = await database().runPromise(SqlClient.SqlClient);

        expectNoRunAfterDenial(
          await database().runPromise(sql`select run_id from tessera_runs`),
          [],
        );

        const caller = {
          actorId: "ACTOR-audit",
          projectId: start.projectId,
          role: "auditor",
        };

        /** Read the start request's audit history under the supplied role, rejecting unauthorized access. */
        const read = (role: string) =>
          database().runPromise(
            auditHistory(
              start.requestId,
              Effect.succeed({
                ...caller,
                role,
              }),
            ),
          );

        await expectOperatorAuditDenial(read("operator"), "AuditForbidden");

        expectAuditorSeesDenial(await read("auditor"), [
          {
            reason: "grant",
            event: "start",
            result: "denied",
            actor_id: start.actorId,
          },
        ]);
      },
    );

    /** The start request fails because the actor lacks authorization. */
    function expectUnauthorizedStart(
      observed: Awaited<ReturnType<typeof submit>>,
      expected: object,
    ) {
      expect(observed).toMatchObject(expected);
    }

    /** After reconnection, the database contains no runs from the denied start. */
    function expectNoRunAfterDenial(observed: readonly SqlConnection.Row[], expected: readonly []) {
      expect(observed).toEqual(expected);
    }

    /** The operator cannot read the denied start's audit history. */
    async function expectOperatorAuditDenial(
      observed: Promise<readonly SqlConnection.Row[]>,
      expected: string,
    ) {
      await expect(observed).rejects.toMatchObject({
        _tag: expected,
      });
    }

    /** The auditor sees one denied start with the requesting actor and grant-related reason. */
    function expectAuditorSeesDenial(observed: readonly SqlConnection.Row[], expected: object) {
      expect(observed).toMatchObject(expected);
    }

    test(
      "persist a complete start and retain it across repeated migrations",
      /** Repeated migrations preserve the running execution, start event, receipt, and outbox entry. */
      async function preserveStartAcrossMigrations() {
        await database().runPromise(migrate);

        const lost = Result.getOrThrow(await submit(start));

        expectFirstStartReceipt(lost, {
          runId: "RUN-a",
          executionId: "EXEC-a",
          sequence: 1,
        });

        const before = await snapshot();

        expectCompleteStartRecord(before, [
          {
            version: 1,
            status: "running",
            receipt: lost,
            event_id: lost.eventId,
            event: {
              _tag: "ExecutionStarted",
              taskId: "TASK-a",
              sequence: 1,
            },
          },
        ]);

        expectNoPendingMigrations(await database().runPromise(migrate), []);

        expectUnchangedStartRecords(await snapshot(), before);
      },
    );

    /** The start receipt identifies the requested run and execution at sequence 1. */
    function expectFirstStartReceipt(observed: unknown, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    /** Version 1 links the running task's first event, receipt, and matching outbox entry. */
    function expectCompleteStartRecord(observed: readonly SqlConnection.Row[], expected: object) {
      expect(observed).toMatchObject(expected);
    }

    /** A second migration pass applies no migrations. */
    function expectNoPendingMigrations(observed: unknown, expected: readonly []) {
      expect(observed).toEqual(expected);
    }

    /** Repeating migration leaves all recorded start data unchanged. */
    function expectUnchangedStartRecords(
      observed: readonly SqlConnection.Row[],
      expected: readonly SqlConnection.Row[],
    ) {
      expect(observed).toEqual(expected);
    }

    test(
      "add the run sources to a version 7 database and keep its rows",
      /** The later migrations keep the stored start and create an empty table. */
      async function addRunSources() {
        await database().runPromise(beforeRunSources);

        Result.getOrThrow(await submit(start));

        const before = await snapshot();

        expectLaterMigrations(await database().runPromise(migrate), [
          [8, "run_sources"],
          [9, "review_requests"],
          [10, "feedback_receipts"],
          [11, "webhook_inbox"],
          [12, "pending_decisions"],
          [13, "triggers"],
          [14, "browser_checks"],
          [15, "source_bindings"],
          [16, "accepted_effects"],
        ]);

        expectUnchangedStartRecords(await snapshot(), before);

        const sql = await database().runPromise(SqlClient.SqlClient);

        expectNoRunSources(
          await database().runPromise(sql`select count(*)::int sources from tessera_run_sources`),
          [
            {
              sources: 0,
            },
          ],
        );
      },
    );

    /** A start stored before the upgrade gets no source. */
    function expectNoRunSources(observed: readonly SqlConnection.Row[], expected: unknown) {
      expect(observed).toEqual(expected);
    }

    test(
      "add the review receipts to a version 8 database and keep its rows",
      /** The later migrations keep the stored start and create an empty table. */
      async function addReviewRequests() {
        await database().runPromise(beforeReviewRequests);

        Result.getOrThrow(await submit(start));

        const before = await snapshot();

        expectLaterMigrations(await database().runPromise(migrate), [
          [9, "review_requests"],
          [10, "feedback_receipts"],
          [11, "webhook_inbox"],
          [12, "pending_decisions"],
          [13, "triggers"],
          [14, "browser_checks"],
          [15, "source_bindings"],
          [16, "accepted_effects"],
        ]);

        expectUnchangedStartRecords(await snapshot(), before);

        const sql = await database().runPromise(SqlClient.SqlClient);

        expectNoReviewRequests(
          await database().runPromise(
            sql`select count(*)::int receipts from tessera_review_requests`,
          ),
          [
            {
              receipts: 0,
            },
          ],
        );
      },
    );

    /** A start stored before the upgrade gets no review receipt. */
    function expectNoReviewRequests(observed: readonly SqlConnection.Row[], expected: unknown) {
      expect(observed).toEqual(expected);
    }

    test(
      "add the webhook inbox to a version 10 database and keep its rows",
      /** The later migrations keep the stored start, create empty tables and run once. */
      async function addWebhookInbox() {
        await database().runPromise(beforeWebhookInbox);

        Result.getOrThrow(await submit(start));

        const before = await snapshot();

        const applied = await database().runPromise(migrate);

        const sql = await database().runPromise(SqlClient.SqlClient);

        const added = await database().runPromise(sql`select
          (select count(*)::int from tessera_webhook_inbox) entries,
          (select count(*)::int from tessera_webhook_refusals) refusals,
          (select count(*)::int from tessera_webhook_gaps) gaps,
          (select count(*)::int from tessera_webhook_receivers) receivers`);

        expectWebhookUpgrade(
          {
            applied,
            kept: await snapshot(),
            added,
            repeated: await database().runPromise(migrate),
          },
          {
            applied: [
              [11, "webhook_inbox"],
              [12, "pending_decisions"],
              [13, "triggers"],
              [14, "browser_checks"],
              [15, "source_bindings"],
              [16, "accepted_effects"],
            ],
            kept: before,
            added: [
              {
                entries: 0,
                refusals: 0,
                gaps: 0,
                receivers: 0,
              },
            ],
            repeated: [],
          },
        );
      },
    );

    /** The upgrade applies each migration once, keeps the start and leaves the inbox empty. */
    function expectWebhookUpgrade(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    test(
      "add the pending decisions to a version 11 database and keep its rows",
      /** The later migrations keep the stored start, create an empty table and run once. */
      async function addPendingDecisions() {
        await database().runPromise(beforeDecisions);

        Result.getOrThrow(await submit(start));

        const before = await snapshot();

        const applied = await database().runPromise(migrate);

        const sql = await database().runPromise(SqlClient.SqlClient);

        const added = await database().runPromise(
          sql`select count(*)::int decisions from tessera_decisions`,
        );

        expectDecisionUpgrade(
          {
            applied,
            kept: await snapshot(),
            added,
            repeated: await database().runPromise(migrate),
          },
          {
            applied: [
              [12, "pending_decisions"],
              [13, "triggers"],
              [14, "browser_checks"],
              [15, "source_bindings"],
              [16, "accepted_effects"],
            ],
            kept: before,
            added: [
              {
                decisions: 0,
              },
            ],
            repeated: [],
          },
        );
      },
    );

    /** The upgrade applies each migration once, keeps the start and leaves the table empty. */
    function expectDecisionUpgrade(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    test(
      "add the trigger store to a version 12 database and keep its rows",
      /** The later migrations keep the stored start, create empty tables and run once. */
      async function addTriggers() {
        await database().runPromise(beforeTriggers);

        Result.getOrThrow(await submit(start));

        const before = await snapshot();

        const applied = await database().runPromise(migrate);

        const sql = await database().runPromise(SqlClient.SqlClient);

        const added = await database().runPromise(sql`select
          (select count(*)::int from tessera_trigger_claims) claims,
          (select count(*)::int from tessera_trigger_evidence) evidence,
          (select count(*)::int from tessera_trigger_decisions) decisions,
          (select is_called from tessera_trigger_reads) numbered`);

        expectTriggerUpgrade(
          {
            applied,
            kept: await snapshot(),
            added,
            repeated: await database().runPromise(migrate),
          },
          {
            applied: [
              [13, "triggers"],
              [14, "browser_checks"],
              [15, "source_bindings"],
              [16, "accepted_effects"],
            ],
            kept: before,
            added: [
              {
                claims: 0,
                evidence: 0,
                decisions: 0,
                numbered: false,
              },
            ],
            repeated: [],
          },
        );
      },
    );

    /** The upgrade applies each migration once, keeps the start and leaves the store empty. */
    function expectTriggerUpgrade(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    test(
      "add the browser checks to a version 13 database and keep its rows",
      /** The later migrations keep the stored start, create an empty table and run once. */
      async function addBrowserChecks() {
        await database().runPromise(beforeBrowserChecks);

        Result.getOrThrow(await submit(start));

        const before = await snapshot();

        const applied = await database().runPromise(migrate);

        const sql = await database().runPromise(SqlClient.SqlClient);

        const added = await database().runPromise(
          sql`select count(*)::int checks from tessera_browser_checks`,
        );

        expectBrowserUpgrade(
          {
            applied,
            kept: await snapshot(),
            added,
            repeated: await database().runPromise(migrate),
          },
          {
            applied: [
              [14, "browser_checks"],
              [15, "source_bindings"],
              [16, "accepted_effects"],
            ],
            kept: before,
            added: [
              {
                checks: 0,
              },
            ],
            repeated: [],
          },
        );
      },
    );

    /** The upgrade applies each migration once, keeps the start and leaves the table empty. */
    function expectBrowserUpgrade(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    test(
      "add the feedback receipts to a version 9 database and keep its rows",
      /** The later migrations keep the stored start and create an empty table. */
      async function addFeedbackReceipts() {
        await database().runPromise(beforeFeedbackReceipts);

        Result.getOrThrow(await submit(start));

        const before = await snapshot();

        expectLaterMigrations(await database().runPromise(migrate), [
          [10, "feedback_receipts"],
          [11, "webhook_inbox"],
          [12, "pending_decisions"],
          [13, "triggers"],
          [14, "browser_checks"],
          [15, "source_bindings"],
          [16, "accepted_effects"],
        ]);

        expectUnchangedStartRecords(await snapshot(), before);

        const sql = await database().runPromise(SqlClient.SqlClient);

        expectNoFeedbackReceipts(
          await database().runPromise(
            sql`select count(*)::int receipts from tessera_feedback_receipts`,
          ),
          [
            {
              receipts: 0,
            },
          ],
        );
      },
    );

    /** A start stored before the upgrade gets no feedback receipt. */
    function expectNoFeedbackReceipts(observed: readonly SqlConnection.Row[], expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /** Describe one stored approval command from before approvals recorded a digest. */
    type StoredAnswer = {
      /** Name the run that was answered. */
      readonly run: string;

      /** Name the request of the answer. */
      readonly request: string;

      /** Supply the content version that the answer recorded. */
      readonly version: string | null;

      /** Tell whether the answer was denied. */
      readonly denied: boolean;

      /** Name the project of the run, when it is not the one of the usual start. */
      readonly project?: string;

      /** Name the answered execution, when it is not the first one of the run. */
      readonly execution?: string;
    };

    /** Store one execution and the captured issue that it started from. */
    function insertSourceExecution(
      run: string,
      source: ReturnType<typeof savedIssue>,
      project: string = start.projectId,
    ) {
      return insertSourcedExecution({
        projectId: project,
        actorId: start.actorId,
        run,
        source,
      });
    }

    /** Store another execution of a stored run together with its own captured issue. */
    function* insertSecondExecution(run: string, source: ReturnType<typeof savedIssue>) {
      const sql = yield* SqlClient.SqlClient;

      const runId = `RUN-${run}`;

      const executionId = `EXEC-${run}-second`;

      yield* sql`insert into tessera_executions
        values(${start.projectId},${runId},${executionId},'running')`;

      yield* recordRunSource({
        projectId: start.projectId,
        runId,
        executionId,
        actorId: start.actorId,
        requestId: `REQUEST-${run}-second`,
        profile: "default",
        source,
      });
    }

    /** Store one approval command with the columns of the previous schema. */
    function* insertEarlierAnswer({
      run,
      request,
      version,
      denied,
      project = start.projectId,
      execution = `EXEC-${run}`,
    }: StoredAnswer) {
      const sql = yield* SqlClient.SqlClient;

      const command = JSON.stringify({
        action: "approve",
      });

      yield* sql`insert into tessera_client_commands(
          project_id,actor_id,request_id,digest,run_id,execution_id,command,ticket,denied,
          content_version)
        values(${project},'ACTOR-lead',${request},${sha256("synthetic approval")},
          ${`RUN-${run}`},${execution},${command}::jsonb,'{}'::jsonb,${denied},${version})`;
    }

    test(
      "give earlier approvals the digest of the record whose version they accepted",
      /** A denied answer, another version and a missing version leave the digest empty. */
      async function backfillApprovalDigests() {
        await database().runPromise(beforeSourceBindings);

        const captured = savedIssue();

        // The version is the same and the stored bytes differ, so each row needs its own digest.
        const shorter = savedIssue({
          statements: captured.statements.slice(0, 2),
        });

        for (const [run, source] of [
          ["a", captured],
          ["b", captured],
          ["c", shorter],
          ["d", captured],
        ] as const) {
          await database().runPromise(insertSourceExecution(run, source));
        }

        const version = captured.contentVersion;

        const answers: readonly StoredAnswer[] = [
          {
            run: "a",
            request: "REQUEST-approve-a",
            version,
            denied: false,
          },
          {
            run: "a",
            request: "REQUEST-denied-a",
            version,
            denied: true,
          },
          {
            run: "b",
            request: "REQUEST-approve-b",
            version: sha256("another content"),
            denied: false,
          },
          {
            run: "c",
            request: "REQUEST-approve-c",
            version,
            denied: false,
          },
          {
            run: "d",
            request: "REQUEST-approve-d",
            version: null,
            denied: false,
          },
        ];

        for (const answer of answers) {
          await database().runPromise(Effect.fn(insertEarlierAnswer)(answer));
        }

        expectLaterMigrations(await database().runPromise(migrate), [
          [15, "source_bindings"],
          [16, "accepted_effects"],
        ]);

        const sql = await database().runPromise(SqlClient.SqlClient);

        expectBackfilledDigests(
          await database().runPromise(
            sql`select request_id,source_digest from tessera_client_commands
              order by request_id collate "C"`,
          ),
          [
            {
              request_id: "REQUEST-approve-a",
              source_digest: sha256(JSON.stringify(captured)),
            },
            {
              request_id: "REQUEST-approve-b",
              source_digest: null,
            },
            {
              request_id: "REQUEST-approve-c",
              source_digest: sha256(JSON.stringify(shorter)),
            },
            {
              request_id: "REQUEST-approve-d",
              source_digest: null,
            },
            {
              request_id: "REQUEST-denied-a",
              source_digest: null,
            },
          ],
        );
      },
    );

    /** Only an accepted approval of the present version names the record. */
    function expectBackfilledDigests(observed: readonly SqlConnection.Row[], expected: unknown) {
      expect(observed).toEqual(expected);
    }

    test(
      "take the digest of an earlier approval from its own project and execution",
      /** Every record has the approved version, so only the keys tell the records apart. */
      async function backfillOwnRecordDigests() {
        await database().runPromise(beforeSourceBindings);

        const captured = savedIssue();

        const shorter = savedIssue({
          statements: captured.statements.slice(0, 2),
        });

        const shortest = savedIssue({
          statements: captured.statements.slice(0, 1),
        });

        await database().runPromise(insertSourceExecution("a", captured));

        await database().runPromise(insertSourceExecution("a", shorter, "PROJECT-other"));

        await database().runPromise(Effect.fn(insertSecondExecution)("a", shortest));

        const approval = {
          run: "a",
          version: captured.contentVersion,
          denied: false,
        };

        const answers: readonly StoredAnswer[] = [
          {
            ...approval,
            request: "REQUEST-approve-a",
          },
          {
            ...approval,
            request: "REQUEST-approve-other",
            project: "PROJECT-other",
          },
          {
            ...approval,
            request: "REQUEST-approve-second",
            execution: "EXEC-a-second",
          },
        ];

        for (const answer of answers) {
          await database().runPromise(Effect.fn(insertEarlierAnswer)(answer));
        }

        expectLaterMigrations(await database().runPromise(migrate), [
          [15, "source_bindings"],
          [16, "accepted_effects"],
        ]);

        const sql = await database().runPromise(SqlClient.SqlClient);

        expectBackfilledDigests(
          await database().runPromise(
            sql`select request_id,source_digest from tessera_client_commands
              order by request_id collate "C"`,
          ),
          [
            {
              request_id: "REQUEST-approve-a",
              source_digest: sha256(JSON.stringify(captured)),
            },
            {
              request_id: "REQUEST-approve-other",
              source_digest: sha256(JSON.stringify(shorter)),
            },
            {
              request_id: "REQUEST-approve-second",
              source_digest: sha256(JSON.stringify(shortest)),
            },
          ],
        );
      },
    );

    /** Store another run whose execution has the ID of the execution of the run `a`. */
    function* insertNamesakeExecution(source: ReturnType<typeof savedIssue>) {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`insert into tessera_runs values(${start.projectId},'RUN-b',1)`;

      yield* sql`insert into tessera_executions
        values(${start.projectId},'RUN-b','EXEC-a','running')`;

      yield* recordRunSource({
        projectId: start.projectId,
        runId: "RUN-b",
        executionId: "EXEC-a",
        actorId: start.actorId,
        requestId: "REQUEST-b",
        profile: "default",
        source,
      });
    }

    test(
      "give two runs that share an execution ID the digest of their own record",
      /** Both records have the approved version, so only the run tells them apart. */
      async function backfillNamesakeDigests() {
        await database().runPromise(beforeSourceBindings);

        const captured = savedIssue();

        const shorter = savedIssue({
          statements: captured.statements.slice(0, 2),
        });

        await database().runPromise(insertSourceExecution("a", captured));

        await database().runPromise(Effect.fn(insertNamesakeExecution)(shorter));

        const approval = {
          version: captured.contentVersion,
          denied: false,
          execution: "EXEC-a",
        };

        const answers: readonly StoredAnswer[] = [
          {
            ...approval,
            run: "a",
            request: "REQUEST-approve-a",
          },
          {
            ...approval,
            run: "b",
            request: "REQUEST-approve-b",
          },
        ];

        for (const answer of answers) {
          await database().runPromise(Effect.fn(insertEarlierAnswer)(answer));
        }

        await database().runPromise(migrate);

        const sql = await database().runPromise(SqlClient.SqlClient);

        expectBackfilledDigests(
          await database().runPromise(
            sql`select request_id,source_digest from tessera_client_commands
              order by request_id collate "C"`,
          ),
          [
            {
              request_id: "REQUEST-approve-a",
              source_digest: sha256(JSON.stringify(captured)),
            },
            {
              request_id: "REQUEST-approve-b",
              source_digest: sha256(JSON.stringify(shorter)),
            },
          ],
        );
      },
    );

    test(
      "only one writer advances a run at the expected version",
      /** Only one competing start advances the run from version 1 to version 2. */
      async function raceStartsAtSameVersion() {
        await database().runPromise(migrate);

        Result.getOrThrow(await submit(start));

        /** Submit a start with distinct request and execution IDs expecting version 1. */
        function submitCompetingStart(key: string) {
          return submit({
            ...start,
            requestId: `REQUEST-${key}`,
            executionId: `EXEC-${key}`,
            expectedVersion: 1,
          });
        }

        /** Submit both competing run identities in the same order. */
        function competingStarts() {
          return ["b", "c"].map(submitCompetingStart);
        }

        const race = await Promise.all(competingStarts());

        /** Retain all commands that acquired a run. */
        function successfulStarts() {
          return race.filter(Result.isSuccess);
        }

        expectSingleWinningStart(successfulStarts(), 1);

        /** Extract the failure from a rejected competing start. */
        function competingStartFailure(
          r: Extract<
            (typeof race)[number],
            {
              /** Only a failed command carries a conflict. */
              readonly _tag: "Failure";
            }
          >,
        ) {
          return r.failure;
        }

        /** Compare the failures returned by competing commands. */
        function rejectedStarts() {
          return race.filter(Result.isFailure).map(competingStartFailure);
        }

        expectVersionTwoConflict(rejectedStarts(), [
          {
            _tag: "VersionConflict",
            actualVersion: 2,
          },
        ]);

        expectTwoJournalEvents(await snapshot(), [
          {
            sequence: 1,
            version: 2,
          },
          {
            sequence: 2,
            version: 2,
          },
        ]);
      },
    );

    /** Exactly one of the two competing start requests succeeds. */
    function expectSingleWinningStart(
      observed: readonly Result.Success<unknown, unknown>[],
      expected: number,
    ) {
      expect(observed).toHaveLength(expected);
    }

    /** The losing start reports a version conflict with actual run version 2. */
    function expectVersionTwoConflict(observed: unknown, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    /** The run reaches version 2 with exactly two events at sequences 1 and 2. */
    function expectTwoJournalEvents(observed: readonly SqlConnection.Row[], expected: object) {
      expect(observed).toMatchObject(expected);
    }

    test(
      "replay the original receipt after the run advances and recheck access",
      /** After the run advances, receipt replay still requires authorization and matching request details. */
      async function recheckAccessBeforeReceiptReplay() {
        await database().runPromise(migrate);

        const lost = Result.getOrThrow(await submit(start));

        Result.getOrThrow(
          await submit({
            ...start,
            requestId: "REQUEST-next",
            executionId: "EXEC-next",
            expectedVersion: 1,
          }),
        );

        expectOriginalReceiptReplay(
          Result.getOrThrow(
            await submit({
              ...start,
            }),
          ),
          lost,
        );

        expectUnauthorizedRetryDenied(await submit(start, denyTestStart), {
          failure: {
            _tag: "Unauthorized",
          },
        });

        expectChangedTaskConflict(
          await submit({
            ...start,
            taskId: "TASK-other",
          }),
          {
            failure: {
              _tag: "RequestConflict",
            },
          },
        );

        expectUnchangedJournalAfterRetries(await snapshot(), [
          {
            sequence: 1,
            version: 2,
          },
          {
            sequence: 2,
            version: 2,
          },
        ]);
      },
    );

    /** An authorized retry returns the original receipt after the run advances. */
    function expectOriginalReceiptReplay(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /** A retry without access fails authorization despite the existing receipt. */
    function expectUnauthorizedRetryDenied(
      observed: Awaited<ReturnType<typeof submit>>,
      expected: object,
    ) {
      expect(observed).toMatchObject(expected);
    }

    /** Reusing the request key for another task triggers a request conflict. */
    function expectChangedTaskConflict(
      observed: Awaited<ReturnType<typeof submit>>,
      expected: object,
    ) {
      expect(observed).toMatchObject(expected);
    }

    /** Retries leave the run at version 2 with only sequences 1 and 2. */
    function expectUnchangedJournalAfterRetries(
      observed: readonly SqlConnection.Row[],
      expected: object,
    ) {
      expect(observed).toMatchObject(expected);
    }

    test(
      "concurrent retries share one result and the request key is scoped to project and actor",
      /** Concurrent retries share one receipt, while different projects or actors can reuse request keys. */
      async function shareReceiptsWithinRequestScope() {
        expectEveryMigration(await database().runPromise(migrate), 16);

        const command = {
          ...start,
          runId: "RUN-retry",
          executionId: "EXEC-retry",
          requestId: "REQUEST-retry",
        };

        const receipts = await Promise.all([submit(command), submit(command)]);

        expectSharedRetryReceipt(Result.getOrThrow(receipts[0]), Result.getOrThrow(receipts[1]));

        Result.getOrThrow(
          await submit({
            ...command,
            projectId: "PROJECT-b",
          }),
        );

        Result.getOrThrow(
          await submit({
            ...command,
            actorId: "ACTOR-b",
            runId: "RUN-other",
            executionId: "EXEC-other",
          }),
        );

        /** Return whether the row's run ID matches the retried command's run ID. */
        function matchesRetryRun(row: Awaited<ReturnType<typeof snapshot>>[number]) {
          return row.run_id === "RUN-retry";
        }

        /** Count all stored rows belonging to the retried run. */
        function retryRows(rows: Awaited<ReturnType<typeof snapshot>>) {
          return rows.filter(matchesRetryRun);
        }

        expectTwoProjectStarts(retryRows(await snapshot()), 2);
      },
    );

    /** A fresh database applies every migration once. */
    function expectEveryMigration(observed: unknown, expected: number) {
      expect(observed).toHaveLength(expected);
    }

    /** Store one operation row under a consumed approval, as a reservation leaves it. */
    function* insertRecordedOperation() {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`insert into tessera_approvals(project_id,approval_id,request_id,scope,status)
        values('PROJECT-a','APPROVAL-checked','REQUEST-checked','{"actorId":"ACTOR-a"}','consumed')`;

      yield* sql`insert into tessera_intents values('PROJECT-a','APPROVAL-checked','OP-checked')`;

      yield* sql`insert into tessera_host_operations(
          project_id,actor_id,request_id,approval_id,operation_id,intent,input_digest,state)
        values('PROJECT-a','ACTOR-a','REQUEST-checked','APPROVAL-checked','OP-checked','{}',
          ${"a".repeat(64)},'recorded')`;
    }

    /** Read every column of every operation row. */
    function* selectOperationRows() {
      const sql = yield* SqlClient.SqlClient;

      return yield* sql`select * from tessera_host_operations`;
    }

    test(
      "add the accepted IDs to a version 15 database and keep its rows",
      /** The stored operation gets null, and the upgrade runs once. */
      async function addAcceptedIds() {
        await database().runPromise(beforeAcceptedEffects);

        await database().runPromise(Effect.gen(insertRecordedOperation));

        const [before] = await database().runPromise(Effect.gen(selectOperationRows));

        const applied = await database().runPromise(migrate);

        const kept = await database().runPromise(Effect.gen(selectOperationRows));

        const repeated = await database().runPromise(migrate);

        expectAcceptedUpgrade(
          before,
          {
            applied,
            kept,
            repeated,
          },
          {
            applied: [[16, "accepted_effects"]],
            kept: [
              {
                ...before,
                accepted_effect_id: null,
              },
            ],
            repeated: [],
          },
        );
      },
    );

    /** The upgrade applies one migration once and proves no accepted answer for a stored row. */
    function expectAcceptedUpgrade(
      before: SqlConnection.Row | undefined,
      observed: unknown,
      expected: unknown,
    ) {
      // The control of the upgrade: the earlier schema has no such column.
      expect(before).not.toHaveProperty("accepted_effect_id");

      expect(observed).toEqual(expected);
    }

    /** Name the columns of an operation row that the table compares with each other. */
    type StoredOutcome = {
      /** Supply the state to store. */
      readonly state: string;

      /** Say whether the row has the time of its first dispatch. */
      readonly timed: boolean;

      /** Say whether the row has a receipt. */
      readonly receipted: boolean;
    };

    /** Pair a row that the table refuses with its nearest accepted neighbour. */
    type CheckedOutcome = {
      /** Name the refused row in the case title. */
      readonly name: string;

      /** Supply the row that breaks one rule. */
      readonly refused: StoredOutcome;

      /** Supply the row that keeps every rule. */
      readonly allowed: StoredOutcome;
    };

    /** Rewrite the stored operation with one combination of state, time and receipt. */
    async function writeOutcome({ state, timed, receipted }: StoredOutcome) {
      const sql = await database().runPromise(SqlClient.SqlClient);

      const receipt = receipted ? `{"effectId":"effect-1","revision":"rev-new"}` : null;

      return database().runPromise(
        sql`update tessera_host_operations set state=${state},
          first_dispatched_at=case when ${timed} then clock_timestamp() end,
          receipt=${receipt}::jsonb`,
      );
    }

    test.each<CheckedOutcome>([
      {
        name: "an unknown state",
        refused: {
          state: "unknown",
          timed: true,
          receipted: false,
        },
        allowed: {
          state: "absent",
          timed: true,
          receipted: false,
        },
      },
      {
        name: "a receipt without the state observed",
        refused: {
          state: "absent",
          timed: true,
          receipted: true,
        },
        allowed: {
          state: "observed",
          timed: true,
          receipted: true,
        },
      },
      {
        name: "an observed row without a receipt",
        refused: {
          state: "observed",
          timed: true,
          receipted: false,
        },
        allowed: {
          state: "observed",
          timed: true,
          receipted: true,
        },
      },
      {
        name: "a dispatched row without its time",
        refused: {
          state: "dispatched",
          timed: false,
          receipted: false,
        },
        allowed: {
          state: "dispatched",
          timed: true,
          receipted: false,
        },
      },
    ])(
      "the host operation table refuses $name",
      /** The neighbouring row is stored, and the one difference breaks a check. */
      async function checkStoredOutcome({ refused, allowed }) {
        await database().runPromise(migrate);

        await database().runPromise(Effect.gen(insertRecordedOperation));

        await writeOutcome(allowed);

        await expectRefusedByTable(writeOutcome(refused));
      },
    );

    /** The database rejects the statement. */
    async function expectRefusedByTable(observed: Promise<unknown>) {
      await expect(observed).rejects.toMatchObject({
        _tag: "SqlError",
      });
    }

    /** Both concurrent submissions receive the same start receipt. */
    function expectSharedRetryReceipt(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /** Exactly two journal rows match the retry run ID across projects. */
    function expectTwoProjectStarts(observed: readonly SqlConnection.Row[], expected: number) {
      expect(observed).toHaveLength(expected);
    }

    test(
      "an outbox failure rolls back every write and leaves the key reusable",
      /** An outbox failure rolls back all start records and leaves the request key reusable. */
      async function rollBackFailedOutboxWrite() {
        await database().runPromise(migrate);

        const command = {
          ...start,
          runId: "RUN-fault",
          executionId: "EXEC-fault",
          requestId: "REQUEST-fault",
        };

        const sql = await database().runPromise(SqlClient.SqlClient);

        await database().runPromise(
          sql`alter table tessera_outbox add constraint inject_fault check(false) not valid`,
        );

        try {
          expectOutboxSqlError(await submit(command), {
            failure: {
              _tag: "SqlError",
            },
          });

          expectNoPartialStartRecords(
            await database().runPromise(sql`select
        (select count(*)::int from tessera_runs where run_id='RUN-fault') runs,
        (select count(*)::int from tessera_executions where run_id='RUN-fault') executions,
        (select count(*)::int from tessera_journal where run_id='RUN-fault') events,
        (select count(*)::int from tessera_receipts where request_id='REQUEST-fault') receipts`),
            [
              {
                runs: 0,
                executions: 0,
                events: 0,
                receipts: 0,
              },
            ],
          );
        } finally {
          await database().runPromise(sql`alter table tessera_outbox drop constraint inject_fault`);
        }

        expectFirstSequenceOnRetry(Result.getOrThrow(await submit(command)).sequence, 1);
      },
    );

    /** The forced outbox failure makes the start return an SQL error. */
    function expectOutboxSqlError(observed: Awaited<ReturnType<typeof submit>>, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    /** The failed start leaves no run, execution, journal event, or receipt. */
    function expectNoPartialStartRecords(
      observed: readonly SqlConnection.Row[],
      expected: unknown,
    ) {
      expect(observed).toEqual(expected);
    }

    /** Retrying the same request after removing the fault returns sequence 1. */
    function expectFirstSequenceOnRetry(observed: number, expected: number) {
      expect(observed).toBe(expected);
    }
  },
);
