import { createHash } from "node:crypto";
import { Data, Deferred, Effect, Exit, Fiber, Result } from "effect";
import { SqlClient, type SqlConnection } from "effect/sql";
import { beforeEach, describe, expect, test } from "vitest";
import { append, migrateContinuity } from "../memory/continuity.ts";
import { decodeChangeObservation, type ChangeObservation } from "../runtime/change-observation.ts";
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
  type AuditUnavailable,
  type ImportRecord,
  type ImportRefused,
  type LoadedOutput,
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

const waitHead = "a".repeat(40);

const storedTarget: (typeof ChangeObservation.Encoded)["saved"] = {
  version: 1,
  binding: {
    stage: "STAGE-review",
    contract: {
      id: "repository-lookup",
      version: "1",
    },
    adapter: "github-primary",
    origin: {
      _tag: "stage",
      from: ["directory.mappings.widgets.instance"],
    },
    required: [],
    optional: [],
    gaps: [],
    settings: "c".repeat(64),
  },
  projectId: owner.projectId,
  action: "repository.read",
  alias: "widgets",
  webOrigin: "https://github.example.test",
  apiRoot: "https://github.example.test/api/v3",
  apiVersion: "2022-11-28",
  release: "3.19.0",
  repositoryId: "17",
  principalId: "29",
  object: {
    kind: "change",
    number: 12,
    sourceRepositoryId: "17",
    targetRepositoryId: "17",
  },
};

const storedInspection: (typeof ChangeObservation.Encoded)["last"] = {
  version: 1,
  observedAt: 1000,
  candidate: {
    targetRepositoryId: "17",
    sourceRepositoryId: "17",
    head: waitHead,
    targetBranch: "main",
    targetTip: "b".repeat(40),
    comparisonBase: "d".repeat(40),
    mergeSha: null,
  },
  files: {
    coverage: "complete",
    items: [],
  },
  reviews: {
    coverage: "forbidden",
    reason: "refused",
    items: [],
  },
  checks: {
    coverage: "complete",
    items: [
      {
        citation: {
          instance: "github-primary",
          repositoryId: "17",
          kind: "check",
          id: "8201",
          revision: waitHead,
          digest: "e".repeat(64),
        },
        appId: "15368",
        name: "test",
        sha: waitHead,
        status: "running",
        conclusion: null,
        startedAt: 500,
        expectsRun: true,
      },
    ],
  },
  statuses: {
    coverage: "complete",
    items: [],
  },
  runs: {
    coverage: "complete",
    items: [],
  },
  jobs: {
    coverage: "complete",
    items: [],
  },
};

// A wait after one finished poll, as a process stores it before it stops.
const storedWait: typeof ChangeObservation.Encoded = {
  version: 1,
  saved: storedTarget,
  head: waitHead,
  targetBranch: "main",
  deadline: 3_600_000,
  polls: 1,
  notBefore: 16_000,
  last: storedInspection,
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
  policy: "client-v1",
};

/** Describe what the permit of a read is asked about. */
type ReadQuestion = {
  /** Name the owner of the import. */
  readonly ownerId: string;

  /** Name the operation that produced the output. */
  readonly operationId: string;
};

/** Describe what the permit of an import is asked about: the whole record and its owner. */
type ImportQuestion = ImportRecord & {
  /** Name the owner of the import. */
  readonly ownerId: string;
};

/** Answer at this moment whether the import in question is allowed. */
type ImportPermit = (question: ImportQuestion) => Effect.Effect<boolean>;

/** Stand for the failure of the source that delivers an output. */
class SourceLost extends Data.TaggedError("SourceLost") {}

/** Describe bytes as a reader delivers them, confirmed by default as the recorded type. */
function loaded(content: Uint8Array, type: LoadedOutput["type"] = imported.type): LoadedOutput {
  return {
    bytes: content,
    type,
  };
}

/** Allow whatever import is asked about. */
function allowImport() {
  return Effect.succeed(true);
}

