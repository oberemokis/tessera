import { Effect, Result } from "effect";
import { SqlClient } from "effect/sql";
import { beforeEach, expect, it } from "vitest";
import {
  decodeHostIntent,
  HostDenied,
  HostUnknown,
  type HostEvidence,
  type HostIntent,
  type HostReceipt,
  type HostState,
} from "./core/host-operation.ts";
import type { RepositoryBinding } from "./core/repository.ts";
import { sha256 } from "./digest.ts";
import {
  controlledHost,
  type ControlledHostOptions,
  type LedgerEffect,
  type RequestGate,
} from "./orchestration/host-operation-fixture.ts";
import {
  reconcileHostOperation,
  runHostOperation,
  type HostAdapter,
  type HostCommand,
  type HostFailure,
  type HostOutcome,
  type HostReply,
  type HostServices,
} from "./orchestration/host-operation.ts";
import { AccessDenied } from "./policies/access.ts";
import { decodeApproval, type Approval } from "./policies/approval.ts";
import { hostInputDigest } from "./policies/host-write.ts";
import { authorizeScope, RepositoryDenied } from "./policies/repository-access.ts";
import { migrate } from "./state/migrations.ts";
import { decideApproval } from "./state/postgres-approvals.ts";
import { type DatabaseFixture, postgresSuite } from "./state/postgres-fixture.ts";
import { hostOperationStore } from "./state/postgres-host-operations.ts";

/** Identify the project of every write. */
const projectId = "PROJECT-a";

/** Identify the actor who owns every write. */
const owner = "ACTOR-owner";

/** Span one minute in milliseconds. */
const minute = 60_000;

const destination = {
  version: 1,
  binding: {
    stage: "STAGE-publish",
    contract: {
      id: "repository-host",
      version: "1",
    },
    adapter: "forge",
    origin: {
      _tag: "stage",
      from: ["default.jsonc"],
    },
    required: [],
    optional: [],
    gaps: [],
    settings: "c".repeat(64),
  },
  projectId,
  action: "repository.read",
  alias: "widgets",
  webOrigin: "https://git.example.test",
  apiRoot: "https://git.example.test/api/v4",
  apiVersion: "v4",
  release: "18.6.0",
  repositoryId: "900001",
  principalId: "900002",
};

const source = {
  ...destination,
  alias: "gadgets",
  repositoryId: "900003",
};

/** Describe one kind of remote write of the tests. */
type RemoteWrite = {
  /** Name the action. */
  readonly action: string;

  /** Name the object in the destination. */
  readonly locator: string;

  /** Supply the revision that the object must still have. */
  readonly expected:
    /** The object has this revision. */
    | string
    /** The action has no condition. */
    | null;

  /** Supply the text of the payload. */
  readonly content: string;

  /** Name the repository that the write comes from. An absent key selects gadgets. */
  readonly source?: typeof destination;
};

const refWrite: RemoteWrite = {
  action: "ref.update",
  locator: "refs/heads/main",
  expected: "rev-old",
  content: "rev-payload-marker",
};

const commentWrite: RemoteWrite = {
  action: "comment.create",
  locator: "changes/7/comments",
  expected: null,
  content: "private-comment-marker",
};

/** Name the role of the actor's only grant. */
type Role =
  /** The role may write to the repository. */
  | "implementer"
  /** The role may only read. */
  | "reviewer";

/** Hold the trusted facts that a test changes between and during calls. */
type World = {
  /** Identify the actor of the current session. */
  actorId: string;

  /** List the aliases that the owner may read. */
  readonly readable: Set<string>;

  /** Name the owner's role for writes. */
  role: Role;

  /** Name the policy that governs writes now. */
  policy: string;

  /** Supply the host's time in milliseconds. */
  now: number;
};

/** Choose what the controlled host guarantees. */
type Guarantees = Omit<ControlledHostOptions, "now">;

/** Pair the trusted facts with the controlled host of one test. */
type Scene = {
  /** Supply the facts. */
  readonly world: World;

  /** Supply the host and its ledger. */
  readonly host: ReturnType<typeof controlledHost>;
};

/** Receive the end of one call as a comparable value. */
type Answer =
  /** The call returns an outcome. */
  | HostOutcome
  /** The call is denied. */
  | {
      /** Name the reason of the denial. */
      readonly refused: HostDenied["reason"];
    }
  /** The call fails for another expected reason. */
  | {
      /** Supply the failure as the caller receives it. */
      readonly failed: Exclude<HostFailure, HostDenied>;
    };

const uncertain: Answer = {
  result: "uncertain",
};

const absent: Answer = {
  result: "absent",
};

/** Describe a denied call. */
function refusedAs(reason: HostDenied["reason"]): Answer {
  return {
    refused: reason,
  };
}

/** Turn the result of a call into an answer. */
function answerOf(result: Result.Result<HostOutcome, HostFailure>): Answer {
  if (Result.isSuccess(result)) {
    return result.success;
  }

  if (result.failure instanceof HostDenied) {
    return refusedAs(result.failure.reason);
  }

  return {
    failed: result.failure,
  };
}

/** Keep expected failures as values, while a defect still rejects. */
function answered(call: Effect.Effect<HostOutcome, HostFailure, SqlClient.SqlClient>) {
  return Effect.map(Effect.result(call), answerOf);
}

/** Encode the text of a payload. */
function bytesOf(content: string) {
  return new TextEncoder().encode(content);
}

/** Decode the write of one request key. */
function intentFor(key: string, write: RemoteWrite): HostIntent {
  return Result.getOrThrow(
    decodeHostIntent({
      projectId,
      actorId: owner,
      requestId: `REQUEST-${key}`,
      runId: "RUN-a",
      action: write.action,
      source: write.source ?? source,
      sourceRevision: "rev-source",
      destination,
      locator: write.locator,
      expected: write.expected,
      candidate: "rev-new",
      payloadDigest: sha256(bytesOf(write.content)),
    }),
  );
}

/** Decode terms that cover the write, with some terms replaced. */
function scopeFor(key: string, intent: HostIntent, terms: object) {
  const command = Effect.runSync(
    decodeApproval({
      event: "request",
      scope: {
        projectId,
        requestId: intent.requestId,
        approvalId: `APPROVAL-${key}`,
        actorId: owner,
        approverId: "ACTOR-lead",
        action: "repository.write",
        stageId: "STAGE-publish",
        environment: "preview",
        target: intent.destination.alias,
        candidate: intent.candidate,
        policy: "policy-1",
        inputDigest: hostInputDigest(intent),
        expiresAt: Date.UTC(2099, 0, 1),
        ...terms,
      },
    }),
  );

  return command.scope;
}

