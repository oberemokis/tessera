import { remember } from "./finding.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { beforeEach, expect, test } from "vitest";
import { migrate } from "../state/migrations.ts";
import { postgresSuite } from "../state/postgres-fixture.ts";
import { startExecution } from "../state/postgres.ts";
import { collectArtifacts, readArtifact, storeArtifact } from "../state/postgres-artifacts.ts";
import { append, restore, migrateContinuity, type Authority } from "./continuity.ts";
import { recover } from "./recover.ts";

const owner = { projectId: "PROJECT-a", actorId: "ACTOR-owner" };
const target = { ...owner, runId: "RUN-one", execution: "EXEC-one" };
const scope = { ...target, role: "developer", snapshot: "tree", stage: "build", root: "/fixture" };
const allow: Authority = () => true;
const input = {
  kind: "input",
  instruction: "Use old route",
  decisions: ["Preserve names"],
  criteria: ["integration", "review"],
  work: ["resolve conflict"],
} as const;
const correction = { ...input, instruction: "Use corrected route" };
const begin = { kind: "begin", operation: "OP-first", criterion: "integration" } as const;
const plan = {
  scope,
  model: "small",
  window: 4096,
  output: 256,
  tools: 128,
  measure: (text: string) => Buffer.byteLength(text),
  settings: () => ({ values: {}, origins: {} }),
  skills: {
    catalog: new Map(),
    request: {
      harness: "audit",
      task: "change",
      paths: [],
      imports: [],
      tools: [],
      majors: new Map(),
      required: [],
      packs: [],
      manual: [],
      requested: [],
      budget: 1024,
    },
  },
};
const access = { allow: () => Effect.succeed(true), readArtifact };

function start() {
  const command = {
    ...owner,
    runId: target.runId,
    executionId: target.execution,
    taskId: "TASK-a",
    requestId: "REQUEST-one",
    expectedVersion: 0,
    schemaVersion: 1,
    _tag: "StartExecution",
  };

  return startExecution(
    command,
    () => Effect.succeed({ ...owner, target: command.taskId, policy: "v1", reason: "allow" }),
    [],
  );
}

async function interruptTool(correct: () => Promise<unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "handoff-"));
  const receipt = join(dir, "receipt");
  const tool = spawn(
    process.execPath,
    [
      "-e",
      `require("fs").writeFileSync(process.argv[1],"OP-first:passed");process.stdout.write("running");process.stdin.resume()`,
      receipt,
    ],
    { env: {} },
  );
  const exit = once(tool, "exit");

  try {
    await once(tool.stdout, "data");
    await correct();

    tool.kill();
    await exit;

    return readFileSync(receipt);
  } finally {
    tool.kill();
    rmSync(dir, { recursive: true, force: true });
  }
}

