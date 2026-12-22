import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { expect, test } from "vitest";
import type { Remote, Run, Ticket } from "../core/guided.ts";
import {
  approverClient,
  operatorClient,
  completedSession,
  launch,
  repository,
} from "../guided-fixture.ts";
import { actGuided, readGuided, startGuided, stepGuided, type GuidedHost } from "../guided.ts";
import { targetFor } from "../orchestration/guided.ts";
import { openCode, type Options } from "../runtime/opencode.ts";
import { migrateOperations } from "../runtime/operations.ts";
import { Reconciliation, Sessions } from "../runtime/runtime.ts";
import { expectServiceCount } from "../runtime/service-assertions.ts";
import { fixture } from "../runtime/service-fixture.ts";
import { guidedWorkerExit } from "../workflow-fixture.ts";

import { provision } from "../workspace/roots.ts";
import { beforeClientCommands, migrate } from "./migrations.ts";
import { readArtifact, storeArtifact } from "./postgres-artifacts.ts";
import { postgresSuite } from "./postgres-fixture.ts";
import { migrateGuided } from "./postgres-guided.ts";
import { readStatus, repairStatus } from "./postgres-status.ts";
import { holdRestore } from "./restore-hold.ts";
import { inspectRestore, type RecoveryPoint } from "./restore.ts";

/** Supply an asynchronous archive restore function that takes no arguments and returns nothing. */
type Archive = () => Promise<void>;

const owner = {
  projectId: "PROJECT-a",
  actorId: "ACTOR-owner",
};

/** Count all operations in the OpenCode ledger. */
const operationCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql`select operation_id from tessera_opencode`;

  return rows.length;
});

/** Delete evidence at sequence four and all report artifacts referenced by guided steps. */
const loseReport = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`delete from tessera_evidence where sequence=4`;

  yield* sql`delete from tessera_artifacts where digest in (select report from tessera_guided_steps)`;
});

/** List recorded review report digests in ascending step cursor order. */
const reviewReports = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql<{
    /** Receive the digest of a guided step's review report. */
    report: string;
  }>`
    select report from tessera_guided_steps where report is not null order by cursor`;
});

/** Remove a review report's step references, evidence, and artifact by digest. */
const eraseReview = Effect.fn(function* (digest: string) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_guided_steps set report=null where report=${digest}`;

  yield* sql`delete from tessera_evidence where digest=${digest}`;

  yield* sql`delete from tessera_artifacts where digest=${digest}`;
});

/** Detach every operation from its session and return all operation identifiers. */
const loseAttachment = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql<{
    /** Receive the operation identifier for each cleared session link. */
    operation_id: string;
  }>`update tessera_opencode set session_id=null returning operation_id`;
});

/** Delete the input evidence entry at sequence two. */
const loseInputPin = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`delete from tessera_evidence where sequence=2`;
});

/** Set every workflow's application version to a mismatched value. */
const changeVersion = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update dbos.workflow_status set application_version='other'`;
});

/** Set every DBOS migration record to version 137. */
const changeEngine = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update dbos.dbos_migrations set version=137`;
});

/** Change the recorded name of application migration three. */
const changeSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_migrations set name='other' where migration_id=3`;
});

/** Create a host-specific observer for locating sessions and reconciling submitted prompts. */
function observer(host: GuidedHost) {
  return (
    /** Inspect the remote session using the host service and leased workspace. */
    function observeWorkspaceSession(run: Run, work: Remote, submitted: boolean) {
      const layer = openCode({
        ...host.service,
        directory: work.lease.path,
        workspace: work.lease.identity,
      });

      return Effect.gen(
        /** Locate unsubmitted sessions or reconcile submissions, treating mismatches and absences as unknown. */
        function* resolveRemoteSessionState() {
          const target = yield* targetFor(run, work);

          const session = work.session;

          if (!submitted) {
            const sessions = yield* Sessions;

            return (yield* sessions.locate(target)) === session
              ? ("located" as const)
              : ("unknown" as const);
          }

          const resolver = yield* Reconciliation;

          const { state } = yield* resolver.reconcile({
            target,
            session,
          });

          return state === "absent" ? "unknown" : state;
        },
      ).pipe(Effect.provide(layer));
    }
  );
}