/** Resolve approval facts that match the terms. */
function factsFor(
  scope: Approval["scope"],
  callerRole:
    /** The actor of the approval asks. */
    | "operator"
    /** The assigned approver answers. */
    | "approver",
  role: Role = "implementer",
  live: Approval["scope"] = scope,
) {
  const context = {
    actorId: scope.actorId,
    projectId: scope.projectId,
    stageId: scope.stageId,
    environment: scope.environment,
  };

  return {
    caller: {
      actorId: callerRole === "operator" ? scope.actorId : scope.approverId,
      projectId: scope.projectId,
      role: callerRole,
    },
    live,
    access: {
      ...context,
      action: scope.action,
      resource: {
        projectId: scope.projectId,
        target: scope.target,
      },
      lineage: [
        {
          ...context,
          target: scope.target,
          role,
        },
      ],
      tools: [scope.action],
    },
  };
}

/** Resolve the owner's read grant for one alias, or deny it once the test removes the alias. */
function readFacts(world: World, alias: string): Effect.Effect<unknown, AccessDenied> {
  if (!world.readable.has(alias)) {
    return Effect.fail(
      new AccessDenied({
        reason: "grant",
      }),
    );
  }

  const context = {
    actorId: owner,
    projectId,
    stageId: "STAGE-publish",
    environment: "preview",
  };

  return Effect.succeed({
    ...context,
    action: "repository.read",
    resource: {
      projectId,
      target: alias,
    },
    lineage: [
      {
        ...context,
        target: alias,
        role: "reviewer",
      },
    ],
    tools: ["repository.read"],
  });
}

/** Build the read check of the current session. */
function readAccess(world: World): HostServices["read"] {
  /** Authorize the session's actor against the facts of this moment. */
  function read(alias: string) {
    const scope = {
      actorId: world.actorId,
      projectId,
      alias,
    };

    /** Resolve the facts when the check runs. */
    function resolve() {
      return readFacts(world, alias);
    }

    return authorizeScope(scope, Effect.suspend(resolve));
  }

  return read;
}

/** Record each alias before the session's read check runs. */
function recordingAccess(world: World, asked: string[]): HostServices["read"] {
  const read = readAccess(world);

  /** Remember the alias, then check it. */
  function recordAndRead(alias: string) {
    asked.push(alias);

    return read(alias);
  }

  return recordAndRead;
}

/** Resolve the facts for the approval at the moment of each check. */
function writeAccess(world: World, scope: Approval["scope"]) {
  /** Apply the current role and policy of the test. */
  function resolve() {
    const live = {
      ...scope,
      policy: world.policy,
    };

    return factsFor(scope, "operator", world.role, live);
  }

  return Effect.sync(resolve);
}

/** Confirm a saved binding unchanged. */
function confirmSaved(saved: RepositoryBinding) {
  return Effect.succeed(saved);
}

/** Act while the repositories are confirmed, which is after the reservation. */
function confirmingAfter(act: () => void): HostServices["confirm"] {
  /** Act, then confirm the saved binding. */
  function confirm(saved: RepositoryBinding) {
    /** Run the action of the test. */
    function actNow() {
      act();

      return saved;
    }

    return Effect.sync(actNow);
  }

  return confirm;
}

/** Refuse to confirm one repository and confirm every other one. */
function refusingAlias(alias: string, refusal: RepositoryDenied): HostServices["confirm"] {
  /** Compare the alias of the saved binding. */
  function confirm(saved: RepositoryBinding) {
    return saved.alias === alias ? Effect.fail(refusal) : Effect.succeed(saved);
  }

  return confirm;
}

/** Change what the adapter reports in its reply. */
function replyingWith(adapter: HostAdapter, change: Partial<HostEvidence>): HostAdapter {
  /** Send through the real adapter and alter the evidence. */
  function dispatch(intent: HostIntent, operationId: string, payload: Uint8Array) {
    /** Keep a refusal and alter any effect. */
    function alter(reply: HostReply) {
      if (reply === "refused") {
        return reply;
      }

      return {
        ...reply,
        ...change,
      };
    }

    return Effect.map(adapter.dispatch(intent, operationId, payload), alter);
  }

  return {
    ...adapter,
    dispatch,
  };
}

/** Act after the reply arrived and before the caller receives it. */
function actingAfterReply(adapter: HostAdapter, act: () => void): HostAdapter {
  /** Send through the real adapter, then act. */
  function dispatch(intent: HostIntent, operationId: string, payload: Uint8Array) {
    return Effect.tap(adapter.dispatch(intent, operationId, payload), Effect.sync(act));
  }

  return {
    ...adapter,
    dispatch,
  };
}

/** Leave every observation without an answer. */
function unobservable(adapter: HostAdapter): HostAdapter {
  /** Report the missing answer. */
  function observe() {
    return Effect.fail(new HostUnknown());
  }

  return {
    ...adapter,
    observe,
  };
}

/** Select the adapter of the host for one action. */
function adapterOf(host: Scene["host"], action: string) {
  return action === refWrite.action ? host.refs : host.comments;
}

/** Create the facts and a host whose ref has its expected value. */
function sceneWith(guarantees: Guarantees = {}): Scene {
  const world: World = {
    actorId: owner,
    readable: new Set(["gadgets", "widgets", "sprockets"]),
    role: "implementer",
    policy: "policy-1",
    now: 1_000_000,
  };

  /** Read the host time that the test controls. */
  function now() {
    return world.now;
  }

  const host = controlledHost({
    ...guarantees,
    now,
  });

  host.moveRef(intentFor("seed", refWrite), "rev-old");

  return {
    world,
    host,
  };
}

/** Supply the real store and the controlled host, with some services replaced. */
function servicesFor(
  { world, host }: Scene,
  { intent, scope }: HostCommand,
  changes: Partial<HostServices> = {},
): HostServices {
  return {
    store: hostOperationStore,
    adapter: adapterOf(host, intent.action),
    confirm: confirmSaved,
    write: writeAccess(world, scope),
    read: readAccess(world),
    ...changes,
  };
}