postgresSuite("durable context", ({ database, reconnect }) => {
  beforeEach(async () => {
    await database().runPromise(migrate);
    await database().runPromise(migrateContinuity);
    await database().runPromise(start());
    await save(0, input);
  });

  function save(version: number, event: unknown) {
    return database().runPromise(append(scope, version, event, allow));
  }

  function resume() {
    return database().runPromise(recover(plan, allow, access));
  }

  test("reconcile an interrupted operation after losing chat and never credit the old revision", async () => {
    await save(1, begin);
    const receipt = await interruptTool(() => save(2, correction));
    await reconnect();

    expect(await resume()).toEqual({
      ready: false,
      version: 3,
      operation: "OP-first",
      reason: "Reconcile",
    });
    expect(receipt.toString()).toBe("OP-first:passed");
    const ref = await database().runPromise(storeArtifact(owner, receipt, 0));
    const settled = { kind: "settle", operation: "OP-first", outcome: "passed", ref };
    await expect(save(3, { ...settled, operation: "OP-other" })).rejects.toThrow();
    await save(3, settled);

    expect(await database().runPromise(collectArtifacts(owner))).toEqual([]);
    await reconnect();

    const packet = await resume();
    if (!packet.ready) throw Error("blocked");

    expect(packet.version).toBe(4);
    expect(packet.payload).toContain("Use corrected route");
    expect(packet.payload).not.toContain("Use old route");
    expect(packet.payload).not.toContain("OP-first:passed");
    expect(packet.payload).toContain("resolve conflict");
    expect(packet.payload).toContain("Preserve names");
    expect(packet.outstanding).toEqual(["integration", "review"]);

    const history = await database().runPromise(restore(scope, allow));
    expect(history.evidence).toMatchObject([{ revision: 1, ref, outcome: "passed" }]);
    expect(history.revision).toBe(3);

    await save(4, { ...begin, operation: "OP-second" });
    await expect(save(5, { ...settled, operation: "OP-second" })).rejects.toThrow();
  });

  test("rebuild after compaction with no transcript and revalidate current evidence", async () => {
    const chat = [input.instruction, correction.instruction];
    await save(1, correction);
    await save(2, begin);
    const ref = await database().runPromise(
      storeArtifact(owner, Buffer.from("verified current route"), 60),
    );
    await save(3, { kind: "settle", operation: begin.operation, outcome: "passed", ref });
    chat.splice(0);

    await reconnect();
    const packet = await resume();
    if (!packet.ready) throw Error("blocked");

    expect(packet.outstanding).toEqual(["review"]);
    expect(packet.payload).toContain("verified current route");
    expect(packet.payload).not.toContain(input.instruction);
    expect(packet.payload).toContain(correction.instruction);

    const denied = await database().runPromise(
      recover(plan, allow, { ...access, allow: () => Effect.succeed(false) }),
    );
    expect(denied.ready).toBe(false);
    expect(denied).not.toHaveProperty("payload");
  });

  test("fence competing corrections and reject unauthorized, malformed and stale writes", async () => {
    await expect(
      database().runPromise(append(scope, 1, correction, () => false)),
    ).rejects.toThrow();
    await expect(save(1, { ...correction, chat: "private" })).rejects.toThrow();
    await expect(save(1, { ...correction, criteria: [] })).rejects.toThrow();

    const results = await Promise.all(
      [correction, { ...correction, instruction: "other" }].map((event) =>
        database().runPromise(Effect.result(append(scope, 1, event, allow))),
      ),
    );
    expect(results.filter(Result.isSuccess)).toHaveLength(1);
    await expect(save(1, begin)).rejects.toThrow();

    await expect(
      database().runPromise(
        restore({ ...scope, role: "guest" }, (who) => who.role === "developer"),
      ),
    ).rejects.toThrow();
    await expect(
      database().runPromise(restore({ ...scope, execution: "EXEC-other" }, allow)),
    ).rejects.toThrow();
  });

  test("keep a missing reference pending and distinguish failure from absence", async () => {
    await save(1, begin);
    const settled = { kind: "settle", operation: begin.operation, outcome: "failed" };
    await expect(
      save(2, { ...settled, ref: { ownerId: owner.actorId, digest: "0".repeat(64) } }),
    ).rejects.toThrow();
    expect(await resume()).toMatchObject({ reason: "Reconcile" });

    const ref = await database().runPromise(
      storeArtifact(owner, Buffer.from("failed verification"), 60),
    );
    await save(2, { ...settled, ref });
    const packet = await resume();
    if (!packet.ready) throw Error("blocked");

    expect(packet.outstanding).toContain("integration");
    expect(packet.payload).toContain("failed verification");
    await expect(save(3, begin)).rejects.toThrow();
  });

  test("discard a packet when another correction commits during artifact retrieval", async () => {
    await save(1, begin);
    const ref = await database().runPromise(storeArtifact(owner, Buffer.from("previous pass"), 60));
    await save(2, { kind: "settle", operation: begin.operation, outcome: "passed", ref });

    const race = {
      ...access,
      readArtifact: () =>
        Effect.gen(function* () {
          yield* append(scope, 3, correction, allow);

          return yield* readArtifact(owner, ref);
        }),
    };
    const result = await database().runPromise(recover(plan, allow, race));
    expect(result).toEqual({ ready: false, reason: "Stale" });

    const next = await resume();
    if (!next.ready) throw Error("blocked");

    expect(next.outstanding).toEqual(["integration", "review"]);
    expect(next.payload).not.toContain("previous pass");
  });

  test("retain curated findings separately from private execution history", async () => {
    const finding = { source: "guide", revision: "v2", finding: "Run the isolated checks" };
    const publish = (seconds: number, approved: boolean) =>
      database().runPromise(remember(owner, finding, seconds, () => approved));
    await expect(publish(60, false)).rejects.toThrow();

    const ref = await publish(0, true);
    const bytes = await database().runPromise(readArtifact(owner, ref));
    expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual({
      ...finding,
      kind: "finding",
      schemaVersion: 1,
    });
    expect(await database().runPromise(collectArtifacts(owner))).toEqual([ref.digest]);

    await publish(60, true);
    await reconnect();
    expect(await database().runPromise(collectArtifacts(owner))).toEqual([]);

    const packet = await resume();
    if (!packet.ready) throw Error("blocked");

    expect(packet.payload).toContain(input.instruction);
    expect(packet.payload).not.toContain(finding.finding);
  });
});
