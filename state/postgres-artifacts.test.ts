import { createHash } from "node:crypto";
import { Effect, Result } from "effect";
import { SqlClient, type SqlConnection } from "effect/sql";
import { beforeEach, expect, test } from "vitest";
import { migrate } from "./migrations.ts";
import { postgresSuite } from "./postgres-fixture.ts";
import { startExecution } from "./postgres.ts";
import { allowTestStart } from "./start-fixture.ts";
import {
  storeArtifact,
  readArtifact,
  collectArtifacts,
  setReader,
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