/** Count what left for the host and what the host did. */
function trafficOf({ host }: Scene) {
  return {
    requests: host.requests().length,
    effects: host.effects().length,
  };
}

/** Describe a number of requests and effects. */
function traffic(requests: number, effects: number) {
  return {
    requests,
    effects,
  };
}

/** Describe the requests of one command, which all carry its grant. */
function requestsOf({ intent, grant }: HostCommand, count: number) {
  /** Describe one request. */
  function request() {
    return {
      action: intent.action,
      operationId: grant,
    };
  }

  return Array.from(
    {
      length: count,
    },
    request,
  );
}

/** List the ledger effects that the command caused. */
function effectsOf({ host }: Scene, { grant }: HostCommand) {
  /** Match the operation behind the effect. */
  function isOwn(effect: LedgerEffect) {
    return effect.operationId === grant;
  }

  return host.effects().filter(isOwn);
}

/** Read the receipt of the first own effect in the ledger. */
function ownReceipt(scene: Scene, command: HostCommand): HostReceipt {
  const [effect] = effectsOf(scene, command);

  if (!effect) {
    throw Error("The ledger has no effect of this command");
  }

  return {
    effectId: effect.evidence.effectId,
    revision: effect.evidence.revision,
  };
}

/** Describe the outcome that attributes the own effect. */
function observedBy(scene: Scene, command: HostCommand): Answer {
  return {
    result: "observed",
    operationId: command.grant,
    receipt: ownReceipt(scene, command),
  };
}

/** Describe the stored row of one command. */
function rowOf(
  { grant }: HostCommand,
  state: HostState,
  receipt:
    /** The effect is attributed. */
    | HostReceipt
    /** No receipt is stored. */
    | null = null,
) {
  return {
    operation_id: grant,
    state,
    receipt,
  };
}

/** Describe the stored row of an attributed command. */
function observedRow(scene: Scene, command: HostCommand) {
  return rowOf(command, "observed", ownReceipt(scene, command));
}

/** Fail a held scenario whose call ends before its request reaches the gate. */
function rejectEarlyAnswer(): never {
  throw Error("The call ended before its request reached the host");
}

/** Wait until the request of the call stands at the gate. */
async function heldAtHost(gate: RequestGate, call: Promise<Answer>) {
  await Promise.race([Effect.runPromise(gate.arrived), call.then(rejectEarlyAnswer)]);
}

/** The observed value equals the expected one. */
function expectValue(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** The store fails the call. */
function expectStoreFailure(observed: Answer) {
  expect(observed).toEqual({
    failed: expect.objectContaining({
      _tag: "SqlError",
    }),
  });
}

/** One caller receives the receipt, and each other one a safe answer. */
function expectOneWinner(observed: readonly Answer[], receipt: Answer) {
  expect(observed).toContainEqual(receipt);

  for (const answer of observed) {
    expect([receipt, uncertain, refusedAs("stale")]).toContainEqual(answer);
  }
}

/** The stored rows hold the grant and none of the contents, as text or as bytes. */
function expectOmitted(observed: readonly string[], grant: string, contents: readonly string[]) {
  const text = observed.join("\n");

  expect(text).toContain(grant);

  for (const content of contents) {
    expect(text).not.toContain(content);
    expect(text).not.toContain(Buffer.from(content).toString("hex"));
  }
}

/** Read every row of every table as text. */
function* selectEveryRow() {
  const sql = yield* SqlClient.SqlClient;

  const tables = yield* sql<{
    /** Receive the name of one table. */
    name: string;
  }>`select tablename as name from pg_tables where schemaname='public'`;

  /** Read the rows of one table. */
  function rowsOf({ name }: (typeof tables)[number]) {
    return sql<{
      /** Receive one row with all its columns. */
      line: string;
    }>`select entry::text as line from ${sql(name)} as entry`;
  }

  const rows = yield* Effect.forEach(tables, rowsOf);

  /** Select the text of one row. */
  function lineOf({ line }: (typeof rows)[number][number]) {
    return line;
  }

  /** Join the rows of all tables. */
  function allLines() {
    return rows.flat().map(lineOf);
  }

  return allLines();
}

/** Bind approvals, calls and reads to the current database of the suite. */
function clientFor({ database }: DatabaseFixture) {
  /** Install the schema. */
  async function installSchema() {
    await database().runPromise(migrate);
  }

  /** Submit one approval event with facts that match its terms. */
  function decide(
    event:
      /** Ask for the approval. */
      | "request"
      /** Accept the request. */
      | "approve"
      /** Check the consumed approval again. */
      | "retry",
    scope: Approval["scope"],
  ) {
    const callerRole = event === "approve" ? "approver" : "operator";

    return database().runPromise(
      decideApproval(
        {
          event,
          scope,
        },
        Effect.succeed(factsFor(scope, callerRole)),
      ),
    );
  }

  /** Consume an approval for one request key and pair it with the write. */
  async function approve(
    key: string,
    write: RemoteWrite = commentWrite,
    terms: object = {},
  ): Promise<HostCommand> {
    const intent = intentFor(key, write);

    const scope = scopeFor(key, intent, terms);

    await decide("request", scope);

    const { operationId } = await decide("approve", scope);

    if (operationId === undefined) {
      throw Error("The approval was not consumed");
    }

    return {
      intent,
      scope,
      grant: operationId,
      payload: bytesOf(write.content),
    };
  }

  /** Perform the write. */
  function run(command: HostCommand, services: HostServices) {
    return database().runPromise(answered(runHostOperation(command, services)));
  }

  /** Settle the write. */
  function reconcile(command: HostCommand, services: HostServices) {
    return database().runPromise(answered(reconcileHostOperation(command, services)));
  }

  /** Read the state of every stored operation. */
  async function operations() {
    const sql = await database().runPromise(SqlClient.SqlClient);

    return database().runPromise(
      sql`select operation_id,state,receipt from tessera_host_operations order by request_id`,
    );
  }

  /** Read what every stored operation recorded about its write. */
  async function records() {
    const sql = await database().runPromise(SqlClient.SqlClient);

    return database().runPromise(
      sql`select approval_id,intent,input_digest from tessera_host_operations`,
    );
  }

  /** Read the reasons of the refused writes of one command. */
  async function refusals({ intent }: HostCommand) {
    const sql = await database().runPromise(SqlClient.SqlClient);

    return database().runPromise(
      sql`select reason from tessera_audit
        where request_id=${intent.requestId} and event='write' order by id`,
    );
  }

  /** Read every row of the database. */
  function everyRow() {
    return database().runPromise(Effect.gen(selectEveryRow));
  }

  /** Move the expiry of the approval into the past. */
  async function expire(command: HostCommand): Promise<HostCommand> {
    const sql = await database().runPromise(SqlClient.SqlClient);

    await database().runPromise(
      sql`update tessera_approvals set scope=jsonb_set(scope,'{expiresAt}','1')
        where approval_id=${command.scope.approvalId}`,
    );

    return {
      ...command,
      scope: {
        ...command.scope,
        expiresAt: 1,
      },
    };
  }

  /** Let two minutes pass for the database and for the host. */
  async function endLifetime({ world }: Scene) {
    const sql = await database().runPromise(SqlClient.SqlClient);

    await database().runPromise(
      sql`update tessera_host_operations
        set first_dispatched_at=first_dispatched_at-interval '2 minutes'`,
    );

    world.now += 2 * minute;
  }

  return {
    installSchema,
    decide,
    approve,
    run,
    reconcile,
    operations,
    records,
    refusals,
    everyRow,
    expire,
    endLifetime,
  };
}

/** Supply the database steps of the tests. */
type Client = ReturnType<typeof clientFor>;

/** The intent is durable before the host acts. */
function verifyRecord({ approve, run, operations, records, everyRow }: Client) {
  /** Select one held write. */
  type HeldWrite = {
    /** Name the case. */
    readonly name: string;

    /** Choose the write. */
    readonly write: RemoteWrite;

    /** List the contents that stay out of the database after the outcome. */
    readonly hidden: readonly string[];
  };

  it.each<HeldWrite>([
    {
      name: "a ref update",
      write: refWrite,
      // The receipt holds the new revision of the ref, which equals the payload.
      hidden: [],
    },
    {
      name: "a comment",
      write: commentWrite,
      hidden: [commentWrite.content],
    },
  ])(
    "$name is recorded as dispatched before the host acts, and then observed",
    /** The row holds the intent and the grant, and never the payload. */
    async function recordBeforeDispatch({ write, hidden }) {
      const scene = sceneWith();

      const command = await approve("first", write);

      const gate = await Effect.runPromise(scene.host.holdNext());

      const call = run(command, servicesFor(scene, command));

      await heldAtHost(gate, call);

      expectValue(await operations(), [rowOf(command, "dispatched")]);

      expectValue(await records(), [
        {
          approval_id: command.scope.approvalId,
          intent: command.intent,
          input_digest: hostInputDigest(command.intent),
        },
      ]);

      expectValue(trafficOf(scene), traffic(1, 0));

      expectOmitted(await everyRow(), command.grant, [write.content]);

      await Effect.runPromise(gate.open);

      expectValue(await call, observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, command)]);

      expectOmitted(await everyRow(), command.grant, hidden);
    },
  );
}

