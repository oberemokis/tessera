import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { Effect, Schedule, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { beforeEach, expect, test } from "vitest";
import { migrate } from "../state/migrations.ts";
import { postgresSuite } from "../state/postgres-fixture.ts";
import { startExecution } from "../state/postgres.ts";
import { type Options, openCode } from "./opencode.ts";
import { migrateOperations } from "./operations.ts";
import { fingerprint, type ReadProfile, scopeId } from "./read-profile.ts";
import { profile, scenario } from "./research-fixture.ts";
import { openCodeResearch, Research } from "./research.ts";
import { Sessions, Target } from "./runtime.ts";
import { fixture } from "./service-fixture.ts";

function work(id: string) {
  return S.decodeUnknownSync(Target)({
    projectId: "PROJECT-a",
    runId: "RUN-one",
    executionId: "EXEC-one",
    stageId: "STAGE-read",
    attemptId: `ATTEMPT-${id}`,
    operationId: `OP-${id}`,
    workspace: "left",
    snapshot: "tree",
  });
}

const target = work("one");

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
  (command) =>
    Effect.succeed({
      projectId: command.projectId,
      actorId: command.actorId,
      target: command.taskId,
      policy: "v1",
      reason: "allow",
    }),
);

function read(options: Options, source = profile(), task = target) {
  const layer = openCodeResearch(options, source);
  const submit = Research.use((service) => service.submit(task));
  const grant = Research.use((service) => service.grant(task));
  const observe = Research.use((service) => service.observe(task));

  const permit = grant.pipe(
    Effect.repeat({
      while: (value) => value === "waiting",
      times: 40,
      schedule: Schedule.spaced(100),
    }),
  );

  const finish = observe.pipe(
    Effect.repeat({
      while: (result) => result.state === "running" || result.state === "unknown",
      times: 40,
      schedule: Schedule.spaced(100),
    }),
  );

  return {
    submit: submit.pipe(Effect.provide(layer)),
    grant: permit.pipe(Effect.provide(layer)),
    observe: observe.pipe(Effect.provide(layer)),
    finish: finish.pipe(Effect.provide(layer)),
  };
}

function denied<A, E extends { reason: string }, R>(
  program: Effect.Effect<A, E, R>,
  reason: string,
) {
  return Effect.gen(function* () {
    const error = yield* Effect.flip(program);
    expect(error.reason).toBe(reason);
    expect(JSON.stringify(error)).not.toMatch(/private-|fixture-(alice|bob)/u);
  });
}

/** Drop only the acknowledgement after OpenCode has handled the permission reply. */
const loseGrant: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  const response = await fetch(request);

  if (request.method === "POST" && response.ok && response.url.includes("/permission")) {
    await response.arrayBuffer();
    throw Error("lost permission reply");
  }

  return response;
};

function pendingRequests(client: OpenCodeClient, sessionID: string) {
  const pending = Effect.tryPromise((signal) => client.permission.list({ sessionID }, { signal }));

  return Effect.runPromise(
    pending.pipe(
      Effect.repeat({
        while: (requests) => requests.length === 0,
        schedule: Schedule.spaced(100),
        times: 40,
      }),
      Effect.timeout("10 seconds"),
    ),
  );
}

async function pendingRead(options: Options, sessionID: string) {
  const client = OpenCode.make({ baseUrl: options.baseUrl, headers: options.headers });
  const requests = await pendingRequests(client, sessionID);
  expect(requests).toHaveLength(1);

  return { client, requests };
}

// Keep the live request pending, but expose a stricter native policy to the reconnecting client.
async function requireNativeApproval(client: OpenCodeClient, options: Options) {
  const location = { directory: options.directory };
  const agent = await client.agent.get({ agentID: "build", location });
  const ask = { action: "YouTrack_get_issue", resource: "*", effect: "ask" };
  const permissions = [...agent.data.permissions, ask];

  const transport: typeof fetch = (input, init) => {
    const request = new Request(input, init);

    if (new URL(request.url).pathname === "/api/agent/build")
      return Promise.resolve(Response.json({ ...agent, data: { ...agent.data, permissions } }));

    return fetch(request);
  };

  return read({ ...options, fetch: transport });
}

const callPage = S.Struct({
  data: S.Tuple([S.Struct({ type: S.Literal("assistant"), content: S.Array(S.Unknown) })]),
  cursor: S.Struct({ next: S.String }),
});

