import { text } from "node:stream/consumers";
import { PgClient } from "@effect/sql-pg";
import { Cause, Effect, Exit, Redacted, Schema as S } from "effect";
import { HostIntent, Ticket } from "./core/host-operation.ts";
import { startCi, type CiServices } from "./orchestration/ci-control.ts";
import { ownerServices, type OwnerAuthority, type OwnerFacts } from "./owner-fixture.ts";
import { decodeApproval } from "./policies/approval.ts";
import { CiAction } from "./policies/ci-control.ts";
import { ciSite, firstInstance } from "./runtime/ci-control-fixture.ts";
import { githubCi } from "./runtime/github-ci-control.ts";
import { hostAt } from "./runtime/repository-host-fixture.ts";
import { readRunOperations } from "./state/postgres-host-operations.ts";

// This program performs one approved start, so that a test can stop the process during the start.
// It reads the order as JSON from stdin and prints the receipt as one JSON line. It works only with
// GitHub, because it uses `githubCi` and the default wire form of `hostAt`.

const { projectId, actorId, requestId, runId, destination } = HostIntent.fields;

/** Receive where one server of the test listens and which identities it reports. */
const Server = S.Struct({
  /** Receive the web origin. */
  origin: S.String,

  /** Receive the address below which the server answers. */
  apiRoot: S.String,

  /** Identify the sample repository. */
  repositoryId: S.String,

  /** Identify the account that owns the credential. */
  principalId: S.String,
});

/** Receive the start that the test asks for. */
const StartRequest = S.Struct({
  /** Identify the project whose policy governs the start. */
  projectId,

  /** Identify the actor who asks for the start. */
  actorId,

  /** Identify the command. */
  requestId,

  /** Identify the run of Tessera. */
  runId,

  /** Receive the verified repository and account. */
  destination,

  /** Accept a start only. */
  action: S.Literal("ci.run"),

  /** Identify the workflow. */
  workflowId: S.String,

  /** Receive the branch and its approved commit. */
  target: S.Struct({
    /** Accept a branch only. */
    kind: S.Literal("branch"),

    /** Receive the short name of the branch. */
    ref: S.String,

    /** Receive the approved commit. */
    revision: S.String,
  }),

  /** Receive the value of each input. */
  inputs: S.Record(S.String, S.String),
});

/** Receive the rule of one input. */
const InputRule = S.Union([
  /** Accept one of some fixed values. */
  S.Struct({
    /** Select a list of values. */
    kind: S.Literal("choice"),

    /** List every accepted value. */
    values: S.Array(S.String),
  }),

  /** Accept one identifier. */
  S.Struct({
    /** Select an identifier. */
    kind: S.Literal("identifier"),
  }),
]);

/** Receive the recorded decision that permits the start. */
const Decision = S.Struct({
  /** Identify the project. */
  projectId: S.String,

  /** Name the installation. */
  adapter: S.String,

  /** Receive the API address of the host. */
  apiRoot: S.String,

  /** Identify the repository. */
  repositoryId: S.String,

  /** Identify the account. */
  principalId: S.String,

  /** Name the permitted action. */
  action: CiAction,

  /** Receive the permitted workflow. */
  workflow: S.Struct({
    /** Identify the workflow. */
    id: S.String,

    /** Receive the path of its definition. */
    path: S.String,

    /** Receive the digest of its definition. */
    digest: S.String,
  }),

  /** Receive the short name of the permitted branch. */
  ref: S.String,

  /** Receive the rule of each input. */
  inputs: S.Record(S.String, InputRule),
});

/** Receive everything that one start needs apart from the database. */
const Order = S.Struct({
  /** Receive both approved servers, which the process of the test runs. */
  hosts: S.Struct({
    /** Receive the server that runs the workflow. */
    first: Server,

    /** Receive the other approved server. */
    second: Server,
  }),

  /** Receive the start. */
  request: StartRequest,

  /** Receive the consumed approval. */
  authority: S.Struct({
    /** Receive the terms, which the policy of the approvals decodes. */
    scope: S.Unknown,

    /** Identify the operation that the approval created. */
    grant: Ticket.fields.operationId,
  }),

  /** Receive the recorded decision. */
  decision: Decision,
});

/** Hold one decoded order. */
type Order = typeof Order.Type;

/** Decode an order and refuse a field that this program would ignore. */
const decodeOrder = S.decodeUnknownEffect(Order, {
  onExcessProperty: "error",
});

/** Decode the consumed approval with the schema that owns its terms. */
const authorityOf = Effect.fn(function* ({ authority }: Order) {
  const { scope } = yield* decodeApproval({
    event: "request",
    scope: authority.scope,
  });

  const decoded: OwnerAuthority = {
    scope,
    grant: authority.grant,
  };

  return decoded;
});

/** Supply the real store and the host on the running servers. */
function servicesOf({ hosts, decision }: Order, authority: OwnerAuthority): CiServices {
  const host = hostAt(hosts);

  const instance = firstInstance(host);

  const facts: OwnerFacts = {
    role: "implementer",
    readable: new Set([ciSite.alias]),
  };

  return {
    ...ownerServices(facts, authority),
    host,
    decisions: [decision],
    providers: new Map([[instance.id, githubCi(instance)]]),
    operations: readRunOperations,
  };
}

/** Perform the start of an order and return its receipt. */
const perform = Effect.fn(function* (input: unknown) {
  const order = yield* decodeOrder(input);

  const authority = yield* authorityOf(order);

  return yield* startCi(order.request, authority, servicesOf(order, authority));
});

/** Read the connection URL of the test database. Without one the program must not start. */
function requireConnection() {
  const connection = process.env.TESSERA_START_DATABASE;

  if (!connection) {
    throw Error("TESSERA_START_DATABASE names no database");
  }

  return connection;
}

/**
 * Describe a failure without the connection URL, which contains the password of the database.
 * @param cause Failure of the start.
 * @param connection Connection URL. Each occurrence in the text is replaced.
 * @returns The text of the failure for stderr.
 */
function failureText(cause: Cause.Cause<unknown>, connection: string) {
  return Cause.pretty(cause).replaceAll(connection, "[connection]");
}

/**
 * Read an order from stdin, perform its start and print the receipt to stdout. A failed start prints
 * its reason to stderr and ends with the exit code 1.
 */
async function runOrder() {
  const connection = requireConnection();

  const input: unknown = JSON.parse(await text(process.stdin));

  const database = PgClient.layer({
    url: Redacted.make(connection),
  });

  const ended = await Effect.runPromiseExit(perform(input).pipe(Effect.provide(database)));

  if (Exit.isSuccess(ended)) {
    process.stdout.write(`${JSON.stringify(ended.value)}\n`);

    return;
  }

  process.stderr.write(`${failureText(ended.cause, connection)}\n`);

  process.exitCode = 1;
}

await runOrder();