/** Two participants never repeat an effect. */
function verifyTwoClients({ approve, run, reconcile, operations, refusals }: Client) {
  it(
    "two racing runs of one command give one row, one request and one effect",
    /** The loser learns nothing false, and a later run returns the receipt. */
    async function raceRuns() {
      const scene = sceneWith();

      const command = await approve("first");

      const services = servicesFor(scene, command);

      const answers = await Promise.all([run(command, services), run(command, services)]);

      expectOneWinner(answers, observedBy(scene, command));

      expectValue(await run(command, services), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  it(
    "a run during a held request is uncertain and sends nothing",
    /** The first run still completes. */
    async function runBesideHeldRequest() {
      const scene = sceneWith();

      const command = await approve("first");

      const services = servicesFor(scene, command);

      const gate = await Effect.runPromise(scene.host.holdNext());

      const first = run(command, services);

      await heldAtHost(gate, first);

      expectValue(await run(command, services), uncertain);

      expectValue(trafficOf(scene), traffic(1, 0));

      await Effect.runPromise(gate.open);

      expectValue(await first, observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  it(
    "a participant that lost its place is stale, and its successor attributes the effect",
    /** A reconciliation fences the sender while its request is open. */
    async function fenceSender() {
      const scene = sceneWith({
        storesOperation: true,
      });

      const command = await approve("first");

      const services = servicesFor(scene, command);

      const gate = await Effect.runPromise(scene.host.holdNext());

      const first = run(command, services);

      await heldAtHost(gate, first);

      expectValue(await reconcile(command, services), uncertain);

      await Effect.runPromise(gate.open);

      expectValue(await first, refusedAs("stale"));

      expectValue(await operations(), [rowOf(command, "dispatched")]);

      expectValue(await reconcile(command, services), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  it(
    "a reconciliation that lost its place is stale, and its successor settles the write",
    /** The second one closes the request of the first one before it sends its own. */
    async function fenceReconciliation() {
      const scene = sceneWith({
        storesOperation: true,
        finalAbsence: true,
      });

      const command = await approve("first");

      const services = servicesFor(scene, command);

      scene.host.loseNextRequest();

      expectValue(await run(command, services), uncertain);

      const gate = await Effect.runPromise(scene.host.holdNext());

      const first = reconcile(command, services);

      await heldAtHost(gate, first);

      expectValue(await reconcile(command, services), observedBy(scene, command));

      await Effect.runPromise(gate.open);

      expectValue(await first, refusedAs("stale"));

      expectValue(trafficOf(scene), traffic(3, 1));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  /** Change one input of a stored command. */
  type ChangedInput = {
    /** Name the input. */
    readonly name: string;

    /** Change the command under the same request key. */
    readonly change: (command: HostCommand) => HostCommand;
  };

  /** Send other bytes and name their digest. */
  function changePayload(command: HostCommand): HostCommand {
    const payload = bytesOf("another comment");

    return {
      ...command,
      payload,
      intent: {
        ...command.intent,
        payloadDigest: sha256(payload),
      },
    };
  }

  /** Aim at another object. */
  function changeLocator(command: HostCommand): HostCommand {
    return {
      ...command,
      intent: {
        ...command.intent,
        locator: "changes/8/comments",
      },
    };
  }

  /** Aim at another repository. */
  function changeDestination(command: HostCommand): HostCommand {
    return {
      ...command,
      intent: {
        ...command.intent,
        destination: {
          ...command.intent.destination,
          alias: "sprockets",
          repositoryId: "900004",
        },
      },
    };
  }

  it.each<ChangedInput>([
    {
      name: "payload",
      change: changePayload,
    },
    {
      name: "locator",
      change: changeLocator,
    },
    {
      name: "destination",
      change: changeDestination,
    },
  ])(
    "the same key with another $name is an audited conflict without a request",
    /** Both functions refuse, and the stored command keeps its receipt. */
    async function refuseChangedCommand({ change }) {
      const scene = sceneWith();

      const command = await approve("first");

      const services = servicesFor(scene, command);

      expectValue(await run(command, services), observedBy(scene, command));

      const changed = change(command);

      expectValue(await run(changed, services), refusedAs("conflict"));

      expectValue(await reconcile(changed, services), refusedAs("conflict"));

      expectValue(await refusals(command), [
        {
          reason: "conflict",
        },
        {
          reason: "conflict",
        },
      ]);

      expectValue(await run(command, services), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  it(
    "a conflict is forbidden without read access to a stored alias",
    /** The changed command names only readable aliases, but the stored one does not. */
    async function hideConflict() {
      const scene = sceneWith();

      const command = await approve("first");

      const services = servicesFor(scene, command);

      expectValue(await run(command, services), observedBy(scene, command));

      const changed = changeDestination(command);

      expectValue(await run(changed, services), refusedAs("conflict"));

      scene.world.readable.delete("widgets");

      expectValue(await run(changed, services), refusedAs("forbidden"));

      expectValue(await refusals(command), [
        {
          reason: "conflict",
        },
        {
          reason: "forbidden",
        },
      ]);

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );
}

/** A lost store never leads to a second request. */
function verifyLostStore(
  { approve, decide, run, reconcile, operations }: Client,
  { disconnectDatabase, reopenDatabase, reconnect }: DatabaseFixture,
) {
  /** Bring the store back with a new connection pool. */
  async function restoreStore() {
    reopenDatabase();

    await reconnect();
  }

  it(
    "a store lost before the reservation leaves the approval usable and sends nothing",
    /** The retry of the decision gives the same grant, and the run sends once. */
    async function loseStoreBeforeReservation() {
      const scene = sceneWith();

      const command = await approve("first");

      const services = servicesFor(scene, command);

      disconnectDatabase();

      expectStoreFailure(await run(command, services));

      expectValue(trafficOf(scene), traffic(0, 0));

      await restoreStore();

      expectValue(await operations(), []);

      expectValue(await decide("retry", command.scope), {
        result: "valid",
        operationId: command.grant,
      });

      expectValue(await run(command, services), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));
    },
  );

  it(
    "a store lost between reservation and mark keeps a recorded row and sends nothing",
    /** After the return the recorded intent is sent once. */
    async function loseStoreBeforeMark() {
      const scene = sceneWith();

      const command = await approve("first");

      const losing = servicesFor(scene, command, {
        confirm: confirmingAfter(disconnectDatabase),
      });

      expectStoreFailure(await run(command, losing));

      expectValue(trafficOf(scene), traffic(0, 0));

      await restoreStore();

      expectValue(await operations(), [rowOf(command, "recorded")]);

      const services = servicesFor(scene, command);

      expectValue(await run(command, services), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));
    },
  );

  it(
    "a store lost after the reply leaves an open request that only reconciliation settles",
    /** A run sends nothing, and a reconcile attributes the effect. */
    async function loseStoreAfterReply() {
      const scene = sceneWith({
        storesOperation: true,
      });

      const command = await approve("first");

      const losing = servicesFor(scene, command, {
        adapter: actingAfterReply(scene.host.comments, disconnectDatabase),
      });

      expectStoreFailure(await run(command, losing));

      expectValue(trafficOf(scene), traffic(1, 1));

      await restoreStore();

      const services = servicesFor(scene, command);

      expectValue(await run(command, services), uncertain);

      expectValue(await operations(), [rowOf(command, "dispatched")]);

      expectValue(await reconcile(command, services), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );
}

/** Each request and each answer needs current authority. */
function verifyAuthority({ approve, run, reconcile, operations, refusals, expire }: Client) {
  /** Take authority away between reservation and dispatch. */
  type LostAuthority = {
    /** Name the loss. */
    readonly name: string;

    /** Change the trusted facts. */
    readonly lose: (world: World) => void;
  };

  /** Replace the live policy. */
  function changePolicy(world: World) {
    world.policy = "policy-2";
  }

  /** Take the writing role from the actor. */
  function loseRole(world: World) {
    world.role = "reviewer";
  }

  it.each<LostAuthority>([
    {
      name: "a changed policy",
      lose: changePolicy,
    },
    {
      name: "a lost role",
      lose: loseRole,
    },
  ])(
    "$name before the send gives approval without a request",
    /** An untouched command passes first, while the changed one stays recorded. */
    async function refuseSendWithoutAuthority({ lose }) {
      const scene = sceneWith();

      const control = await approve("control");

      expectValue(await run(control, servicesFor(scene, control)), observedBy(scene, control));

      const command = await approve("ended");

      /** Lose the authority of this test. */
      function loseNow() {
        lose(scene.world);
      }

      const services = servicesFor(scene, command, {
        confirm: confirmingAfter(loseNow),
      });

      expectValue(await run(command, services), refusedAs("approval"));

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, control), rowOf(command, "recorded")]);
    },
  );

  it(
    "an approval that expired after a stopped attempt gives approval without a request",
    /** The recorded operation needs a valid approval at the time of its request. */
    async function refuseExpiredSend() {
      const scene = sceneWith();

      const command = await approve("ended");

      const refusal = new RepositoryDenied({
        reason: "principal",
      });

      const stopping = servicesFor(scene, command, {
        confirm: refusingAlias("widgets", refusal),
      });

      expectValue(await run(command, stopping), {
        failed: refusal,
      });

      const expired = await expire(command);

      expectValue(await run(expired, servicesFor(scene, expired)), refusedAs("approval"));

      expectValue(trafficOf(scene), traffic(0, 0));

      const control = await approve("control");

      expectValue(await run(control, servicesFor(scene, control)), observedBy(scene, control));

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, control), rowOf(command, "recorded")]);
    },
  );

  it.each<[string, object]>([
    [
      "action",
      {
        action: "repository.read",
      },
    ],
    [
      "candidate",
      {
        candidate: "rev-other",
      },
    ],
    [
      "target",
      {
        target: "sprockets",
      },
    ],
    [
      "input digest",
      {
        inputDigest: "0".repeat(64),
      },
    ],
  ])(
    "an approval for another %s gives approval without a row or a request",
    /** An approval with matching terms passes first. */
    async function refuseOtherTerms(_name, terms) {
      const scene = sceneWith();

      const control = await approve("control");

      expectValue(await run(control, servicesFor(scene, control)), observedBy(scene, control));

      const command = await approve("other", commentWrite, terms);

      expectValue(await run(command, servicesFor(scene, command)), refusedAs("approval"));

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, control)]);
    },
  );

  /** Misuse the payload or the adapter of an approved command. */
  type Mismatch = {
    /** Name the mismatch. */
    readonly name: string;

    /** Replace the bytes of the command. */
    readonly command: (command: HostCommand) => HostCommand;

    /** Replace a service. */
    readonly services: (scene: Scene) => Partial<HostServices>;
  };

  /** Keep the command as approved. */
  function sameCommand(command: HostCommand) {
    return command;
  }

  /** Keep every service. */
  function sameServices() {
    return {};
  }

  /** Attach bytes that the intent does not name. */
  function otherBytes(command: HostCommand): HostCommand {
    return {
      ...command,
      payload: bytesOf("unapproved bytes"),
    };
  }

  /** Use the adapter of another action. */
  function otherAdapter({ host }: Scene) {
    return {
      adapter: host.refs,
    };
  }

  it.each<Mismatch>([
    {
      name: "other payload bytes",
      command: otherBytes,
      services: sameServices,
    },
    {
      name: "an adapter for another action",
      command: sameCommand,
      services: otherAdapter,
    },
  ])(
    "$name: approval is refused without a row or a request",
    /** Both functions refuse and audit, and the unchanged command passes afterwards. */
    async function refuseMismatch(mismatch) {
      const scene = sceneWith();

      const command = await approve("first");

      const misused = mismatch.command(command);

      const services = servicesFor(scene, command, mismatch.services(scene));

      expectValue(await run(misused, services), refusedAs("approval"));

      expectValue(await reconcile(misused, services), refusedAs("approval"));

      expectValue(await refusals(command), [
        {
          reason: "approval",
        },
        {
          reason: "approval",
        },
      ]);

      expectValue(await operations(), []);

      expectValue(trafficOf(scene), traffic(0, 0));

      expectValue(await run(command, servicesFor(scene, command)), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));
    },
  );

  it.each(["gadgets", "widgets"])(
    "read access to %s lost during the request withholds the receipt",
    /** The effect is stored, and the receipt returns with the access. */
    async function withholdReceipt(alias) {
      const scene = sceneWith();

      const command = await approve("first");

      const services = servicesFor(scene, command);

      const gate = await Effect.runPromise(scene.host.holdNext());

      const call = run(command, services);

      await heldAtHost(gate, call);

      scene.world.readable.delete(alias);

      await Effect.runPromise(gate.open);

      expectValue(await call, refusedAs("forbidden"));

      expectValue(await operations(), [observedRow(scene, command)]);

      scene.world.readable.add(alias);

      expectValue(await run(command, services), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));
    },
  );

  it.each(["gadgets", "widgets"])(
    "read access to %s lost after a missing reply withholds the outcome from every call",
    /** The outcome stays open until the access returns, and then the effect is attributed. */
    async function withholdOpenOutcome(alias) {
      const scene = sceneWith({
        storesOperation: true,
      });

      const command = await approve("first");

      const services = servicesFor(scene, command);

      scene.host.loseNextReply();

      expectValue(await run(command, services), uncertain);

      scene.world.readable.delete(alias);

      expectValue(await run(command, services), refusedAs("forbidden"));

      expectValue(await reconcile(command, services), refusedAs("forbidden"));

      expectValue(await operations(), [rowOf(command, "dispatched")]);

      scene.world.readable.add(alias);

      expectValue(await reconcile(command, services), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));
    },
  );

  /** Select the repositories of one write and the read checks before each answer. */
  type ReadChecks = {
    /** Name the case. */
    readonly name: string;

    /** Choose the write. */
    readonly write: RemoteWrite;

    /** List the aliases of one complete check in order. */
    readonly aliases: readonly string[];
  };

  it.each<ReadChecks>([
    {
      name: "two repositories are each",
      write: commentWrite,
      aliases: ["gadgets", "widgets"],
    },
    {
      name: "one repository as source and destination is",
      write: {
        ...commentWrite,
        source: destination,
      },
      aliases: ["widgets"],
    },
  ])(
    "$name checked for read access once before the lookup and once before the outcome",
    /** The number of checks follows the repositories and not their roles. */
    async function checkEachAliasOnce({ write, aliases }) {
      const scene = sceneWith();

      const command = await approve("first", write);

      const asked: string[] = [];

      const services = servicesFor(scene, command, {
        read: recordingAccess(scene.world, asked),
      });

      expectValue(await run(command, services), observedBy(scene, command));

      expectValue(asked, [...aliases, ...aliases]);
    },
  );

  it(
    "another actor is forbidden whether or not the operation exists",
    /** Both functions answer alike and audit each refusal. */
    async function hideOperationFromStranger() {
      const scene = sceneWith();

      const stored = await approve("stored");

      const unstored = await approve("unstored");

      const services = servicesFor(scene, stored);

      expectValue(await run(stored, services), observedBy(scene, stored));

      scene.world.actorId = "ACTOR-other";

      expectValue(await run(stored, services), refusedAs("forbidden"));

      expectValue(await run(unstored, servicesFor(scene, unstored)), refusedAs("forbidden"));

      expectValue(await reconcile(stored, services), refusedAs("forbidden"));

      expectValue(await reconcile(unstored, servicesFor(scene, unstored)), refusedAs("forbidden"));

      const twice = [
        {
          reason: "forbidden",
        },
        {
          reason: "forbidden",
        },
      ];

      expectValue(await refusals(stored), twice);

      expectValue(await refusals(unstored), twice);

      expectValue(trafficOf(scene), traffic(1, 1));

      expectValue(await operations(), [observedRow(scene, stored)]);
    },
  );

  it.each(["gadgets", "widgets"])(
    "a refused confirmation of %s is returned and audited without a request",
    /** Later the same command sends once. */
    async function stopUnconfirmed(alias) {
      const scene = sceneWith();

      const command = await approve("first");

      const refusal = new RepositoryDenied({
        reason: "repository",
      });

      const stopping = servicesFor(scene, command, {
        confirm: refusingAlias(alias, refusal),
      });

      expectValue(await run(command, stopping), {
        failed: refusal,
      });

      expectValue(await refusals(command), [
        {
          reason: "repository",
        },
      ]);

      expectValue(trafficOf(scene), traffic(0, 0));

      expectValue(await operations(), [rowOf(command, "recorded")]);

      expectValue(await run(command, servicesFor(scene, command)), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(1, 1));
    },
  );

  it(
    "after expiry reconciliation returns an existing effect but never sends again",
    /** A lost reply stays attributable, while a proven absent request needs a new approval. */
    async function reconcileAfterExpiry() {
      const scene = sceneWith({
        storesOperation: true,
        finalAbsence: true,
      });

      const delivered = await approve("delivered");

      const dropped = await approve("dropped");

      scene.host.loseNextReply();

      expectValue(await run(delivered, servicesFor(scene, delivered)), uncertain);

      scene.host.loseNextRequest();

      expectValue(await run(dropped, servicesFor(scene, dropped)), uncertain);

      const expiredDelivered = await expire(delivered);

      const expiredDropped = await expire(dropped);

      expectValue(
        await reconcile(expiredDelivered, servicesFor(scene, expiredDelivered)),
        observedBy(scene, delivered),
      );

      expectValue(
        await reconcile(expiredDropped, servicesFor(scene, expiredDropped)),
        refusedAs("approval"),
      );

      expectValue(trafficOf(scene), traffic(2, 1));

      expectValue(await operations(), [observedRow(scene, delivered), rowOf(dropped, "absent")]);
    },
  );
}

/** Let a request that was held back reach the host. */
type LateArrival = () => Promise<unknown>;

/** Do nothing, because no request is held back. */
async function nothingArrives() {}

/** Lose the reply of the next request. */
async function loseTheReply({ host }: Scene) {
  host.loseNextReply();

  return nothingArrives;
}

/** Lose the next request. */
async function loseTheRequest({ host }: Scene) {
  host.loseNextRequest();

  return nothingArrives;
}

/** Hold the next request back after its sender gave up. */
async function delayTheRequest({ host }: Scene): Promise<LateArrival> {
  const late = await Effect.runPromise(host.delayNext());

  /** Let the request arrive. */
  function arrive() {
    return Effect.runPromise(late.release);
  }

  return arrive;
}

/** Change nothing before reconciliation. */
async function nothingHappens() {}

/** Set the ref back to the expected value. */
async function moveRefBack({ host }: Scene, { intent }: HostCommand) {
  host.moveRef(intent, "rev-old");
}

/** Move the ref to a value of somebody else. */
async function moveRefElsewhere({ host }: Scene, { intent }: HostCommand) {
  host.moveRef(intent, "rev-elsewhere");
}

/** Recovery resolves an attributable effect and repeats only what is safe. */
function verifyRecovery({ approve, run, reconcile, operations, endLifetime }: Client) {
  /** Combine a host, a fault and the expected recovery. */
  type Recovery = {
    /** Name the case. */
    readonly name: string;

    /** Choose the write. */
    readonly write: RemoteWrite;

    /** Choose what the host guarantees. */
    readonly guarantees: Guarantees;

    /** Queue the fault of the first request. */
    readonly fault: (scene: Scene) => Promise<LateArrival>;

    /** Change the world before reconciliation. */
    readonly meanwhile: (scene: Scene, command: HostCommand) => Promise<void>;

    /** Name the result of reconciliation. */
    readonly result:
      /** The effect is attributed. */
      | "observed"
      /** The outcome stays open. */
      | "uncertain";

    /** Count all requests. */
    readonly requests: number;

    /** Count all effects. */
    readonly effects: number;
  };

  /** Describe the answer of one result. */
  function answerFor(result: Recovery["result"], scene: Scene, command: HostCommand) {
    return result === "observed" ? observedBy(scene, command) : uncertain;
  }

  /** Describe the row of one result. */
  function rowFor(result: Recovery["result"], scene: Scene, command: HostCommand) {
    return result === "observed" ? observedRow(scene, command) : rowOf(command, "dispatched");
  }

  it.each<Recovery>([
    {
      name: "comment, stores the ID, reply lost",
      write: commentWrite,
      guarantees: {
        storesOperation: true,
      },
      fault: loseTheReply,
      meanwhile: nothingHappens,
      result: "observed",
      requests: 1,
      effects: 1,
    },
    {
      name: "comment, stores no ID, reply lost",
      write: commentWrite,
      guarantees: {},
      fault: loseTheReply,
      meanwhile: nothingHappens,
      result: "uncertain",
      requests: 1,
      effects: 1,
    },
    {
      name: "comment, request lost",
      write: commentWrite,
      guarantees: {},
      fault: loseTheRequest,
      meanwhile: nothingHappens,
      result: "uncertain",
      requests: 1,
      effects: 0,
    },
    {
      name: "comment, final absence, request lost",
      write: commentWrite,
      guarantees: {
        finalAbsence: true,
      },
      fault: loseTheRequest,
      meanwhile: nothingHappens,
      result: "observed",
      requests: 2,
      effects: 1,
    },
    {
      name: "comment, final absence, request late",
      write: commentWrite,
      guarantees: {
        finalAbsence: true,
      },
      fault: delayTheRequest,
      meanwhile: nothingHappens,
      result: "observed",
      requests: 2,
      effects: 1,
    },
    {
      name: "comment, no guarantee, request late",
      write: commentWrite,
      guarantees: {},
      fault: delayTheRequest,
      meanwhile: nothingHappens,
      result: "uncertain",
      requests: 1,
      effects: 1,
    },
    {
      name: "ref, idempotent, reply lost",
      write: refWrite,
      guarantees: {
        idempotencyMs: minute,
      },
      fault: loseTheReply,
      meanwhile: nothingHappens,
      result: "observed",
      requests: 1,
      effects: 1,
    },
    {
      name: "ref, idempotent, request late",
      write: refWrite,
      guarantees: {
        idempotencyMs: minute,
      },
      fault: delayTheRequest,
      meanwhile: nothingHappens,
      result: "observed",
      requests: 2,
      effects: 1,
    },
    {
      name: "ref, idempotent, request lost, lifetime over",
      write: refWrite,
      guarantees: {
        idempotencyMs: minute,
      },
      fault: loseTheRequest,
      meanwhile: endLifetime,
      result: "uncertain",
      requests: 1,
      effects: 0,
    },
    {
      name: "ref, not idempotent, reply lost, ref moved back",
      write: refWrite,
      guarantees: {},
      fault: loseTheReply,
      meanwhile: moveRefBack,
      result: "uncertain",
      requests: 1,
      effects: 1,
    },
    {
      name: "ref, idempotent, request lost, repeat refused",
      write: refWrite,
      guarantees: {
        idempotencyMs: minute,
      },
      fault: loseTheRequest,
      meanwhile: moveRefElsewhere,
      result: "uncertain",
      requests: 2,
      effects: 0,
    },
  ])(
    "$name: reconciliation is $result",
    /** The ledger shows every request with the grant and at most one effect. */
    async function recoverFromFault(recovery) {
      const scene = sceneWith(recovery.guarantees);

      const command = await approve("first", recovery.write);

      const services = servicesFor(scene, command);

      const arriveLate = await recovery.fault(scene);

      expectValue(await run(command, services), uncertain);

      expectValue(scene.host.requests(), requestsOf(command, 1));

      await recovery.meanwhile(scene, command);

      const recovered = await reconcile(command, services);

      await arriveLate();

      expectValue(recovered, answerFor(recovery.result, scene, command));

      expectValue(scene.host.requests(), requestsOf(command, recovery.requests));

      expectValue(scene.host.effects().length, recovery.effects);

      expectValue(await operations(), [rowFor(recovery.result, scene, command)]);
    },
  );

  it(
    "a lookalike with the same account and content is never attributed",
    /** Only the effect that carries the operation ID belongs to the command. */
    async function distinguishLookalike() {
      const scene = sceneWith({
        storesOperation: true,
      });

      const dropped = await approve("dropped");

      const delivered = await approve("delivered");

      scene.host.loseNextRequest();

      expectValue(await run(dropped, servicesFor(scene, dropped)), uncertain);

      scene.host.addLookalike(dropped.intent, dropped.payload, destination.principalId);

      expectValue(await reconcile(dropped, servicesFor(scene, dropped)), uncertain);

      scene.host.loseNextReply();

      expectValue(await run(delivered, servicesFor(scene, delivered)), uncertain);

      scene.host.addLookalike(delivered.intent, delivered.payload, destination.principalId);

      expectValue(
        await reconcile(delivered, servicesFor(scene, delivered)),
        observedBy(scene, delivered),
      );

      expectValue(trafficOf(scene), traffic(2, 3));

      expectValue(await operations(), [
        observedRow(scene, delivered),
        rowOf(dropped, "dispatched"),
      ]);
    },
  );

  it(
    "a request refused by the host is absent, and only reconciliation sends it again",
    /** After the ref is back the reconcile moves it once. */
    async function resendAfterRefusal() {
      const scene = sceneWith();

      const command = await approve("first", refWrite);

      const services = servicesFor(scene, command);

      await moveRefElsewhere(scene, command);

      expectValue(await run(command, services), absent);

      expectValue(await run(command, services), absent);

      expectValue(trafficOf(scene), traffic(1, 0));

      expectValue(await operations(), [rowOf(command, "absent")]);

      await moveRefBack(scene, command);

      expectValue(await reconcile(command, services), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(2, 1));

      expectValue(await operations(), [observedRow(scene, command)]);
    },
  );

  it.each<[string, Partial<HostEvidence>]>([
    [
      "principal",
      {
        principalId: "900999",
      },
    ],
    [
      "repository",
      {
        repositoryId: "900998",
      },
    ],
    [
      "locator",
      {
        locator: "changes/8/comments",
      },
    ],
    [
      "content",
      {
        payloadDigest: "0".repeat(64),
      },
    ],
    [
      "operation ID",
      {
        operationId: "OP-foreign",
      },
    ],
  ])(
    "a reply with another %s leaves the outcome uncertain",
    /** An unchanged reply is attributed first. */
    async function rejectForeignReply(_name, change) {
      const scene = sceneWith();

      const control = await approve("control");

      expectValue(await run(control, servicesFor(scene, control)), observedBy(scene, control));

      const command = await approve("foreign");

      const services = servicesFor(scene, command, {
        adapter: replyingWith(scene.host.comments, change),
      });

      expectValue(await run(command, services), uncertain);

      expectValue(trafficOf(scene), traffic(2, 2));

      expectValue(await operations(), [observedRow(scene, control), rowOf(command, "dispatched")]);
    },
  );

  /** Select a host that would allow a repeat after an answer. */
  type Repeatable = {
    /** Name the host. */
    readonly name: string;

    /** Choose the write. */
    readonly write: RemoteWrite;

    /** Choose what the host guarantees. */
    readonly guarantees: Guarantees;
  };

  it.each<Repeatable>([
    {
      name: "final absence",
      write: commentWrite,
      guarantees: {
        finalAbsence: true,
      },
    },
    {
      name: "idempotency",
      write: refWrite,
      guarantees: {
        idempotencyMs: minute,
      },
    },
  ])(
    "an unanswered observation on a host with $name sends nothing",
    /** Once the host answers again, the same command is sent and observed. */
    async function waitForObservation({ write, guarantees }) {
      const scene = sceneWith(guarantees);

      const command = await approve("first", write);

      const services = servicesFor(scene, command);

      scene.host.loseNextRequest();

      expectValue(await run(command, services), uncertain);

      const blind = servicesFor(scene, command, {
        adapter: unobservable(services.adapter),
      });

      expectValue(await reconcile(command, blind), uncertain);

      expectValue(trafficOf(scene), traffic(1, 0));

      expectValue(await operations(), [rowOf(command, "dispatched")]);

      expectValue(await reconcile(command, services), observedBy(scene, command));

      expectValue(trafficOf(scene), traffic(2, 1));
    },
  );
}

postgresSuite(
  "host operations",
  /** Run each group against the real store and the controlled host. */
  function verifyHostOperations(fixture) {
    const client = clientFor(fixture);

    beforeEach(client.installSchema);

    verifyRecord(client);

    verifyTwoClients(client);

    verifyLostStore(client, fixture);

    verifyAuthority(client);

    verifyRecovery(client);
  },
);