// Return the same tool observation on two consecutive pages with distinct cursors.
function overlap(conflict: boolean) {
  let replay: Response | undefined;

  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (!url.pathname.endsWith("/message")) return fetch(request);
    if (replay && url.searchParams.get("cursor") === "overlap") return replay;

    const response = await fetch(request);
    const page: unknown = await response.clone().json();
    if (replay || !S.is(callPage)(page)) return response;

    replay = response;
    const [item] = page.data;
    const data = conflict ? [{ ...item, content: [] }] : page.data;

    return Response.json({ data, cursor: { next: "overlap" } });
  };

  return transport;
}

function revokeAfterFirstPage(options: Options) {
  let pages = 0;

  const transport: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (new URL(response.url).pathname.endsWith("/message")) pages++;

    return response;
  };

  return {
    options: { ...options, fetch: transport, allow: () => pages === 0 },
    count: () => pages,
  };
}

function forbiddenCalls(source: ReadProfile) {
  const write = { ...source.query, scope: scopeId(source.access) };
  const code = `return await tools.YouTrack.save_issue(${JSON.stringify(write)})`;

  return [
    { name: "YouTrack_save_issue", input: write },
    { name: "execute", input: { code } },
    { name: "shell", input: { command: "touch unexpected-write" } },
  ];
}

function hit(session: string, account: string) {
  return { session, tool: "get_issue", account, key: "T-1" };
}

function complete(request: ReturnType<typeof read>) {
  return Effect.gen(function* () {
    const session = yield* request.submit;
    expect(yield* request.grant).toBe("sent");

    const result = yield* request.finish;
    assert(result.state === "completed");
    expect(result.provenance.session).toBe(session);

    return result.provenance;
  });
}

const persisted = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`select * from tessera_opencode`;

  expect(rows.length).toBeGreaterThan(0);
  expect(JSON.stringify(rows)).not.toMatch(/private-|fixture-(alice|bob)|T-1|authorization/iu);
});

function restricted(options: Options, source: ReadProfile) {
  return Effect.gen(function* () {
    const changed = { ...source, query: { key: "T-2" } };

    yield* denied(read(options, changed).observe, "UnknownOutcome");
    yield* denied(read(options, profile("bob")).observe, "UnknownOutcome");
    yield* denied(read({ ...options, allow: () => false }).observe, "Denied");

    const normal = Sessions.use((s) => s.locate(target)).pipe(Effect.provide(openCode(options)));

    yield* denied(normal, "UnknownOutcome");
  });
}

