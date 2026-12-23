import { createHash } from "node:crypto";
import { Data, Deferred, Effect, Fiber, Result } from "effect";
import { SqlClient, type SqlConnection } from "effect/sql";
import { beforeEach, describe, expect, test } from "vitest";
import { append, migrateContinuity } from "../memory/continuity.ts";
import { migrate } from "./migrations.ts";
import { postgresSuite } from "./postgres-fixture.ts";
import { startExecution } from "./postgres.ts";
import { allowTestStart } from "./start-fixture.ts";
import {
  storeArtifact,
  readArtifact,
  collectArtifacts,
  setReader,
  importArtifact,
  readImport,
  type ImportRecord,
  type ImportRefused,
  type Reference,
} from "./postgres-artifacts.ts";

const owner = {
  projectId: "PROJECT-a",
  actorId: "ACTOR-owner",
};

const reader = {
  ...owner,
  actorId: "ACTOR-reader",
};

const bytes = Buffer.alloc(2 ** 20, 171);

const digest = createHash("sha256").update(bytes).digest("hex");

const ref = {
  ownerId: owner.actorId,
  digest,
};

const colleague = {
  ...owner,
  actorId: "ACTOR-third",
};

const output = Buffer.from("two tests passed\n");

const otherOutput = Buffer.from("two tests failed\n");

const outputDigest = createHash("sha256").update(output).digest("hex");

const otherDigest = createHash("sha256").update(otherOutput).digest("hex");

const outputRef = {
  ownerId: owner.actorId,
  digest: outputDigest,
};

const imported: ImportRecord = {
  operationId: "OP-check",
  runId: "RUN-a",
  executionId: "EXEC-0",
  attemptId: "ATTEMPT-1",
  candidate: {
    project: "project",
    revision: "snapshot-4",
    inputs: "a".repeat(64),
  },
  tool: "vitest",
  definition: "d".repeat(64),
  kind: "report",
  producer: "opencode",
  host: "host-a",
  type: "text/plain",
  size: output.byteLength,
  digest: outputDigest,
};

const allowedEntry = {
  project_id: owner.projectId,
  actor_id: owner.actorId,
  action: "write.import",
  result: "allowed",
};

const deniedEntry = {
  ...allowedEntry,
  result: "denied",
  target: "redacted",
  policy: "redacted",
};

/** Stand for the failure of the source that delivers an output. */
class SourceLost extends Data.TaggedError("SourceLost") {}

/** Allow every private history write of the handoff. */
function allowHistory() {
  return true;
}