/** Refuse whatever import is asked about. */
function refuseImport() {
  return Effect.succeed(false);
}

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
          load: Effect.Effect<LoadedOutput, E>,
          permit: ImportPermit = allowImport,
          seconds = 3600,
          policy?: string,
        ) {
          // An absent name stays undefined, so the import applies its own default.
          return database().runPromise(
            Effect.result(importArtifact(owner, record, load, seconds, permit, policy)),
          );
        }

        /** Import a record with bytes that are loaded without a fault. */
        function importOutput(record = imported, content = output, seconds = 3600) {
          const load = Effect.succeed(loaded(content, record.type));

          return attempt(record, load, allowImport, seconds);
        }

        /** Name one of the owner's imports. */
        function keyOf(operationId: string) {
          return {
            ownerId: owner.actorId,
            operationId,
          };
        }

        /** Read one of the owner's import records under a permit and keep its typed outcome. */
        function readUnder(
          who: typeof owner,
          operationId: string,
          permit: (question: ReadQuestion) => Effect.Effect<boolean>,
        ) {
          return Effect.result(readImport(who, keyOf(operationId), permit));
        }

        /** Read one of the owner's import records, by default as the owner. */
        function readRecord(who = owner, operationId = imported.operationId, allowed = true) {
          /** Give the case's answer for any operation. */
          function answerRead() {
            return Effect.succeed(allowed);
          }

          return database().runPromise(readUnder(who, operationId, answerRead));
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

            return loaded(output);
          }

          const fiber = yield* importArtifact(
            owner,
            record,
            Effect.gen(loadWhenReleased),
            3600,
            allowImport,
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
              projectId: owner.projectId,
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
              projectId: owner.projectId,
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
          readonly load: Effect.Effect<LoadedOutput, SourceLost>;
          /** Require these fields of the typed error. */
          readonly failure: object;
        }>([
          {
            fault: "a truncated file",
            load: Effect.succeed(loaded(output.subarray(0, 4))),
            failure: {
              _tag: "ImportRefused",
              reason: "Mismatch",
            },
          },
          {
            fault: "other bytes of equal length",
            load: Effect.succeed(loaded(otherOutput)),
            failure: {
              _tag: "ImportRefused",
              reason: "Mismatch",
            },
          },
          {
            fault: "bytes confirmed as another type",
            load: Effect.succeed(loaded(output, "application/json")),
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
        function* overlapImports(
          second: ImportRecord,
          permit: ImportPermit = allowImport,
          whileWaiting: Effect.Effect<void> = Effect.void,
        ) {
          const held = yield* holdImport(imported);

          const rival = yield* importArtifact(
            owner,
            second,
            Effect.succeed(loaded(output)),
            3600,
            permit,
          ).pipe(Effect.result, Effect.forkChild);

          yield* blockedOrEnded(rival);

          yield* whileWaiting;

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
              projectId: owner.projectId,
              ownerId: owner.actorId,
            });

            expectRecord(await readRecord(owner, other.operationId), {
              ...other,
              projectId: owner.projectId,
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

              return loaded(output);
            }

            /** Ask the case's rule at the moment of each question. */
            function decide() {
              return allows(loads);
            }

            /** Answer each question from the rule. */
            function askRule() {
              return Effect.sync(decide);
            }

            expectRefused(await attempt(imported, Effect.sync(loadOutput), askRule), "Denied");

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
              await attempt(imported, Effect.succeed(loaded(output)), refuseImport),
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
              projectId: owner.projectId,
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
              projectId: owner.projectId,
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
              projectId: owner.projectId,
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

        /** Build a permit that allows until its right is withdrawn. */
        function withdrawableRight() {
          let held = true;

          /** Report whether the right is still held. */
          function isHeld() {
            return held;
          }

          /** Answer every later question with a refusal. */
          function endRight() {
            held = false;
          }

          /** Answer each question from the right as it stands then. */
          function askRight() {
            return Effect.sync(isHeld);
          }

          return {
            permit: askRight,
            withdraw: Effect.sync(endRight),
          };
        }

        /** An operation ends with these fields of its outcome. */
        function expectOutcome(observed: unknown, expected: object) {
          expect(observed).toMatchObject(expected);
        }

        test.each<{
          /** Name the waiting record in the case title. */
          readonly record: string;
          /** Replace these facts of the first record in the waiting call. */
          readonly change: Partial<ImportRecord>;
          /** Require this outcome of the same call under a lasting permit. */
          readonly control: object;
        }>([
          {
            record: "a conflicting record",
            change: {
              tool: "oxlint",
            },
            control: {
              _tag: "Failure",
              failure: {
                _tag: "ImportRefused",
                reason: "Conflict",
              },
            },
          },
          {
            record: "an equal record",
            change: {},
            control: {
              _tag: "Success",
              success: outputRef,
            },
          },
        ])(
          "denies a waiting import of $record whose permit was withdrawn",
          /** A caller who lost the right learns nothing about the committed import. */
          async function denyWaitingImport({ change, control }) {
            const second = {
              ...imported,
              ...change,
            };

            const right = withdrawableRight();

            /** Withdraw the second call's right while it waits for the first one. */
            function* overlapAndWithdraw() {
              return yield* overlapImports(second, right.permit, right.withdraw);
            }

            const observed = await database().runPromise(Effect.gen(overlapAndWithdraw));

            expectImported(observed.first, outputRef);

            expectRefused(observed.second, "Denied");

            const entries = await audit();

            expectAudit(entries, [allowedEntry, deniedEntry]);

            expectRedacted(entries, [outputDigest, imported.operationId]);

            expectOutcome(await importOutput(second), control);

            expectRows(await stored(), [
              {
                imports: 1,
                objects: 1,
              },
            ]);
          },
        );

        /** Fork a transaction that takes a lock and keeps it until it is released. */
        function* holdLock<A, E>(take: Effect.Effect<A, E>) {
          const sql = yield* SqlClient.SqlClient;

          const locked = yield* Deferred.make<void>();

          const release = yield* Deferred.make<void>();

          /** Take the lock, announce it and keep the transaction open until the release. */
          function* lockUntilReleased() {
            yield* take;

            yield* Deferred.succeed(locked, undefined);

            yield* Deferred.await(release);
          }

          const fiber = yield* sql
            .withTransaction(Effect.gen(lockUntilReleased))
            .pipe(Effect.forkChild);

          // A transaction that ends before it locks must fail the test instead of hanging it.
          yield* Effect.raceFirst(Deferred.await(locked), Fiber.join(fiber));

          return {
            fiber,
            release,
          };
        }

        /** Lock the row of the imported bytes until it is released. */
        function* holdBytes() {
          const sql = yield* SqlClient.SqlClient;

          return yield* holdLock(
            sql`select 1 from tessera_artifacts where digest=${outputDigest} for update`,
          );
        }

        /** Start an operation on locked bytes, act while it waits, then free the bytes. */
        function waitForBytes<A, E>(
          operation: Effect.Effect<A, E, SqlClient.SqlClient>,
          whileWaiting: Effect.Effect<void>,
        ) {
          /** Keep the lock until the operation waits for it and the action is done. */
          function* lockStartAndRelease() {
            const lock = yield* holdBytes();

            const waiting = yield* operation.pipe(Effect.forkChild);

            yield* blockedOrEnded(waiting);

            yield* whileWaiting;

            yield* Deferred.succeed(lock.release, undefined);

            yield* Fiber.join(lock.fiber);

            return yield* Fiber.join(waiting);
          }

          return Effect.gen(lockStartAndRelease);
        }

        /** Repeat the committed import under a permit, with a load that must not run. */
        function repeatUnder(permit: ImportPermit) {
          return Effect.result(
            importArtifact(owner, imported, Effect.fail("load ran"), 3600, permit),
          );
        }

        test(
          "denies a repeated import whose permit is withdrawn while it waits for the bytes",
          /** The right must still hold when the reference is returned. */
          async function denyWaitingRepetition() {
            expectImported(await importOutput(), outputRef);

            const right = withdrawableRight();

            expectRefused(
              await database().runPromise(waitForBytes(repeatUnder(right.permit), right.withdraw)),
              "Denied",
            );

            const entries = await audit();

            expectAudit(entries, [allowedEntry, deniedEntry]);

            expectRedacted(entries, [outputDigest, imported.operationId]);

            expectImported(
              await database().runPromise(waitForBytes(repeatUnder(allowImport), Effect.void)),
              outputRef,
            );
          },
        );

        test(
          "refuses a read whose permit is withdrawn while it waits for the bytes",
          /** The right must still hold when the record is returned. */
          async function refuseWaitingRead() {
            expectImported(await importOutput(), outputRef);

            const right = withdrawableRight();

            /** Allow the read for as long as it lasts. */
            function allowRead() {
              return Effect.succeed(true);
            }

            const refused = readUnder(owner, imported.operationId, right.permit);

            expectFailure(await database().runPromise(waitForBytes(refused, right.withdraw)), {
              _tag: "EvidenceUnavailable",
            });

            const allowed = readUnder(owner, imported.operationId, allowRead);

            expectRecord(await database().runPromise(waitForBytes(allowed, Effect.void)), {
              ...imported,
              projectId: owner.projectId,
              ownerId: owner.actorId,
            });
          },
        );

        /** Build a permit that allows one operation and keeps every question. */
        function permitFor<Question extends ReadQuestion>(operationId: string) {
          const asked: Question[] = [];

          /** Keep the question and allow it only for the chosen operation. */
          function decide(question: Question) {
            asked.push(question);

            return Effect.succeed(question.operationId === operationId);
          }

          return {
            asked,
            decide,
          };
        }

        /** A permit was asked at least once, and every question was exactly this one. */
        function expectAskedOnlyAbout<Question>(asked: readonly Question[], expected: Question) {
          expect(asked.length).toBeGreaterThan(0);

          for (const question of asked) {
            expect(question).toStrictEqual(expected);
          }
        }

        test(
          "asks for each operation although two of them share their bytes",
          /** A grant on equal bytes does not carry one operation's decision to another. */
          async function askForEachOperation() {
            const other = {
              ...imported,
              operationId: "OP-orca",
              producer: "orca",
            };

            expectImported(await importOutput(), outputRef);

            expectImported(await importOutput(other), outputRef);

            await grantOutput();

            const first = permitFor(imported.operationId);

            expectRecord(
              await database().runPromise(readUnder(reader, imported.operationId, first.decide)),
              {
                ...imported,
                projectId: owner.projectId,
                ownerId: owner.actorId,
              },
            );

            expectAskedOnlyAbout(first.asked, keyOf(imported.operationId));

            const second = permitFor(imported.operationId);

            expectFailure(
              await database().runPromise(readUnder(reader, other.operationId, second.decide)),
              {
                _tag: "EvidenceUnavailable",
              },
            );

            expectAskedOnlyAbout(second.asked, keyOf(other.operationId));

            expectRecord(await readRecord(reader, other.operationId), {
              ...other,
              projectId: owner.projectId,
              ownerId: owner.actorId,
            });
          },
        );

        test(
          "asks for exactly the import that is about to be stored",
          /** The permit sees the whole record and its owner, so it can decide about one operation. */
          async function askForExactImport() {
            const other = {
              ...imported,
              operationId: "OP-orca",
            };

            const permit = permitFor<ImportQuestion>(imported.operationId);

            const load = Effect.succeed(loaded(output));

            expectImported(await attempt(imported, load, permit.decide), outputRef);

            expectAskedOnlyAbout(permit.asked, {
              ...imported,
              ownerId: owner.actorId,
            });

            expectRefused(await attempt(other, load, permit.decide), "Denied");

            expectRows(await stored(), [
              {
                imports: 1,
                objects: 1,
              },
            ]);
          },
        );

        test(
          "records a denial although the caller is interrupted while it is written",
          /** A refusal that was already decided stays on record when its caller gives up. */
          async function keepInterruptedDenial() {
            /** Interrupt the refused import while its audit entry waits for the table. */
            function* interruptWaitingDenial() {
              const sql = yield* SqlClient.SqlClient;

              const lock = yield* holdLock(
                sql`lock table tessera_audit in share row exclusive mode`,
              );

              const denied = yield* importArtifact(
                owner,
                imported,
                Effect.succeed(loaded(output)),
                3600,
                refuseImport,
              ).pipe(Effect.result, Effect.forkChild);

              yield* blockedOrEnded(denied);

              // The interruption must be under way before the lock lets the audit entry through.
              const interrupting = yield* Fiber.interrupt(denied).pipe(
                Effect.forkChild({
                  startImmediately: true,
                }),
              );

              // The interruption has to reach the waiting import while the lock is still held.
              yield* sql`select pg_sleep(0.3)`;

              yield* Deferred.succeed(lock.release, undefined);

              yield* Fiber.join(lock.fiber);

              yield* Fiber.join(interrupting);
            }

            await database().runPromise(Effect.gen(interruptWaitingDenial));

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
          "records one denial although the caller is interrupted during the rollback",
          /** A refusal that an interruption replaces stays on record, and only once. */
          async function keepDenialHiddenByInterruption() {
            /** Refuse at once and interrupt the asking fiber on a later turn of the event loop. */
            function refuseAndScheduleInterruption(caller: Fiber.Fiber<unknown, unknown>) {
              /** Interrupt the import while it waits for its rollback. */
              function interruptCaller() {
                caller.interruptUnsafe();
              }

              /** Schedule the interruption and refuse without another pause. */
              function scheduleAndRefuse() {
                setImmediate(interruptCaller);

                return false;
              }

              return Effect.sync(scheduleAndRefuse);
            }

            /** Hand the fiber that runs the import to the refusal. */
            function refuseAndInterrupt() {
              return Effect.withFiber(refuseAndScheduleInterruption);
            }

            /** The interruption reached the import. Effect can report the refusal beside it. */
            function expectInterrupted(observed: Exit.Exit<unknown, unknown>) {
              expect(Exit.hasInterrupts(observed)).toBe(true);
            }

            const load = Effect.succeed(loaded(output));

            const exit = await database().runPromiseExit(
              importArtifact(owner, imported, load, 3600, refuseAndInterrupt),
            );

            expectInterrupted(exit);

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
          "keeps a collected import expired after another operation imports the same bytes",
          /** Bytes that are stored again restore no earlier import. */
          async function keepExpiredBesideEqualBytes() {
            const other = {
              ...imported,
              operationId: "OP-orca",
              producer: "orca",
            };

            expectImported(await importOutput(imported, output, 0), outputRef);

            expectImported(await importOutput(), outputRef);

            expectCollectedDigests(await collect(), [outputDigest]);

            expectImported(await importOutput(other), outputRef);

            expectFailure(await importOutput(), {
              _tag: "EvidenceUnavailable",
            });

            expectFailure(await readRecord(), {
              _tag: "EvidenceUnavailable",
            });

            expectRecord(await readRecord(owner, other.operationId), {
              ...other,
              projectId: owner.projectId,
              ownerId: owner.actorId,
            });

            expectImported(await importOutput(other), outputRef);

            expectRows(await stored(), [
              {
                imports: 2,
                objects: 1,
              },
            ]);
          },
        );

        /** Replace the stored bytes of the output, past the database's own integrity check. */
        async function damageOutput() {
          const sql = await database().runPromise(SqlClient.SqlClient);

          await database().runPromise(
            sql`alter table tessera_artifacts drop constraint artifact_integrity`,
          );

          await database().runPromise(
            sql`update tessera_artifacts set content=decode('00','hex') where digest=${outputDigest}`,
          );
        }

        /** Put the recorded bytes back under the damaged object. */
        async function repairOutput() {
          const sql = await database().runPromise(SqlClient.SqlClient);

          await database().runPromise(
            sql`update tessera_artifacts set content=${output} where digest=${outputDigest}`,
          );
        }

        /** Read how long the stored objects are retained, as the database writes it. */
        async function retention() {
          const sql = await database().runPromise(SqlClient.SqlClient);

          return database().runPromise(
            sql`select retain_until::text as retention from tessera_artifacts`,
          );
        }

        /** The retention moved, so an unchanged one would have shown a rolled back extension. */
        function expectExtended(observed: unknown, earlier: readonly object[]) {
          expect(observed).not.toEqual(earlier);
        }

        test(
          "refuses an import over a damaged object and leaves its retention",
          /** A new record must not point at bytes that nobody can read. */
          async function refuseDamagedObject() {
            const other = {
              ...imported,
              operationId: "OP-orca",
              producer: "orca",
            };

            expectImported(await importOutput(), outputRef);

            await damageOutput();

            const before = await retention();

            expectFailure(await importOutput(other, output, 7200), {
              _tag: "EvidenceUnavailable",
            });

            expectRows(await stored(), [
              {
                imports: 1,
                objects: 1,
              },
            ]);

            expectRows(await retention(), before);

            expectAudit(await audit(), [allowedEntry]);

            await repairOutput();

            expectImported(await importOutput(other, output, 7200), outputRef);

            expectRows(await stored(), [
              {
                imports: 2,
                objects: 1,
              },
            ]);

            expectExtended(await retention(), before);
          },
        );

        test(
          "refuses an import inside another transaction before any question",
          /** A rollback of the outer transaction could remove the record of a denial. */
          async function refuseNestedImport() {
            let asked = 0;

            let loads = 0;

            /** Count the question and refuse it. */
            function countAndRefuse() {
              asked += 1;

              return false;
            }

            /** Answer each question with a counted refusal. */
            function askRefusal() {
              return Effect.sync(countAndRefuse);
            }

            /** Count the load and deliver the output. */
            function loadOutput() {
              loads += 1;

              return loaded(output);
            }

            const load = Effect.sync(loadOutput);

            /** Try the import inside a transaction, which then writes on its own. */
            function* importInsideTransaction() {
              const sql = yield* SqlClient.SqlClient;

              const outcome = yield* Effect.result(
                importArtifact(owner, imported, load, 3600, askRefusal),
              );

              yield* sql`create table outer_work as select 1 as committed`;

              return outcome;
            }

            const sql = await database().runPromise(SqlClient.SqlClient);

            const nested = await database().runPromise(
              sql.withTransaction(Effect.gen(importInsideTransaction)),
            );

            expectRefused(nested, "Nested");

            expectLoads(asked, 0);

            expectLoads(loads, 0);

            expectRows(await stored(), [
              {
                imports: 0,
                objects: 0,
              },
            ]);

            expectAudit(await audit(), []);

            expectRows(await database().runPromise(sql`select committed from outer_work`), [
              {
                committed: 1,
              },
            ]);

            expectRefused(await attempt(imported, load, askRefusal), "Denied");

            expectLoads(asked, 1);

            expectAudit(await audit(), [deniedEntry]);
          },
        );

        test(
          "records the policy that decided",
          /** Both outcomes name the caller's policy, and a blank name asks no question. */
          async function recordDecidingPolicy() {
            const other = {
              ...imported,
              operationId: "OP-orca",
            };

            const load = Effect.succeed(loaded(output));

            const policy = "imports-v2";

            const permit = permitFor<ImportQuestion>(imported.operationId);

            expectFailure(await attempt(imported, load, permit.decide, 3600, " "), {
              _tag: "SchemaError",
            });

            expectLoads(permit.asked.length, 0);

            expectAudit(await audit(), []);

            expectRefused(await attempt(imported, load, refuseImport, 3600, policy), "Denied");

            expectImported(await attempt(imported, load, permit.decide, 3600, policy), outputRef);

            expectRefused(await attempt(other, load, refuseImport), "Denied");

            expectImported(await attempt(other, load), outputRef);

            expectAudit(await audit(), [
              {
                ...deniedEntry,
                policy,
                reason: "forbidden",
              },
              {
                ...allowedEntry,
                target: imported.operationId,
                policy,
                reason: "allow",
              },
              {
                ...deniedEntry,
                reason: "forbidden",
              },
              {
                ...allowedEntry,
                target: other.operationId,
                policy: "client-v1",
                reason: "allow",
              },
            ]);
          },
        );

        /** Time one import while another connection keeps the audit table locked. */
        function importWhileAuditBlocked(permit: ImportPermit) {
          /** Hold the lock until the import ends, or long enough to show that nothing limits it. */
          function* timeBlockedImport() {
            const sql = yield* SqlClient.SqlClient;

            const lock = yield* holdLock(sql`lock table tessera_audit in share row exclusive mode`);

            // Without a time limit on the write, this release fails the test instead of hanging it.
            const guard = yield* Effect.sleep("12 seconds").pipe(
              Effect.andThen(Deferred.succeed(lock.release, undefined)),
              Effect.forkChild,
            );

            const load = Effect.succeed(loaded(output));

            const started = performance.now();

            const outcome = yield* Effect.result(
              importArtifact(owner, imported, load, 3600, permit),
            );

            const elapsed = performance.now() - started;

            // A cancellation under way must reach the statement before the lock lets it through.
            yield* sql`select pg_sleep(0.5)`;

            yield* Fiber.interrupt(guard);

            yield* Deferred.succeed(lock.release, undefined);

            yield* Fiber.join(lock.fiber);

            return {
              outcome,
              elapsed,
            };
          }

          return Effect.gen(timeBlockedImport);
        }

        /** The blocked write ends as a typed failure around the stated limit of five seconds. */
        function expectTimelyAuditFailure(observed: {
          /** Keep the import's success or typed failure. */
          readonly outcome: unknown;
          /** Measure the import's duration in milliseconds. */
          readonly elapsed: number;
        }) {
          const tag: AuditUnavailable["_tag"] = "AuditUnavailable";

          expectFailure(observed.outcome, {
            _tag: tag,
          });

          expect(observed.elapsed).toBeGreaterThan(4000);

          expect(observed.elapsed).toBeLessThan(9000);
        }

        test(
          "ends a blocked audit write in time",
          {
            timeout: 40_000,
          },

          /** Neither a denial nor an allowed import waits for the audit table without end. */
          async function limitBlockedAudit() {
            const denied = await database().runPromise(importWhileAuditBlocked(refuseImport));

            expectTimelyAuditFailure(denied);

            const allowed = await database().runPromise(importWhileAuditBlocked(allowImport));

            expectTimelyAuditFailure(allowed);

            expectRows(await stored(), [
              {
                imports: 0,
                objects: 0,
              },
            ]);

            expectAudit(await audit(), []);

            const load = Effect.succeed(loaded(output));

            expectRefused(await attempt(imported, load, refuseImport), "Denied");

            expectImported(await attempt(imported, load), outputRef);

            expectAudit(await audit(), [deniedEntry, allowedEntry]);
          },
        );

        /** Allow the two questions up to the reservation and refuse every later one. */
        function rightUntilReserved() {
          let asked = 0;

          /** Count the question and answer it from its position. */
          function countAndDecide() {
            asked += 1;

            return asked <= 2;
          }

          /** Answer each question when it is asked. */
          function askRight() {
            return Effect.sync(countAndDecide);
          }

          /** Tell how many questions have been asked. */
          function questions() {
            return asked;
          }

          return {
            permit: askRight,
            questions,
          };
        }

        /** List every import and object with all of their columns. */
        async function rows() {
          const sql = await database().runPromise(SqlClient.SqlClient);

          return database().runPromise(sql`select
            (select jsonb_agg(to_jsonb(i) order by operation_id)::text from tessera_imports i)
              as imports,
            (select jsonb_agg(to_jsonb(a) order by digest)::text from tessera_artifacts a)
              as objects`);
        }

        /** Leave the committed import as it is. */
        async function keepImport() {}

        /** Collect the unretained bytes, which marks their import as expired. */
        async function expireImport() {
          expectCollectedDigests(await collect(), [outputDigest]);
        }

        test.each<{
          /** Name the other failure in the case title. */
          readonly failure: string;
          /** Replace these facts of the first record in the repeated call. */
          readonly change: Partial<ImportRecord>;
          /** Change the committed import before the repeated call. */
          readonly disturb: () => Promise<void>;
          /** Require this failure of the same call under a lasting right. */
          readonly control: object;
        }>([
          {
            failure: "another record",
            change: {
              tool: "oxlint",
            },
            disturb: keepImport,
            control: {
              _tag: "ImportRefused",
              reason: "Conflict",
            },
          },
          {
            failure: "damaged bytes",
            change: {},
            disturb: damageOutput,
            control: {
              _tag: "EvidenceUnavailable",
            },
          },
          {
            failure: "expired",
            change: {},
            disturb: expireImport,
            control: {
              _tag: "EvidenceUnavailable",
            },
          },
        ])(
          "hides why a repeated import failed once the right has ended: $failure",
          /** A caller who lost the right learns nothing about the stored record. */
          async function hideRepeatFailure({ change, disturb, control }) {
            expectImported(await importOutput(imported, output, 0), outputRef);

            await disturb();

            const second = {
              ...imported,
              ...change,
            };

            const load = Effect.succeed(loaded(output));

            const right = rightUntilReserved();

            const before = await rows();

            expectRefused(await attempt(second, load, right.permit), "Denied");

            expectLoads(right.questions(), 3);

            const entries = await audit();

            expectAudit(entries, [allowedEntry, deniedEntry]);

            expectRedacted(entries, [outputDigest, imported.operationId]);

            expectRows(await rows(), before);

            expectFailure(await attempt(second, load), control);
          },
        );

        test(
          "hides a mismatched load once the right has ended",
          /** A failure of the first store is hidden like that of a repetition. */
          async function hideStoreFailure() {
            const load = Effect.succeed(loaded(otherOutput));

            const right = rightUntilReserved();

            expectRefused(await attempt(imported, load, right.permit), "Denied");

            expectLoads(right.questions(), 3);

            expectAudit(await audit(), [deniedEntry]);

            expectRows(await stored(), [
              {
                imports: 0,
                objects: 0,
              },
            ]);

            expectRefused(await attempt(imported, load), "Mismatch");
          },
        );
      },
    );

    /** Decode the bytes of a stored wait, or fail the test. */
    function decodedWait(content: Uint8Array) {
      const stored: unknown = JSON.parse(Buffer.from(content).toString("utf8"));

      return Result.getOrThrow(decodeChangeObservation(stored));
    }

    /** The restored wait equals the stored one in every field. */
    function expectStoredWait(observed: unknown, expected: unknown) {
      expect(observed).toStrictEqual(expected);
    }

    test(
      "keep a stored wait readable for its project alone after reconnect",
      /** A restarted process decodes the same wait from the stored bytes. */
      async function restoreStoredWait() {
        const content = Buffer.from(JSON.stringify(storedWait));

        const saved = await database().runPromise(storeArtifact(owner, content, 3600));

        await reconnect();

        const restored = await database().runPromise(readArtifact(owner, saved));

        expectStoredWait(decodedWait(restored), storedWait);

        const stranger = {
          ...owner,
          projectId: "PROJECT-b",
        };

        expectArtifactFailure(
          await database().runPromise(Effect.result(readArtifact(stranger, saved))),
          "EvidenceUnavailable",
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