postgresSuite("OpenCode research", ({ database, reconnect }) => {
  beforeEach(async () => {
    await database().runPromise(migrate);
    await database().runPromise(start);
    await database().runPromise(migrateOperations);
  });

  test("bind a native reader and reconnect without exposing credentials or private results", async () => {
    const native = scenario();

    await fixture(async ({ options }) => {
      const source = profile();
      native.request(source);

      const session = await database().runPromise(read(options).submit);
      await reconnect();

      const again = read(options);
      expect(await database().runPromise(again.grant)).toBe("sent");

      const result = await database().runPromise(again.finish);
      assert(result.state === "completed");
      expect(result.provenance).toMatchObject({
        session,
        target,
        build: "2.5.1",
        source: {
          alias: "issues",
          access: source.access,
          contract: source.contract,
          tool: "get_issue",
        },
        hash: fingerprint(["private-alice"]),
        callHash: fingerprint([result.provenance.message, "call_1"]),
        observedAt: expect.any(Number),
      });
      expect(JSON.stringify(result)).not.toMatch(/private-|fixture-alice/u);

      expect(native.calls()).toEqual([
        { session, tool: "get_issue", account: "alice", key: "T-1" },
      ]);
      expect(native.offered).toEqual([["YouTrack_get_issue"], ["YouTrack_get_issue"]]);
      expect(native.visible).toEqual([[], ["private-alice"]]);

      await database().runPromise(restricted(options, source));
      await database().runPromise(persisted);

      native.account("bob");
      await database().runPromise(denied(again.observe, "ChangedAccount"));
    }, native);
  }, 60000);

  test("resolve inherited and ignored settings per checkout on one live service", async () => {
    const native = scenario();

    await fixture(async ({ options }) => {
      const root = read(options);
      const inherited = { ...options, directory: native.tree() };
      const other = { ...options, directory: native.other() };

      native.request(profile());
      const left = await database().runPromise(complete(root));
      expect(left.source.access.account).toBe("alice");

      await database().runPromise(denied(read(inherited).observe, "UnknownOutcome"));
      const drift = read(inherited, profile(), work("drift"));
      await database().runPromise(denied(drift.submit, "ChangedAccount"));

      const bob = profile("bob");
      native.request(bob);
      const right = await database().runPromise(complete(read(other, bob, work("right"))));

      native.request(bob);
      const tree = await database().runPromise(complete(read(inherited, bob, work("tree"))));

      expect(right.project).not.toBe(left.project);
      expect(tree.project).toBe(left.project);
      expect(tree.hash).toBe(fingerprint(["private-bob"]));
      expect(tree.hash).toBe(right.hash);
      expect(right.session).not.toBe(tree.session);

      expect(native.calls()).toEqual([
        hit(left.session, "alice"),
        hit(right.session, "bob"),
        hit(tree.session, "bob"),
      ]);
      expect(native.visible).toEqual([
        [],
        ["private-alice"],
        [],
        ["private-bob"],
        [],
        ["private-bob"],
      ]);

      expect(await database().runPromise(root.observe)).toEqual({
        state: "completed",
        provenance: left,
      });
    }, native);
  }, 90000);

  test.each([
    ["offline", "Disconnected"],
    ["missing", "MissingTool"],
    ["denied", "Denied"],
    ["case-folded deny", "Denied"],
    ["case-only allow", "Denied"],
  ])(
    "block %s before the first model turn",
    async (mode, reason) => {
      const native = scenario(mode);

      await fixture(async ({ options, calls }) => {
        await database().runPromise(denied(read(options).submit, reason));

        expect(calls()).toBe(0);
        expect(native.calls()).toEqual([]);
      }, native);
    },
    60000,
  );

  test("block revoked access, unreviewed definitions and account drift before dispatch", async () => {
    const native = scenario();

    await fixture(async ({ options, calls }) => {
      native.account("expired");
      await database().runPromise(denied(read(options).submit, "Unauthorized"));

      native.account("alice");
      const changed = { ...profile(), contract: fingerprint("previous-schema") };
      await database().runPromise(
        denied(read(options, changed, work("schema")).submit, "MissingTool"),
      );

      const switchAccount = Effect.sync(() => {
        native.account("bob");
        return true;
      });
      const raced = Research.use((service) => service.submit(work("changed"))).pipe(
        Effect.provide(openCodeResearch(options, profile(), switchAccount)),
      );
      await database().runPromise(denied(raced, "ChangedAccount"));

      expect(calls()).toBe(0);
      expect(native.calls()).toEqual([]);
    }, native);
  }, 60000);

  test("refuse a different selector, revoked permission or changed account at the native ask", async () => {
    const native = scenario();

    await fixture(async ({ options, waitForRequest }) => {
      const source = profile();
      native.request(source, { key: "T-2" });

      const wrong = read(options);
      await database().runPromise(wrong.submit);
      await waitForRequest();
      await database().runPromise(denied(wrong.grant, "Denied"));

      native.request(source);
      const next = read(options, source, work("next"));
      await database().runPromise(next.submit);

      const revoked = read(
        { ...options, allow: (_, action) => action !== "grant" },
        source,
        work("next"),
      );
      await database().runPromise(denied(revoked.grant, "Denied"));

      native.account("bob");
      await database().runPromise(denied(next.grant, "ChangedAccount"));

      expect(native.calls()).toEqual([]);
    }, native);
  }, 60000);

  test("leave a mandatory native approval pending without consuming the grant", async () => {
    const native = scenario("manual");

    await fixture(async ({ options }) => {
      native.request(profile());
      const sessionID = await database().runPromise(read(options).submit);
      const { client, requests } = await pendingRead(options, sessionID);
      expect(requests[0]?.metadata?.required).toBe(true);

      await database().runPromise(denied(read(options).grant, "Denied"));
      await reconnect();
      await database().runPromise(denied(read(options).grant, "Denied"));

      expect(await client.permission.list({ sessionID })).toEqual(requests);
      expect(native.calls()).toEqual([]);
    }, native);
  }, 60000);

  test("refuse a new native approval requirement on reconnect before granting a pending read", async () => {
    const native = scenario();

    await fixture(async ({ options }) => {
      native.request(profile());
      const sessionID = await database().runPromise(read(options).submit);
      const { client, requests } = await pendingRead(options, sessionID);

      await reconnect();
      const revoked = await requireNativeApproval(client, options);
      await database().runPromise(denied(revoked.grant, "Denied"));
      await database().runPromise(denied(revoked.observe, "Denied"));

      expect(await client.permission.list({ sessionID })).toEqual(requests);
      expect(native.calls()).toEqual([]);
    }, native);
  }, 60000);

  test("stop before fetching the second page when access is revoked", async () => {
    const native = scenario();

    await fixture(async ({ options }) => {
      native.request(profile());
      await database().runPromise(complete(read(options)));

      const revoked = revokeAfterFirstPage(options);
      await database().runPromise(denied(read(revoked.options).observe, "Denied"));

      expect(revoked.count()).toBe(1);
    }, native);
  }, 60000);

  test("reconcile a repeated tool page but reject a conflicting duplicate", async () => {
    const native = scenario();

    await fixture(async ({ options }) => {
      native.request(profile());
      const proof = await database().runPromise(complete(read(options)));

      const identical = read({ ...options, fetch: overlap(false) });
      const changed = read({ ...options, fetch: overlap(true) });

      expect(await database().runPromise(identical.observe)).toEqual({
        state: "completed",
        provenance: proof,
      });
      expect(await database().runPromise(changed.observe)).toEqual({ state: "failed" });

      expect(native.calls()).toEqual([hit(proof.session, "alice")]);
    }, native);
  }, 60000);

  test("deny native writes, Code Mode and shell despite inherited blanket allow", async () => {
    const native = scenario("code");

    await fixture(async ({ options }) => {
      for (const { name, input } of forbiddenCalls(profile())) {
        native.invoke(name, input);
        const blocked = read(options, profile(), work(name));

        await database().runPromise(blocked.submit);

        expect(await database().runPromise(blocked.finish)).toEqual({ state: "failed" });
      }

      expect(native.calls()).toEqual([]);
      expect(existsSync(join(options.directory, "unexpected-write"))).toBe(false);
      expect(native.offered.length).toBeGreaterThanOrEqual(3);
      for (const names of native.offered) expect(names).toEqual(["YouTrack_get_issue"]);
    }, native);
  }, 60000);

  test("distinguish an empty result from partial evidence and refuse a second grant", async () => {
    const native = scenario();

    await fixture(async ({ options }) => {
      const empty = profile("alice", "T-empty");
      const first = read(options, empty);
      native.request(empty);

      const proof = await database().runPromise(complete(first));
      expect(proof.hash).toBe(fingerprint([]));
      await database().runPromise(denied(first.grant, "UnknownOutcome"));

      const partial = profile("alice", "T-partial");
      const second = read(options, partial, work("partial"));
      native.request(partial);

      await database().runPromise(second.submit);
      expect(await database().runPromise(second.grant)).toBe("sent");
      expect(await database().runPromise(second.finish)).toEqual({ state: "failed" });

      expect(native.calls()).toHaveLength(2);
    }, native);
  }, 60000);

  test("enforce the original scope at the reader after the last permission check", async () => {
    const native = scenario();

    await fixture(async ({ options }) => {
      native.request(profile());
      const session = await database().runPromise(read(options).submit);

      const switchOnReply: typeof fetch = (input, init) => {
        const request = new Request(input, init);

        if (request.method === "POST" && request.url.includes("/permission")) {
          native.account("bob");
        }

        return fetch(request);
      };

      const raced = read({ ...options, fetch: switchOnReply });
      expect(await database().runPromise(raced.grant)).toBe("sent");

      const client = OpenCode.make({ baseUrl: options.baseUrl, headers: options.headers });
      await client.experimental.session.wait(
        { sessionID: session },
        { signal: AbortSignal.timeout(10000) },
      );

      expect(native.calls()).toEqual([hit(session, "bob")]);
      expect(native.visible.flat()).toEqual([]);

      native.account("alice");
      expect(await database().runPromise(read(options).observe)).toEqual({ state: "failed" });
    }, native);
  }, 60000);

  test("reconcile a lost permission reply without granting a second read", async () => {
    const native = scenario();

    await fixture(async ({ options }) => {
      native.request(profile());
      const session = await database().runPromise(read(options).submit);

      const lost = read({ ...options, fetch: loseGrant });
      await database().runPromise(denied(lost.grant, "UnknownOutcome"));
      await reconnect();

      const again = read(options);
      await database().runPromise(denied(again.grant, "UnknownOutcome"));

      const result = await database().runPromise(again.finish);
      assert(result.state === "completed");
      expect(result.provenance.session).toBe(session);
      expect(native.calls()).toEqual([hit(session, "alice")]);
    }, native);
  }, 60000);

  test("reject a saved project permission that would bypass the one-shot ask", async () => {
    const native = scenario();

    await fixture(async ({ options, calls }) => {
      native.request(profile());
      const sessionID = await database().runPromise(read(options).submit);
      const { client, requests } = await pendingRead(options, sessionID);

      // Seed a real project-wide permission in the disposable service only.
      const [request] = requests;
      assert(request && request.action === "YouTrack_get_issue");
      await client.permission.reply({ sessionID, requestID: request.id, decision: "always" });
      await client.experimental.session.wait({ sessionID }, { signal: AbortSignal.timeout(10000) });

      const before = calls();
      const unsafe = read(options, profile(), work("bypass"));
      await database().runPromise(denied(unsafe.submit, "UnsafeProfile"));

      expect(calls()).toBe(before);
      expect(native.calls()).toEqual([hit(sessionID, "alice")]);
    }, native);
  }, 60000);
});