postgresSuite(
  "protected evidence",
  /** Test evidence access, integrity, and retention during publication and collection. */
  function protectExecutionEvidence({ database, reconnect }) {
    beforeEach(
      /** Apply database migrations before each evidence test. */
      async function migrateTestDatabase() {
        await database().runPromise(migrate);
      },
    );

    /** Store the owner's test bytes with a default retention of zero seconds. */
    function store(seconds = 0) {
      return database().runPromise(storeArtifact(owner, bytes, seconds));
    }

    /** Make a grant available to this reader for the remainder of its lifetime. */
    function grant() {
      return database().runPromise(setReader(owner, digest, reader.actorId, true));
    }

    /** Withdraw this reader's access without removing publication pins. */
    function revokeGrant() {
      return database().runPromise(setReader(owner, digest, reader.actorId, false));
    }

    /** Collect the owner's expired, unpinned artifacts and return their digests. */
    function collect() {
      return database().runPromise(collectArtifacts(owner));
    }

    /** Read as the test reader by default, returning bytes or failure. */
    function read(who = reader) {
      return database().runPromise(Effect.result(readArtifact(who, ref)));
    }

    /** Prepare an execution request with required evidence, defaulting the expected version to zero. */
    function start(required: readonly Reference[], version = 0) {
      const command = {
        ...reader,
        _tag: "StartExecution",
        schemaVersion: 1,
        requestId: `REQUEST-${version}`,
        runId: "RUN-a",
        executionId: `EXEC-${version}`,
        taskId: "TASK-a",
        expectedVersion: version,
      };

      return startExecution(
        command,

        /** Authorize the reader for the requested task under policy version one. */
        function authorizeReaderTask() {
          return allowTestStart(command);
        },
        required,
      );
    }

    /** Submit the reader's execution request and return its receipt or failure. */
    function submit(required: readonly Reference[], version = 0) {
      return database().runPromise(Effect.result(start(required, version)));
    }

    /** Return run versions and optional evidence digests for journal entries with outbox events. */
    async function progress() {
      const sql = await database().runPromise(SqlClient.SqlClient);

      return database().runPromise(sql`select version, digest from tessera_runs
   join tessera_journal using(project_id,run_id)
   join tessera_outbox using(event_id)
   left join tessera_evidence using(project_id,run_id,sequence)`);
    }

    /**
     * Require a failed operation with the exact error tag.
     * @param observed - The completed read or execution request.
     * @param expected - The contract's SQL, identity or evidence failure.
     * @returns Nothing when the values agree; throws on a mismatch.
     */
    function expectArtifactFailure(observed: Result.Result<unknown, unknown>, expected: string) {
      expect(Result.isFailure(observed)).toBe(true);

      expect(observed).toMatchObject({
        failure: {
          _tag: expected,
        },
      });
    }

    /**
     * Check which expired objects were actually removed.
     * @param observed - Digests returned by collection.
     * @param expected - The complete list in database order.
     * @returns Nothing; a mismatch fails the scenario.
     */
    function expectCollectedDigests(observed: readonly string[], expected: readonly string[]) {
      expect(observed).toEqual(expected);
    }

    /**
     * Verify the durable versions, pinned digests and outbox changes together.
     * @param observed - Published journal rows and their evidence.
     * @param expected - The complete sequence after the operation.
     * @returns Nothing; a mismatch fails the scenario.
     */
    function expectRunProgress(
      observed: readonly SqlConnection.Row[],
      expected: readonly SqlConnection.Row[],
    ) {
      expect(observed).toEqual(expected);
    }

    /**
     * Verify that the owner or authorized reader can still retrieve the bytes.
     * @param observed - Whether the read succeeded.
     * @param expected - Whether the artifact should be available.
     * @returns Nothing; a mismatch fails the scenario.
     */
    function expectArtifactReadable(observed: boolean, expected: boolean) {
      expect(observed).toBe(expected);
    }

    test(
      "retrieve exact bytes after reconnect and retain a published object through collection",
      /** Reconnecting preserves authorized reads, and collection retains published evidence. */
      async function recoverAndRetainEvidence() {
        expectStoredArtifactReference(await store(), ref);

        expectArtifactFailure(await read(), "EvidenceUnavailable");

        await grant();

        await reconnect();

        const restored = Result.getOrThrow(await read());

        expectExactBytesAfterReconnect(Buffer.compare(restored, bytes), 0);

        expectArtifactFailure(
          await read({
            ...reader,
            projectId: "PROJECT-b",
          }),
          "EvidenceUnavailable",
        );

        const receipt = Result.getOrThrow(await submit([ref]));

        expectOriginalReceiptOnRetry(Result.getOrThrow(await submit([ref])), receipt);

        expectArtifactFailure(await submit([]), "RequestConflict");

        expectCollectedDigests(await collect(), []);

        expectRunProgress(await progress(), [
          {
            version: 1,
            digest,
          },
        ]);
      },
    );

    /** Storage returns the owner's identifier and the SHA-256 digest of the bytes. */
    function expectStoredArtifactReference(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    /** The reader retrieves identical bytes after reconnecting. */
    function expectExactBytesAfterReconnect(observed: number, expected: number) {
      expect(observed).toBe(expected);
    }

    /** Repeating the same execution request returns the original receipt. */
    function expectOriginalReceiptOnRetry(observed: unknown, expected: unknown) {
      expect(observed).toEqual(expected);
    }

    test(
      "content damage blocks both retrieval and advancement",
      /** Corrupting pinned evidence blocks reads and prevents the run from advancing. */
      async function rejectDamagedEvidence() {
        await store();

        await grant();

        Result.getOrThrow(await submit([ref]));

        const sql = await database().runPromise(SqlClient.SqlClient);

        await database().runPromise(
          sql`alter table tessera_artifacts drop constraint artifact_integrity`,
        );

        await database().runPromise(sql`update tessera_artifacts set content=decode('00','hex')`);

        expectArtifactFailure(await read(), "EvidenceUnavailable");

        expectArtifactFailure(await submit([], 1), "EvidenceUnavailable");

        expectRunProgress(await progress(), [
          {
            version: 1,
            digest,
          },
        ]);
      },
    );

    test(
      "revocation blocks reads, receipt replay and subsequent advancement",
      /** Revoking access blocks reads, receipt replay, and further execution. */
      async function revokePublishedEvidenceAccess() {
        await store();

        await grant();

        Result.getOrThrow(await submit([ref]));

        await revokeGrant();

        expectArtifactFailure(await read(), "EvidenceUnavailable");

        expectArtifactFailure(await submit([ref]), "EvidenceUnavailable");

        expectArtifactFailure(await submit([], 1), "EvidenceUnavailable");

        expectRunProgress(await progress(), [
          {
            version: 1,
            digest,
          },
        ]);

        expectCollectedDigests(await collect(), []);
      },
    );

    test(
      "interrupted upload and a missing second object leave no transition or pin",
      /** An interrupted upload leaves no artifact, and missing evidence prevents publication and pinning. */
      async function rejectIncompleteEvidence() {
        const sql = await database().runPromise(SqlClient.SqlClient);

        const interrupted = sql.withTransaction(
          Effect.gen(
            /** Store the owner's bytes, then interrupt the transaction before commit. */
            function* interruptArtifactUpload() {
              yield* storeArtifact(owner, bytes, 0);

              return yield* Effect.interrupt;
            },
          ),
        );

        expectInterruptedUploadFailure(
          (await database().runPromiseExit(interrupted))._tag,
          "Failure",
        );

        expectArtifactFailure(await read(owner), "EvidenceUnavailable");

        await store();

        await grant();

        expectArtifactFailure(
          await submit([
            ref,
            {
              ...ref,
              digest: "f".repeat(64),
            },
          ]),
          "EvidenceUnavailable",
        );

        expectRunProgress(await progress(), []);

        expectCollectedDigests(await collect(), [digest]);

        expectArtifactFailure(await read(owner), "EvidenceUnavailable");
      },
    );

    /** The interrupted upload transaction ends in failure. */
    function expectInterruptedUploadFailure(observed: string, expected: string) {
      expect(observed).toBe(expected);
    }

    test(
      "a failed reference insert rolls back journal, receipt and outbox together",
      /** A failed evidence insert rolls back the journal, receipt, and outbox together. */
      async function rollBackFailedEvidenceInsert() {
        await store();

        await grant();

        const sql = await database().runPromise(SqlClient.SqlClient);

        await database().runPromise(
          sql`alter table tessera_evidence add constraint fault check(false)`,
        );

        expectArtifactFailure(await submit([ref]), "SqlError");

        expectRunProgress(await progress(), []);

        await database().runPromise(sql`alter table tessera_evidence drop constraint fault`);

        Result.getOrThrow(await submit([ref]));

        expectRunProgress(await progress(), [
          {
            version: 1,
            digest,
          },
        ]);
      },
    );

    test(
      "a duplicate upload cannot shorten retention",
      /** Uploading identical bytes again cannot shorten the original retention period. */
      async function preserveRetentionOnDuplicateUpload() {
        await store(3600);

        await store();

        expectCollectedDigests(await collect(), []);

        expectArtifactReadable(Result.isSuccess(await read(owner)), true);
      },
    );

    test(
      "collect more expired objects than the SQL parameter limit",
      {
        timeout: 30000,
      },

      /** Collection removes 65,536 expired artifacts despite the SQL parameter limit. */
      async function removeMoreArtifactsThanOneSqlBatch() {
        const sql = await database().runPromise(SqlClient.SqlClient);

        await database().runPromise(sql`insert into tessera_artifacts
     select ${owner.projectId},${owner.actorId},encode(sha256(int4send(i)),'hex'),int4send(i),now()
     from generate_series(1,65536) as i`);

        expectAllExpiredArtifactsCollected(await collect(), 65536);

        expectCollectedDigests(await collect(), []);
      },
    );

    /** The first collection returns digests for all 65,536 expired artifacts. */
    function expectAllExpiredArtifactsCollected(observed: readonly string[], expected: number) {
      expect(observed).toHaveLength(expected);
    }

    test(
      "publication holds both the object and its grant until commit",
      /** Publication protects the artifact from collection and blocks grant revocation until commit. */
      async function holdEvidenceUntilCommit() {
        await store();

        await grant();

        const sql = await database().runPromise(SqlClient.SqlClient);

        const revoke = sql.withTransaction(
          Effect.gen(
            /** Attempt to revoke reader access with a lock timeout of 100 milliseconds. */
            function* revokeWithLockTimeout() {
              yield* sql`set local lock_timeout='100ms'`;

              yield* setReader(owner, digest, reader.actorId, false);
            },
          ),
        );

        const pending = sql.withTransaction(
          Effect.gen(
            /** Start publication, then attempt collection and revocation on separate connections before commit. */
            function* probePublicationLocks() {
              yield* start([ref]);

              // Independent runtime calls use other connections before the outer commit.
              const removed = yield* Effect.promise(collect);

              const denied = yield* Effect.promise(
                /** Attempt revocation on another connection and return its success or failure. */
                function attemptConcurrentRevocation() {
                  return database().runPromise(Effect.result(revoke));
                },
              );

              return {
                removed,
                denied,
              };
            },
          ),
        );

        const { removed, denied } = await database().runPromise(pending);

        expectLockedEvidence(removed, denied, [], {
          failure: {
            _tag: "SqlError",
          },
        });

        expectRunProgress(await progress(), [
          {
            version: 1,
            digest,
          },
        ]);

        await revokeGrant();

        expectArtifactFailure(await read(), "EvidenceUnavailable");

        /** Revocation failure must leave the locked artifact intact. */
        function expectLockedEvidence(
          observedRemoved: typeof removed,
          observedDenied: typeof denied,
          expectedRemoved: readonly [],
          expectedFailure: object,
        ) {
          expect(observedRemoved).toEqual(expectedRemoved);
          expect(observedDenied).toMatchObject(expectedFailure);
        }
      },
    );

    describe(
      "imported outputs",
      /** Store each output once per operation, with its origin, under the owner's control. */
      function storeImportedOutputs() {
        beforeEach(
          /** Start the execution that every import record names. */
          async function startImportingExecution() {
            await database().runPromise(start([]));
          },
        );

        /** Run one import for the owner and keep its typed outcome. */
        function attempt<E>(
          record: ImportRecord,
          load: Effect.Effect<Uint8Array, E>,
          permit = Effect.succeed(true),
          seconds = 3600,
        ) {
          return database().runPromise(
            Effect.result(importArtifact(owner, record, load, seconds, permit)),
          );
        }

        /** Import a record with bytes that are loaded without a fault. */
        function importOutput(record = imported, content = output, seconds = 3600) {
          return attempt(record, Effect.succeed(content), Effect.succeed(true), seconds);
        }

        /** Read one of the owner's import records, by default as the owner. */
        function readRecord(who = owner, operationId = imported.operationId, allowed = true) {
          const key = {
            ownerId: owner.actorId,
            operationId,
          };

          return database().runPromise(
            Effect.result(readImport(who, key, Effect.succeed(allowed))),
          );
        }

        /** Count the stored objects. */
        async function objects() {
          const sql = await database().runPromise(SqlClient.SqlClient);

          return database().runPromise(sql`select count(*)::int as objects from tessera_artifacts`);
        }

        /** Count the import records together with the stored objects. */
        async function stored() {
          const sql = await database().runPromise(SqlClient.SqlClient);

          return database().runPromise(sql`select
            (select count(*)::int from tessera_imports) as imports,
            (select count(*)::int from tessera_artifacts) as objects`);
        }

        /** List the import decisions in the order they were recorded. */
        async function audit() {
          const sql = await database().runPromise(SqlClient.SqlClient);

          return database().runPromise(
            sql`select * from tessera_audit where action='write.import' order by id`,
          );
        }

        /** An import succeeds with exactly this owner and digest. */
        function expectImported(observed: unknown, expected: object) {
          expect(observed).toMatchObject({
            _tag: "Success",
            success: expected,
          });
        }

        /** An operation fails with these fields of its typed error. */
        function expectFailure(observed: unknown, expected: object) {
          expect(observed).toMatchObject({
            _tag: "Failure",
            failure: expected,
          });
        }

        /** An import is refused for this reason. */
        function expectRefused(observed: unknown, reason: ImportRefused["reason"]) {
          expectFailure(observed, {
            _tag: "ImportRefused",
            reason,
          });
        }

        /** A read returns exactly the record and its owner. */
        function expectRecord(observed: unknown, expected: object) {
          expect(observed).toMatchObject({
            _tag: "Success",
          });

          expect(observed).toHaveProperty("success", expected);
        }

        /** The stored rows or counts are exactly these. */
        function expectRows(observed: unknown, expected: readonly object[]) {
          expect(observed).toEqual(expected);
        }

        /** The audit holds exactly these decisions, each with at least the named fields. */
        function expectAudit(observed: unknown, expected: readonly object[]) {
          expect(observed).toMatchObject(expected);
        }

        /** No denial mentions any of the private values. */
        function expectRedacted(observed: readonly object[], hidden: readonly string[]) {
          /** Only denials must hide what was asked for. */
          function isDenial(entry: object) {
            return "result" in entry && entry.result === "denied";
          }

          /** Write a sequence number as text, because JSON has no large integers. */
          function writeSequence(_key: string, value: unknown) {
            return typeof value === "bigint" ? String(value) : value;
          }

          /** Join the denials into one text to search. */
          function denialText() {
            return JSON.stringify(observed.filter(isDenial), writeSequence);
          }

          const denials = denialText();

          for (const value of hidden) {
            expect(denials).not.toContain(value);
          }
        }

        /** The load ran, or was asked for, exactly as described. */
        function expectLoads(observed: unknown, expected: unknown) {
          expect(observed).toBe(expected);
        }

        /** The owner reads exactly the imported bytes. */
        function expectBytes(observed: Uint8Array, expected: Uint8Array) {
          expect(Buffer.from(observed)).toEqual(expected);
        }

        /** Fork an import whose load stays open until released, and report whether it was reached. */
        function* holdImport(record: ImportRecord) {
          const loading = yield* Deferred.make<void>();

          const release = yield* Deferred.make<void>();

          /** Announce the load, then wait for the release before delivering the bytes. */
          function* loadWhenReleased() {
            yield* Deferred.succeed(loading, undefined);

            yield* Deferred.await(release);

            return output;
          }

          const fiber = yield* importArtifact(
            owner,
            record,
            Effect.gen(loadWhenReleased),
            3600,
            Effect.succeed(true),
          ).pipe(Effect.result, Effect.forkChild);

          // An import that ends without loading must fail the test instead of hanging it.
          const reached = yield* Effect.raceFirst(
            Deferred.await(loading).pipe(Effect.as(true)),
            Fiber.await(fiber).pipe(Effect.as(false)),
          );

          return {
            fiber,
            release,
            reached,
          };
        }

        /** Poll the database until one of its sessions waits for a lock. */
        function* awaitLockWaiter() {
          const sql = yield* SqlClient.SqlClient;

          let waiting = 0;

          while (waiting === 0) {
            const rows = yield* sql`select 1 from pg_stat_activity
              where datname=current_database() and wait_event_type='Lock'`;

            waiting = rows.length;
          }
        }

        /** Resolve once the competitor is blocked by a lock or has already ended. */
        function blockedOrEnded<A, E>(competitor: Fiber.Fiber<A, E>) {
          return Effect.raceFirst(
            Effect.gen(awaitLockWaiter),
            Fiber.await(competitor).pipe(Effect.asVoid),
          );
        }

        test(
          "returns the reference of an import and keeps its bytes and record readable",
          /** An allowed import stores the bytes, the record and one audit entry. */
          async function storeOneImport() {
            expectImported(await importOutput(), outputRef);

            expectBytes(await database().runPromise(readArtifact(owner, outputRef)), output);

            expectRecord(await readRecord(), {
              ...imported,
              ownerId: owner.actorId,
            });

            expectAudit(await audit(), [allowedEntry]);
          },
        );

        test(
          "leaves no row and no bytes when an import is interrupted before its commit",
          /** The interrupted operation stays free for the same call. */
          async function discardInterruptedImport() {
            /** Interrupt the import while its load is still open. */
            function* interruptHeldImport() {
              const held = yield* holdImport(imported);

              yield* Fiber.interrupt(held.fiber);

              return held.reached;
            }

            expectLoads(await database().runPromise(Effect.gen(interruptHeldImport)), true);

            expectRows(await stored(), [
              {
                imports: 0,
                objects: 0,
              },
            ]);

            expectImported(await importOutput(), outputRef);
          },
        );

        test(
          "returns the same reference without loading when a committed import is repeated",
          /** A caller that lost the answer repeats the call after reconnecting. */
          async function repeatCommittedImport() {
            expectImported(await importOutput(), outputRef);

            await reconnect();

            expectImported(await attempt(imported, Effect.fail("load ran")), outputRef);

            expectRows(await stored(), [
              {
                imports: 1,
                objects: 1,
              },
            ]);
          },
        );

        test.each<{
          /** Name the differing fact in the case title. */
          readonly fact: string;
          /** Replace that fact of the stored record. */
          readonly change: Partial<ImportRecord>;
          /** Load bytes that fit the changed record. */
          readonly content: Buffer<ArrayBuffer>;
        }>([
          {
            fact: "digest",
            change: {
              digest: otherDigest,
            },
            content: otherOutput,
          },
          {
            fact: "kind",
            change: {
              kind: "attachment",
            },
            content: output,
          },
          {
            fact: "candidate",
            change: {
              candidate: {
                ...imported.candidate,
                revision: "snapshot-5",
              },
            },
            content: output,
          },
          {
            fact: "tool",
            change: {
              tool: "oxlint",
            },
            content: output,
          },
          {
            fact: "definition",
            change: {
              definition: "e".repeat(64),
            },
            content: output,
          },
          {
            fact: "attempt",
            change: {
              attemptId: "ATTEMPT-2",
            },
            content: output,
          },
        ])(
          "refuses another $fact under the same operation as Conflict and keeps the first record",
          /** One operation admits one record. */
          async function refuseSecondRecord({ change, content }) {
            expectImported(await importOutput(), outputRef);

            const changed = {
              ...imported,
              ...change,
            };

            expectRefused(await importOutput(changed, content), "Conflict");

            expectRecord(await readRecord(), {
              ...imported,
              ownerId: owner.actorId,
            });

            expectRows(await stored(), [
              {
                imports: 1,
                objects: 1,
              },
            ]);

            expectAudit(await audit(), [allowedEntry]);
          },
        );

        test.each<{
          /** Name the fault in the case title. */
          readonly fault: string;
          /** Deliver the faulty bytes or fail. */
          readonly load: Effect.Effect<Uint8Array, SourceLost>;
          /** Require these fields of the typed error. */
          readonly failure: object;
        }>([
          {
            fault: "a truncated file",
            load: Effect.succeed(output.subarray(0, 4)),
            failure: {
              _tag: "ImportRefused",
              reason: "Mismatch",
            },
          },
          {
            fault: "other bytes of equal length",
            load: Effect.succeed(otherOutput),
            failure: {
              _tag: "ImportRefused",
              reason: "Mismatch",
            },
          },
          {
            fault: "a failing load",
            load: Effect.fail(new SourceLost()),
            failure: {
              _tag: "SourceLost",
            },
          },
        ])(
          "stores nothing for $fault and reports its typed failure",
          /** The same operation succeeds once the source delivers the recorded bytes. */
          async function discardFaultyLoad({ load, failure }) {
            expectFailure(await attempt(imported, load), failure);

            expectRows(await stored(), [
              {
                imports: 0,
                objects: 0,
              },
            ]);

            expectAudit(await audit(), []);

            expectImported(await importOutput(), outputRef);
          },
        );

        /** Start a second import of the operation while the first one still loads. */
        function* overlapImports(second: ImportRecord) {
          const held = yield* holdImport(imported);

          const rival = yield* importArtifact(
            owner,
            second,
            Effect.succeed(output),
            3600,
            Effect.succeed(true),
          ).pipe(Effect.result, Effect.forkChild);

          yield* blockedOrEnded(rival);

          yield* Deferred.succeed(held.release, undefined);

          return {
            first: yield* Fiber.join(held.fiber),
            second: yield* Fiber.join(rival),
          };
        }

        test(
          "gives concurrent imports of one record the same reference and one row",
          /** The competitor observes the committed import instead of storing its own. */
          async function joinConcurrentImports() {
            const observed = await database().runPromise(
              Effect.gen(
                /** Overlap two calls with equal records. */
                function* overlapEqualRecords() {
                  return yield* overlapImports(imported);
                },
              ),
            );

            expectImported(observed.first, outputRef);

            expectImported(observed.second, outputRef);

            expectRows(await stored(), [
              {
                imports: 1,
                objects: 1,
              },
            ]);
          },
        );

        test(
          "lets exactly one of two concurrent records of an operation succeed",
          /** The other record is a conflict, whichever commits first. */
          async function separateConcurrentRecords() {
            const observed = await database().runPromise(
              Effect.gen(
                /** Overlap two calls whose records name different tools. */
                function* overlapDifferentRecords() {
                  return yield* overlapImports({
                    ...imported,
                    tool: "oxlint",
                  });
                },
              ),
            );

            /** Name an outcome by its success or its refusal. */
            function outcomeName(result: typeof observed.first) {
              if (Result.isSuccess(result)) {
                return "Success";
              }

              return "reason" in result.failure ? result.failure.reason : result.failure._tag;
            }

            /** One call succeeds and the other one conflicts, in either order. */
            function expectOneWinner(names: unknown, expected: readonly string[]) {
              expect(names).toEqual(expect.arrayContaining([...expected]));
            }

            expectOneWinner(
              [outcomeName(observed.first), outcomeName(observed.second)],
              ["Success", "Conflict"],
            );

            expectRows(await stored(), [
              {
                imports: 1,
                objects: 1,
              },
            ]);
          },
        );

        test(
          "shares one object between two operations while keeping each provenance",
          /** Equal bytes from two adapters stay two records. */
          async function separateProvenance() {
            const other = {
              ...imported,
              operationId: "OP-orca",
              producer: "orca",
            };

            expectImported(await importOutput(), outputRef);

            expectImported(await importOutput(other), outputRef);

            expectRows(await stored(), [
              {
                imports: 2,
                objects: 1,
              },
            ]);

            expectRecord(await readRecord(), {
              ...imported,
              ownerId: owner.actorId,
            });

            expectRecord(await readRecord(owner, other.operationId), {
              ...other,
              ownerId: owner.actorId,
            });
          },
        );

        /** Refuse from the start. */
        function neverAllowed() {
          return false;
        }

        /** Allow only until the bytes have been loaded. */
        function allowedUntilLoaded(loads: number) {
          return loads === 0;
        }

        test.each<{
          /** Name the moment of the refusal in the case title. */
          readonly moment: string;
          /** Decide from the number of loads so far. */
          readonly allows: (loads: number) => boolean;
          /** Require this number of loads. */
          readonly expected: number;
        }>([
          {
            moment: "before the load",
            allows: neverAllowed,
            expected: 0,
          },
          {
            moment: "after the load",
            allows: allowedUntilLoaded,
            expected: 1,
          },
        ])(
          "denies an import refused $moment, keeping no bytes and a redacted audit entry",
          /** The denial is recorded although the import's own transaction stores nothing. */
          async function denyImport({ allows, expected }) {
            let loads = 0;

            /** Count the load and deliver the output. */
            function loadOutput() {
              loads += 1;

              return output;
            }

            /** Ask the case's rule at the moment of each question. */
            function decide() {
              return allows(loads);
            }

            expectRefused(
              await attempt(imported, Effect.sync(loadOutput), Effect.sync(decide)),
              "Denied",
            );

            expectLoads(loads, expected);

            expectRows(await objects(), [
              {
                objects: 0,
              },
            ]);

            const entries = await audit();

            expectAudit(entries, [deniedEntry]);

            expectRedacted(entries, [outputDigest, imported.operationId]);

            expectRows(await stored(), [
              {
                imports: 0,
                objects: 0,
              },
            ]);

            expectImported(await importOutput(), outputRef);
          },
        );

        test(
          "denies a repeated import once the permit is withdrawn",
          /** A stored reference is not returned to a caller who may no longer import. */
          async function denyRepetition() {
            expectImported(await importOutput(), outputRef);

            expectRefused(
              await attempt(imported, Effect.succeed(output), Effect.succeed(false)),
              "Denied",
            );

            const entries = await audit();

            expectAudit(entries, [allowedEntry, deniedEntry]);

            expectRedacted(entries, [outputDigest, imported.operationId]);
          },
        );

        test(
          "fails an import whose audit entry cannot be written and stores nothing",
          /** No output is stored without its record of the decision. */
          async function requireImportAudit() {
            const sql = await database().runPromise(SqlClient.SqlClient);

            await database().runPromise(
              sql`alter table tessera_audit add constraint fault check(action<>'write.import')`,
            );

            expectFailure(await importOutput(), {
              _tag: "SqlError",
            });

            expectRows(await stored(), [
              {
                imports: 0,
                objects: 0,
              },
            ]);

            await database().runPromise(sql`alter table tessera_audit drop constraint fault`);

            expectImported(await importOutput(), outputRef);
          },
        );

        /** Grant the test reader access to the imported bytes. */
        function grantOutput() {
          return database().runPromise(setReader(owner, outputDigest, reader.actorId, true));
        }

        test(
          "gives a granted reader the record and the bytes",
          /** The grant on the bytes is the grant on their record. */
          async function shareImport() {
            expectImported(await importOutput(), outputRef);

            await grantOutput();

            expectRecord(await readRecord(reader), {
              ...imported,
              ownerId: owner.actorId,
            });

            expectBytes(await database().runPromise(readArtifact(reader, outputRef)), output);
          },
        );

        /** Leave the grant in place. */
        async function keepGrant() {}

        /** Withdraw the test reader's access to the imported bytes. */
        function withdrawGrant() {
          return database().runPromise(setReader(owner, outputDigest, reader.actorId, false));
        }

        /** Withdraw the access, then drop every connection that could remember it. */
        async function withdrawAndReconnect() {
          await withdrawGrant();

          await reconnect();
        }

        test.each<{
          /** Name the fault in the case title. */
          readonly fault: string;
          /** Read as this principal. */
          readonly who: typeof owner;
          /** Answer this from the read's permit. */
          readonly allowed: boolean;
          /** Change the access after the control read. */
          readonly disturb: () => Promise<void>;
        }>([
          {
            fault: "a withdrawn grant",
            who: reader,
            allowed: true,
            disturb: withdrawGrant,
          },
          {
            fault: "a withdrawn grant after reconnecting",
            who: reader,
            allowed: true,
            disturb: withdrawAndReconnect,
          },
          {
            fault: "an actor without a grant",
            who: colleague,
            allowed: true,
            disturb: keepGrant,
          },
          {
            fault: "the granted actor in another project",
            who: {
              ...reader,
              projectId: "PROJECT-b",
            },
            allowed: true,
            disturb: keepGrant,
          },
          {
            fault: "a refusing permit",
            who: reader,
            allowed: false,
            disturb: keepGrant,
          },
        ])(
          "refuses $fault exactly like an unknown operation",
          /** A refusal does not reveal whether the operation exists. */
          async function hideImport({ who, allowed, disturb }) {
            expectImported(await importOutput(), outputRef);

            await grantOutput();

            expectRecord(await readRecord(reader), {
              ...imported,
              ownerId: owner.actorId,
            });

            await disturb();

            const unknown = await readRecord(owner, "OP-unknown");

            expectFailure(unknown, {
              _tag: "EvidenceUnavailable",
            });

            /** The refusal equals the one for an operation that never existed. */
            function expectSameRefusal(observed: unknown, expected: unknown) {
              expect(observed).toEqual(expected);
            }

            expectSameRefusal(await readRecord(who, imported.operationId, allowed), unknown);
          },
        );

        test(
          "cannot read or restore a collected import",
          /** A repetition after collection creates no object again. */
          async function keepCollectedImportUnavailable() {
            expectImported(await importOutput(imported, output, 0), outputRef);

            expectRecord(await readRecord(), {
              ...imported,
              ownerId: owner.actorId,
            });

            expectCollectedDigests(await collect(), [outputDigest]);

            expectFailure(await readRecord(), {
              _tag: "EvidenceUnavailable",
            });

            expectFailure(await importOutput(), {
              _tag: "EvidenceUnavailable",
            });

            expectRows(await objects(), [
              {
                objects: 0,
              },
            ]);
          },
        );

        test(
          "completes beside a handoff that settles the same execution with its bytes",
          /** Neither the import nor the settlement deadlocks the other. */
          async function settleBesideImport() {
            const scope = {
              ...owner,
              runId: imported.runId,
              execution: imported.executionId,
              role: "developer",
              snapshot: "tree",
              stage: "build",
              root: "/fixture",
            };

            /** Append one handoff event under an authority that allows the whole history. */
            function handOff(version: number, event: object) {
              return append(scope, version, event, allowHistory);
            }

            await database().runPromise(migrateContinuity);

            await database().runPromise(
              handOff(0, {
                kind: "input",
                instruction: "Check the output",
                decisions: [],
                criteria: ["tests"],
                work: [],
              }),
            );

            await database().runPromise(
              handOff(1, {
                kind: "begin",
                operation: imported.operationId,
                criterion: "tests",
              }),
            );

            // The settlement cites bytes that already exist while the import is still open.
            await database().runPromise(storeArtifact(owner, output, 3600));

            /** Settle the execution while the import holds its reservation. */
            function* settleDuringImport() {
              const held = yield* holdImport(imported);

              const settling = yield* handOff(2, {
                kind: "settle",
                operation: imported.operationId,
                outcome: "passed",
                ref: outputRef,
              }).pipe(Effect.result, Effect.forkChild);

              yield* blockedOrEnded(settling);

              yield* Deferred.succeed(held.release, undefined);

              return {
                imported: yield* Fiber.join(held.fiber),
                settled: yield* Fiber.join(settling),
              };
            }

            const observed = await database().runPromise(Effect.gen(settleDuringImport));

            expectImported(observed.imported, outputRef);

            /** The settlement commits the third handoff version. */
            function expectSettled(result: unknown, expected: number) {
              expect(result).toMatchObject({
                _tag: "Success",
                success: expected,
              });
            }

            expectSettled(observed.settled, 3);
          },
        );
      },
    );

    test(
      "collection racing publication cannot leave dangling evidence",
      /** Either publication preserves the artifact or collection removes it without advancing the run. */
      async function raceCollectionAgainstPublication() {
        await store();

        await grant();

        const [published, removed] = await Promise.all([submit([ref]), collect()]);

        if (Result.isSuccess(published)) {
          expectCollectedDigests(removed, []);

          expectRunProgress(await progress(), [
            {
              version: 1,
              digest,
            },
          ]);

          expectArtifactReadable(Result.isSuccess(await read()), true);
        } else {
          expectArtifactFailure(published, "EvidenceUnavailable");

          expectCollectedDigests(removed, [digest]);

          expectRunProgress(await progress(), []);
        }
      },
    );
  },
);
