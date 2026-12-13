import { createHash } from "node:crypto";
import { Effect, Result } from "effect";
import { SqlClient } from "effect/sql";
import { beforeEach, expect, test } from "vitest";
import { migrate } from "./migrations.ts";
import { postgresSuite } from "./postgres-fixture.ts";
import { startExecution } from "./postgres.ts";
import {
  storeArtifact,
  readArtifact,
  collectArtifacts,
  setReader,
  type Reference,
} from "./postgres-artifacts.ts";

const owner = { projectId: "PROJECT-a", actorId: "ACTOR-owner" };
const reader = { ...owner, actorId: "ACTOR-reader" };
const bytes = Buffer.alloc(2 ** 20, 171);
const digest = createHash("sha256").update(bytes).digest("hex");
const ref = { ownerId: owner.actorId, digest };

postgresSuite("protected evidence", ({ database, reconnect }) => {
  beforeEach(async () => {
    await database().runPromise(migrate);
  });

  const store = (seconds = 0) => database().runPromise(storeArtifact(owner, bytes, seconds));
  const grant = (allow: boolean) =>
    database().runPromise(setReader(owner, digest, reader.actorId, allow));
  const collect = () => database().runPromise(collectArtifacts(owner));
  const read = (who = reader) => database().runPromise(Effect.result(readArtifact(who, ref)));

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
      () => Effect.succeed({ ...reader, target: command.taskId, policy: "v1", reason: "allow" }),
      required,
    );
  }

  function submit(required: readonly Reference[], version = 0) {
    return database().runPromise(Effect.result(start(required, version)));
  }

  async function progress() {
    const sql = await database().runPromise(SqlClient.SqlClient);
    return database().runPromise(sql`select version, digest from tessera_runs
   join tessera_journal using(project_id,run_id)
   join tessera_outbox using(event_id)
   left join tessera_evidence using(project_id,run_id,sequence)`);
  }

  test("retrieve exact bytes after reconnect and retain a published object through collection", async () => {
    expect(await store()).toEqual(ref);
    expect(Result.isFailure(await read())).toBe(true);
    await grant(true);
    await reconnect();

    const restored = Result.getOrThrow(await read());
    expect(Buffer.compare(restored, bytes)).toBe(0);
    expect(Result.isFailure(await read({ ...reader, projectId: "PROJECT-b" }))).toBe(true);

    const receipt = Result.getOrThrow(await submit([ref]));
    expect(Result.getOrThrow(await submit([ref]))).toEqual(receipt);
    expect(Result.isFailure(await submit([]))).toBe(true);
    expect(await collect()).toEqual([]);
    expect(await progress()).toEqual([{ version: 1, digest }]);
  });

  test("content damage blocks both retrieval and advancement", async () => {
    await store();
    await grant(true);
    Result.getOrThrow(await submit([ref]));

    const sql = await database().runPromise(SqlClient.SqlClient);
    await database().runPromise(
      sql`alter table tessera_artifacts drop constraint artifact_integrity`,
    );
    await database().runPromise(sql`update tessera_artifacts set content=decode('00','hex')`);

    expect(await read()).toMatchObject({ failure: { _tag: "EvidenceUnavailable" } });
    expect(await submit([], 1)).toMatchObject({ failure: { _tag: "EvidenceUnavailable" } });
    expect(await progress()).toEqual([{ version: 1, digest }]);
  });

  test("revocation blocks reads, receipt replay and subsequent advancement", async () => {
    await store();
    await grant(true);
    Result.getOrThrow(await submit([ref]));
    await grant(false);

    expect(Result.isFailure(await read())).toBe(true);
    expect(Result.isFailure(await submit([ref]))).toBe(true);
    expect(Result.isFailure(await submit([], 1))).toBe(true);
    expect(await progress()).toEqual([{ version: 1, digest }]);
    expect(await collect()).toEqual([]);
  });

  test("interrupted upload and a missing second object leave no transition or pin", async () => {
    const sql = await database().runPromise(SqlClient.SqlClient);
    const interrupted = sql.withTransaction(
      Effect.gen(function* () {
        yield* storeArtifact(owner, bytes, 0);
        return yield* Effect.interrupt;
      }),
    );

    expect((await database().runPromiseExit(interrupted))._tag).toBe("Failure");
    expect(Result.isFailure(await read(owner))).toBe(true);

    await store();
    await grant(true);
    expect(Result.isFailure(await submit([ref, { ...ref, digest: "f".repeat(64) }]))).toBe(true);
    expect(await progress()).toEqual([]);
    expect(await collect()).toEqual([digest]);
    expect(Result.isFailure(await read(owner))).toBe(true);
  });

  test("a failed reference insert rolls back journal, receipt and outbox together", async () => {
    await store();
    await grant(true);
    const sql = await database().runPromise(SqlClient.SqlClient);
    await database().runPromise(
      sql`alter table tessera_evidence add constraint fault check(false)`,
    );
    expect(Result.isFailure(await submit([ref]))).toBe(true);
    expect(await progress()).toEqual([]);

    await database().runPromise(sql`alter table tessera_evidence drop constraint fault`);
    Result.getOrThrow(await submit([ref]));
    expect(await progress()).toEqual([{ version: 1, digest }]);
  });

  test("a duplicate upload cannot shorten retention", async () => {
    await store(3600);
    await store();
    expect(await collect()).toEqual([]);
    expect(Result.isSuccess(await read(owner))).toBe(true);
  });

  test(
    "collect more expired objects than the SQL parameter limit",
    { timeout: 30000 },
    async () => {
      const sql = await database().runPromise(SqlClient.SqlClient);
      await database().runPromise(sql`insert into tessera_artifacts
     select ${owner.projectId},${owner.actorId},encode(sha256(int4send(i)),'hex'),int4send(i),now()
     from generate_series(1,65536) as i`);

      expect(await collect()).toHaveLength(65536);
      expect(await collect()).toEqual([]);
    },
  );

  test("publication holds both the object and its grant until commit", async () => {
    await store();
    await grant(true);
    const sql = await database().runPromise(SqlClient.SqlClient);

    const revoke = sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`set local lock_timeout='100ms'`;
        yield* setReader(owner, digest, reader.actorId, false);
      }),
    );

    const pending = sql.withTransaction(
      Effect.gen(function* () {
        yield* start([ref]);

        // Independent runtime calls use other connections before the outer commit.
        const removed = yield* Effect.promise(collect);
        const denied = yield* Effect.promise(() => database().runPromise(Effect.result(revoke)));

        return { removed, denied };
      }),
    );

    const { removed, denied } = await database().runPromise(pending);
    expect(removed).toEqual([]);
    expect(denied).toMatchObject({ failure: { _tag: "SqlError" } });
    expect(await progress()).toEqual([{ version: 1, digest }]);

    await grant(false);
    expect(await read()).toMatchObject({ failure: { _tag: "EvidenceUnavailable" } });
  });

  test("collection racing publication cannot leave dangling evidence", async () => {
    await store();
    await grant(true);
    const [published, removed] = await Promise.all([submit([ref]), collect()]);
    if (Result.isSuccess(published)) {
      expect(removed).toEqual([]);
      expect(await progress()).toEqual([{ version: 1, digest }]);
      expect(Result.isSuccess(await read())).toBe(true);
    } else {
      expect(removed).toEqual([digest]);
      expect(await progress()).toEqual([]);
    }
  });
});