postgresSuite(
  "guided recovery",
  /** Recovery inspects restored guided runs while keeping dispatch on hold. */
  function recoverGuidedRuns({ database, backup, reconnect, connection }) {
    /** Restore the archive, put dispatch on hold, then reconnect. */
    async function restore(archive: Archive) {
      await archive();

      await database().runPromise(holdRestore);

      await reconnect();
    }

    /** Approve a guided run and return its host, ticket, proposal, and recovery point. */
    async function approve(options: Options, contents = "approved") {
      const base = repository(options.directory, contents);

      const host = await operatorClient(options);

      const lead = await approverClient(options);

      await database().runPromise(migrate);

      await database().runPromise(migrateOperations);

      await database().runPromise(migrateGuided);

      const bytes = new TextEncoder().encode("review input");

      const ref = await database().runPromise(storeArtifact(owner, bytes, 60));

      const proposal = {
        ...launch(base),
        inputEvidence: ref.digest,
      };

      const first = await database().runPromise(startGuided(host, proposal));

      const { ticket, definition } = await database().runPromise(
        actGuided(lead, first.ticket, "approve"),
      );

      const point = {
        ticket,
        registration: definition.registration,
        workflowId: "guided-restart",
      };

      return {
        host,
        ticket,
        proposal,
        point,
      };
    }

    /** Run the guided worker and verify its exit code matches the crash setting. */
    async function runWorker(
      service: Options,
      ticket: Ticket,
      crash:
        /** Request a worker crash after session attachment but before prompt submission. */
        | "before"
        /** Request a worker crash after prompt submission. */
        | "after"
        /** Run the worker without forcing a crash. */
        | "never",
      signal: AbortSignal,
    ) {
      const [code] = await guidedWorkerExit(service, connection, ticket, crash, signal);

      expectWorkerExitCodes(
        code,
        {
          before: 71,
          after: 72,
          never: 0,
        }[crash],
      );
    }

    /** The worker exits with code 71 before submission, 72 afterward, or 0 normally. */
    function expectWorkerExitCodes(observed: unknown, expected: number) {
      expect(observed).toBe(expected);
    }

    /** Crash the worker after its next prompt, then wait until that session has an outcome. */
    async function submitAttempt(
      options: Options,
      host: GuidedHost,
      ticket: Ticket,
      signal: AbortSignal,
    ) {
      await runWorker(options, ticket, "after", signal);

      const submitted = await database().runPromise(readGuided(host, ticket));

      await database().runPromise(completedSession(host, submitted));
    }

    /** Capture backups before and after submission, requiring session attachment and successful completion. */
    async function checkpoints(options: Options, signal: AbortSignal) {
      const { host, ticket, point } = await approve(options);

      await runWorker(options, ticket, "before", signal);

      const attached = await database().runPromise(readGuided(host, ticket));
      if (attached.progress._tag !== "send") {
        throw Error("Expected attached session");
      }

      const before = backup();

      await runWorker(options, ticket, "after", signal);

      const submitted = await database().runPromise(readGuided(host, ticket));

      expectSubmissionPreservesSession(submitted.progress, {
        ...attached.progress,
        _tag: "observe",
      });

      await database().runPromise(completedSession(host, submitted));

      const after = backup();

      await runWorker(options, ticket, "never", signal);

      const done = await database().runPromise(readGuided(host, ticket));
      if (done.progress._tag !== "succeeded") {
        throw Error("Missing evidence");
      }

      return {
        host,
        point,
        attached,
        submitted,
        before,
        after,
        session: attached.progress.session,
        done,
      };
    }

    /** Submission moves progress from sending to observing without changing any other details. */
    function expectSubmissionPreservesSession(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /** Inspect a recovery point using the host's remote session observer. */
    const inspect = (host: GuidedHost, point: RecoveryPoint) =>
      database().runPromise(inspectRestore(point, observer(host)));

    /**
     * Check that recovery uncertainty blocks the requested operation.
     * @param observed - Pending guided operation.
     * @param expected - Required uncertainty fields.
     * @returns Resolves only if the rejection matches the expected failure.
     */
    async function expectUncertainOperation(observed: Promise<unknown>, expected: object) {
      await expect(observed).rejects.toMatchObject(expected);
    }

    test(
      "roll a restored v4 store forward without replacing artifact bytes",
      /** Upgrading a restored version 4 store preserves the original artifact bytes. */
      async function upgradeRestoredArtifactStore() {
        await database().runPromise(beforeClientCommands);

        const original = new TextEncoder().encode("retained input");

        const ref = await database().runPromise(storeArtifact(owner, original, 60));

        await restore(backup());

        expectOnlyClientCommandsMigration(await database().runPromise(migrate), [
          [5, "client_commands"],
        ]);

        expectOriginalArtifactBytes(
          await database().runPromise(readArtifact(owner, ref)),
          original,
        );

        expectNoFurtherMigrations(await database().runPromise(migrate), []);
      },
      30000,
    );

    /** The restored store applies only migration 5 for client commands. */
    function expectOnlyClientCommandsMigration(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /** The owner reads the exact artifact bytes stored before restoration. */
    function expectOriginalArtifactBytes(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /** A second migration pass applies no changes. */
    function expectNoFurtherMigrations(observed: unknown, expected: readonly []) {
      expect(observed).toEqual(expected);
    }

    test(
      "hold an earlier approval even with no operations in the restored ledger",
      /** The restore hold blocks earlier approvals even when the ledger contains no operations. */
      async function blockApprovalWithEmptyLedger() {
        await fixture(
          /** Restore the earlier approval, then try advancing it and starting both proposals. */
          async function retryStartsAfterRestore({ options, calls }) {
            const { host, ticket, proposal, point } = await approve(options);

            await expectInspectionFailure(inspect(host, point), {
              reason: "Uncertain",
            });

            const frozen = backup();

            const command = {
              ...proposal.command,
              runId: "RUN-new",
              requestId: "REQUEST-new",
              executionId: "EXEC-new",
            };

            const fresh = {
              ...proposal,
              command,
            };

            const started = await database().runPromise(startGuided(host, fresh));

            expectFreshRunWaiting(started.progress._tag, "waiting");

            await database().runPromise(stepGuided(host, ticket));

            await restore(frozen);

            expectLedgerSize(await database().runPromise(operationCount), 0);

            await expectUncertainOperation(database().runPromise(stepGuided(host, ticket)), {
              reason: "Uncertain",
            });

            for (const input of [fresh, proposal]) {
              await expectUncertainOperation(database().runPromise(startGuided(host, input)), {
                reason: "Uncertain",
              });
            }

            expectLedgerSize(await database().runPromise(operationCount), 0);

            expectServiceCount(calls(), 0);
          },
          "complete",
        );
      },
      60000,
    );

    /**
     * Check why inspection cannot confirm the recovery point.
     * @param observed - Pending inspection.
     * @param expected - Required failure fields.
     * @returns Resolves only if the rejection matches the expected failure.
     */
    async function expectInspectionFailure(observed: ReturnType<typeof inspect>, expected: object) {
      await expect(observed).rejects.toMatchObject(expected);
    }

    /** The fresh proposal enters the waiting stage before restoration. */
    function expectFreshRunWaiting(observed: string, expected: string) {
      expect(observed).toBe(expected);
    }

    /**
     * Check the operation count before or after retrying a restored run.
     * @param observed - Rows in the operation ledger at this recovery step.
     * @param expected - Count permitted by the dispatch hold.
     * @returns Nothing; a missing or unexpected operation fails the scenario.
     */
    function expectLedgerSize(observed: number, expected: number) {
      expect(observed).toBe(expected);
    }

    /** An attached session can be located beyond the fence without submitting work. */
    function unsubmittedSession(ticket: Ticket, session: string) {
      return {
        ticket,
        dispatch: false,
        evidence: "available",
        unmatchedOperations: [],
        sessions: [
          {
            session,
            submitted: false,
            state: "located",
          },
        ],
      };
    }

    /** Detachment leaves an unmatched operation and no reliable submission state. */
    function detachedSession(operationId: string, session: string) {
      return {
        unmatchedOperations: [operationId],
        sessions: [
          {
            session,
            submitted: null,
            state: "unknown",
          },
        ],
      };
    }

    /** A submitted session reconciles as complete without another dispatch. */
    function submittedSession(ticket: Ticket, session: string) {
      return {
        ticket,
        dispatch: false,
        evidence: "available",
        unmatchedOperations: [],
        sessions: [
          {
            session,
            submitted: true,
            state: "completed",
          },
        ],
      };
    }

    /** Retain the same service and credentials while revoking remote access. */
    function withoutSessionAccess(host: GuidedHost) {
      return {
        ...host,
        service: {
          ...host.service,
          /** Deny every request to the session service. */
          allow: () => false,
        },
      };
    }

    /**
     * Compare the full session recovered from the operation ledger.
     * @param observed - Inspected recovery point.
     * @param expected - Required session record.
     * @returns Nothing; a mismatch fails the test.
     */
    function expectRestoredSession(
      observed: Awaited<ReturnType<typeof inspect>>,
      expected: unknown,
    ) {
      expect(observed).toEqual(expected);
    }

    /**
     * Check recovery details for incomplete session or review evidence.
     * @param observed - Inspected recovery point.
     * @param expected - Required recovery fields.
     * @returns Nothing; a mismatch fails the test.
     */
    function expectRestoreDetails(observed: Awaited<ReturnType<typeof inspect>>, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    /** Revoking access leaves submission recorded but makes the session state unknown. */
    function expectUnknownSessionAfterRevocation(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /**
     * Check whether inspection could recover all required evidence.
     * @param observed - Evidence status reported for the restored point.
     * @param expected - Availability implied by the surviving artifacts.
     * @returns Nothing; an unexpected status fails the scenario.
     */
    function expectEvidenceAvailability(observed: string, expected: string) {
      expect(observed).toBe(expected);
    }

    test(
      "locate a session beyond a stale fence and reconcile a submitted prompt without redispatch",
      /** Recovery locates sessions beyond stale fences and reconciles submitted prompts without resending them. */
      async function reconcileWithoutResending({ signal }) {
        await fixture(
          /** Compare service call counts before and after inspecting both restored checkpoints. */
          async function inspectBothSubmissionCheckpoints({ options, calls }) {
            const { before, after, attached, submitted, host, point, session } = await checkpoints(
              options,
              signal,
            );

            expectServiceCount(calls(), 1);

            await restore(before);

            const staleStep = database().runPromise(stepGuided(host, attached.ticket));

            await expectUncertainOperation(staleStep, {
              reason: "Uncertain",
            });

            const located = await inspect(host, point);

            expectRestoredSession(located, unsubmittedSession(attached.ticket, session));

            const [lost] = await database().runPromise(loseAttachment);
            if (!lost) {
              throw Error("Missing operation");
            }

            const detached = await inspect(host, point);

            expectRestoreDetails(detached, detachedSession(lost.operation_id, session));

            await restore(after);

            const submittedStep = database().runPromise(stepGuided(host, submitted.ticket));

            await expectUncertainOperation(submittedStep, {
              reason: "Uncertain",
            });

            const completed = await inspect(host, point);

            expectRestoredSession(completed, submittedSession(submitted.ticket, session));

            const restricted = await inspect(withoutSessionAccess(host), point);

            expectUnknownSessionAfterRevocation(restricted.sessions, [
              {
                session,
                submitted: true,
                state: "unknown",
              },
            ]);

            await database().runPromise(loseInputPin);

            const missing = await inspect(host, point);

            expectEvidenceAvailability(missing.evidence, "unavailable");

            expectServiceCount(calls(), 1);
          },
          "complete",
        );
      },
      90000,
    );

    test(
      "detect a lost intermediate or terminal report after exhausting corrections",
      /** Recovery detects missing intermediate or final reports after correction attempts run out. */
      async function detectMissingCorrectionReports({ signal }) {
        await fixture(
          /** Exhaust correction attempts, then test recovery with each report missing separately. */
          async function removeEachReviewReport({ options, calls }) {
            const { host, ticket, point } = await approve(options, "needs correction");

            // A worker stops while a session is running. Settle both attempts before the last run.
            await submitAttempt(options, host, ticket, signal);

            await submitAttempt(options, host, ticket, signal);

            await runWorker(options, ticket, "never", signal);

            const done = await database().runPromise(readGuided(host, ticket));

            expectCorrectionLimitFailure(done.progress, {
              _tag: "failed",
              reason: "exhausted",
            });

            const reports = await database().runPromise(reviewReports);

            /** Return the report digest from one guided review step. */
            function reviewReportDigest({ report }: NonNullable<typeof reports>[number]) {
              return report;
            }

            /** Compare review report digests in their stored order. */
            function reviewDigests() {
              return reports.map(reviewReportDigest);
            }

            expectTwoDistinctReports(new Set(reviewDigests()).size, 2);

            const intact = backup();

            await restore(intact);

            expectEvidenceAvailability((await inspect(host, point)).evidence, "available");

            for (const { report } of reports) {
              await restore(intact);

              await database().runPromise(eraseReview(report));

              await restore(backup());

              const damaged = await inspect(host, point);

              expectRestoreDetails(damaged, {
                evidence: "unavailable",
                dispatch: false,
              });
            }

            expectServiceCount(calls(), 2);
          },
          "complete",
        );
      },
      90000,
    );

    /** The guided run fails because it exhausts all correction attempts. */
    function expectCorrectionLimitFailure(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /** The review steps record exactly two distinct report digests. */
    function expectTwoDistinctReports(observed: number, expected: number) {
      expect(observed).toBe(expected);
    }

    /** Resolve the projection associated with the restored run. */
    async function statusTarget(host: GuidedHost, ticket: Ticket) {
      const { state } = await Effect.runPromise(provision(host.project, host.project.root));

      return {
        state,
        projectId: ticket.projectId,
        runId: ticket.runId,
      };
    }

    /** The restored run shows degraded health without its report. */
    function expectDegradedRunStatus(observed: string, expected: string) {
      expect(observed).toBe(expected);
    }

    /** Repair marks status current at snapshot version 4 while keeping dispatch disabled. */
    function expectCurrentStatusWithoutDispatch(observed: unknown, expected: object) {
      expect(observed).toMatchObject(expected);
    }

    /** Replace the registration while preserving the original ticket. */
    function foreignRegistration(point: RecoveryPoint) {
      return {
        ...point,
        registration: "0".repeat(64),
      };
    }

    /** Keep the registration and select a different invocation cursor. */
    function foreignInvocation(point: RecoveryPoint) {
      return {
        ...point,
        ticket: {
          ...point.ticket,
          cursor: 1,
        },
      };
    }

    test(
      "surface a lost report even after projection repair, reject foreign snapshots and version drift",
      /** Recovery detects missing reports after status repair and rejects foreign snapshots or version mismatches. */
      async function rejectInconsistentRecoveryPoints({ signal }) {
        await fixture(
          /** Use the same checkpoints to test report loss, identity mismatches, and version changes. */
          async function inspectDamagedRecoveryPoints({ options, calls }) {
            const { host, point, done, after } = await checkpoints(options, signal);

            const target = await statusTarget(host, done.ticket);

            await database().runPromise(loseReport);

            await restore(backup());

            const degraded = await database().runPromise(readStatus(target));

            expectDegradedRunStatus(degraded.health, "degraded");

            const repaired = await database().runPromise(repairStatus(target));

            expectCurrentStatusWithoutDispatch(repaired, {
              health: "current",
              dispatch: false,
              snapshot: {
                version: 4,
              },
            });

            const repairedRun = await inspect(host, point);

            expectRestoreDetails(repairedRun, {
              ticket: done.ticket,
              dispatch: false,
              evidence: "unavailable",
            });

            const step = database().runPromise(stepGuided(host, done.ticket));

            await expectUncertainOperation(step, {
              reason: "Uncertain",
            });

            await expectInspectionFailure(inspect(host, foreignRegistration(point)), {
              reason: "snapshot",
            });

            await expectInspectionFailure(inspect(host, foreignInvocation(point)), {
              reason: "workflow",
            });

            for (const [change, reason] of [
              [changeVersion, "workflow"],
              [changeEngine, "schema"],
              [changeSchema, "schema"],
            ] as const) {
              await restore(after);

              await database().runPromise(change);

              await restore(backup());

              await expectInspectionFailure(inspect(host, point), {
                reason,
              });

              const retry = database().runPromise(stepGuided(host, point.ticket));

              await expectUncertainOperation(retry, {
                reason: "Uncertain",
              });
            }

            expectServiceCount(calls(), 1);
          },
          "complete",
        );
      },
      90000,
    );
  },
);
