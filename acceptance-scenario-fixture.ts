/**
 * Run a scenario of the final route, observe it and read what it left. Nothing here uses `expect`. A
 * function that needs more than it gets throws instead: every `require…` function, `reportOf`, and
 * `readEvidence` for bytes that differ from their digest. Only `observeChecks` can change an answer,
 * if a case asks for it. The shared assertions and faults stand in `acceptance-checks-fixture.ts`.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { PgClient } from "@effect/sql-pg";
import { OpenCode } from "@opencode/client";
import { Effect, Schema as S, type Scope } from "effect";
import { SqlClient } from "effect/sql";
import type {
  Change,
  ClientStep,
  Installation,
  Integrated,
  Kept,
  Rejected,
  Steps,
} from "./acceptance.ts";
import type { DeliveryScope } from "./acceptance-contract.ts";
import { connectSite, type Direction, type openAcceptance } from "./acceptance-fixture.ts";
import type { CheckPlan, openSite, Site } from "./acceptance-site.ts";
import type { Run } from "./core/guided.ts";
import { sha256 } from "./digest.ts";
import type { GuidedHost } from "./guided.ts";
import type { Options } from "./runtime/opencode.ts";
import type { Reference } from "./state/postgres-artifacts.ts";
import type { DatabaseFixture } from "./state/postgres-fixture.ts";
import type { StageArtifact } from "./workflows/artifacts.ts";
import { ResearchFindings } from "./workflows/research.ts";

/**
 * A route opens real services, runs one agent session and stores four stages, which takes far
 * longer than the default limit of a test.
 */
export const ROUTE_TIMEOUT_MS = 180000;

/** Receive one opened installation. */
export type World = Effect.Success<ReturnType<typeof openAcceptance>>;

/** Receive a site whose scripted model can still be held or replaced. */
export type OpenedSite = Effect.Success<ReturnType<typeof openSite>>;

/** Supply the clients of the test database and a scope that closes what a scenario opened. */
type ScenarioServices =
  /** Use what only PostgreSQL offers. */
  | PgClient.PgClient
  /** Run queries. */
  | SqlClient.SqlClient
  /** Close services, listeners and terminals at the end. */
  | Scope.Scope;

/**
 * Run scenarios on the database of the present test.
 * @param fixture Supplies the database of each test.
 * @returns The function `run`. Give its test the limit `ROUTE_TIMEOUT_MS`, and give `run` the signal
 * of the test, because a scenario without it goes on after that limit.
 */
export function scenarioRunner({ database }: Pick<DatabaseFixture, "database">) {
  /** Run one scenario and close everything that it opened, even if the signal interrupts it. */
  return async function run<A, E>(
    scenario: Effect.Effect<A, E, ScenarioServices>,
    signal?: AbortSignal,
  ) {
    const clients = await database().runPromise(
      Effect.context<PgClient.PgClient | SqlClient.SqlClient>(),
    );

    // A reconnect interrupts everything inside the runtime of the database, so a scenario that
    // reconnects has to run outside of it.
    return Effect.runPromise(Effect.scoped(scenario).pipe(Effect.provideContext(clients)), {
      signal,
    });
  };
}

/**
 * Require a delivered change.
 * @param outcome Any end of the route that is no failure.
 * @returns The same outcome. It throws if a reviewer refused the change.
 */
export function requireIntegrated(outcome: Integrated | Rejected) {
  if (outcome._tag !== "Integrated") {
    throw Error(`The route ended ${outcome._tag}`);
  }

  return outcome;
}

/**
 * Require a refused change.
 * @param outcome Any end of the route that is no failure.
 * @returns The same outcome. It throws if the change was delivered.
 */
export function requireRejected(outcome: Integrated | Rejected) {
  if (outcome._tag !== "Rejected") {
    throw Error(`The route ended ${outcome._tag}`);
  }

  return outcome;
}

/**
 * Take the first entry of a list that a case collected.
 * @param found Entries in the order in which they arrived.
 * @param what What each entry is, with its article, such as `a question to the approver`.
 * @returns The first entry. Without one it throws and names what is missing, because the route then
 * never reached the moment that the case observes.
 */
export function requireFirst<A>(found: readonly A[], what: string): A {
  const [first] = found;
  if (first === undefined) {
    throw Error(`The route did not reach the observed moment: expected ${what}, found none`);
  }

  return first;
}

/**
 * Take the digest of the report that a succeeded run names.
 * @param run Stored guided run.
 * @returns The SHA-256 hex digest. It throws if the run ended in another way or has not ended.
 */
export function reportOf({ progress }: Pick<Run, "progress">) {
  if (progress._tag !== "succeeded") {
    throw Error(`The run ended ${progress._tag}`);
  }

  return progress.evidence;
}

/**
 * Locate the records of every delivery.
 * @param site Main checkout of the project.
 * @returns The private state directory of the product, which may not exist yet.
 */
export function deliveryState({ directory }: Pick<Site, "directory">) {
  return join(directory, ".tessera", "local", "state");
}

/**
 * Recognize a record of a delivery by the name that `reserve` in `workspace/delivery-log.ts` gives it.
 * @param name Name of an entry of the state directory, relative to it.
 * @returns Whether it is a reservation or the receipt beside it, whose name goes on with a dot.
 */
export function isDeliveryRecord(name: string) {
  return name.startsWith("integration-");
}

/**
 * Tell whether a delivery reserved its operation, which happens after its inspection and before its
 * dispatch. If the product changes the name or the place of its records, the answer is always `false`
 * and every case that requires no reservation passes for no reason. Some case must therefore require
 * `true`.
 * @param site Main checkout of the project.
 * @returns Whether any delivery of the project has a record.
 */
export function reservedDelivery(site: Pick<Site, "directory">) {
  const state = deliveryState(site);

  return existsSync(state) && readdirSync(state).some(isDeliveryRecord);
}

/** Receive the digest of one stored text. */
export type StoredDigest = {
  /** Supply the SHA-256 hex digest. */
  readonly digest: string;
};

/**
 * Find the stored texts that contain a marker. No public function searches them, so this reads their
 * table. A case that requires no match needs another one in which the same marker is found.
 * @param marker Part of the stored text, exactly as it was written.
 * @returns The digests of all matches, in no fixed order.
 */
export const artifactsHolding = Effect.fn(function* (marker: string) {
  const sql = yield* SqlClient.SqlClient;

  const bytes = Buffer.from(marker);

  return yield* sql<StoredDigest>`select digest from tessera_artifacts
    where position(${bytes}::bytea in content) > 0`;
});

/**
 * Find the stored artifacts of one stage.
 * @param stage Tag that the artifact carries.
 * @returns The digests of all matches, in no fixed order.
 */
export function artifactsOf(stage: StageArtifact["_tag"]) {
  return artifactsHolding(`"_tag":"${stage}"`);
}

/** Receive the bytes of one stored text. */
export type StoredContent = {
  /** Supply the bytes as the database returns them. */
  readonly content: Uint8Array;
};

/**
 * Read stored bytes as text.
 * @param row Row that holds the bytes as `content`.
 * @returns The text that the bytes encode as UTF-8.
 */
export function textOf({ content }: StoredContent) {
  return Buffer.from(content).toString();
}

/**
 * Read every stored artifact, because refused work reports at most its review.
 * No public function lists artifacts, so this reads their table.
 */
export const storedTexts = Effect.fn(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<StoredContent>`select content from tessera_artifacts`;

  return rows.map(textOf);
});

const decodeFindings = S.decodeUnknownOption(S.fromJsonString(ResearchFindings));

/** Recognize a text that decodes as findings. */
function isFindingsText(text: string) {
  return decodeFindings(text)._tag === "Some";
}

/**
 * Keep the texts that are findings of an agent.
 * @param texts Stored texts, as `storedTexts` reads them.
 * @returns The texts that decode as findings, in the given order.
 */
export function findingsIn(texts: readonly string[]) {
  return texts.filter(isFindingsText);
}

/**
 * Take the digest that names stored bytes.
 * @param reference Reference to the bytes.
 * @returns The SHA-256 hex digest.
 */
export function referencedDigest({ digest }: Pick<Reference, "digest">) {
  return digest;
}

/**
 * Read one reference as text.
 * @param steps Steps whose clients read the evidence.
 * @param reference Reference to the stored bytes.
 * @returns The text that the bytes encode as UTF-8. It throws if they do not belong to the digest.
 */
export const readEvidence = Effect.fn(function* (steps: Pick<Steps, "read">, reference: Reference) {
  const bytes = yield* Effect.promise(() => steps.read(reference));

  if (sha256(bytes) !== reference.digest) {
    throw Error("The evidence differs from its digest");
  }

  return Buffer.from(bytes).toString();
});

/**
 * Connect new hosts and clients after the database connection was replaced.
 * @param site Project and service, which stay as they are.
 * @param direction Client that starts a run.
 * @param fixture Supplies the database and replaces its connection.
 * @returns The new installation with its steps, and the new client of the database as `sql`.
 */
export const reopen = Effect.fn(function* (
  site: Site,
  direction: Direction,
  { database, reconnect }: Pick<DatabaseFixture, "database" | "reconnect">,
) {
  yield* Effect.promise(reconnect);

  const sql = yield* Effect.promise(() => database().runPromise(SqlClient.SqlClient));

  const connected = yield* connectSite(site, direction).pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
  );

  return {
    ...connected,
    sql,
  };
});

/**
 * Name the kind of one item that the host kept.
 * @param item Item as the route or the study handed it over.
 * @returns Its tag, such as `Run` or `Delivery`.
 */
export function kindOf({ _tag }: Kept) {
  return _tag;
}

/** Take the execution of a kept harness, which adds nothing for another item. */
function keptExecutionOf(item: Kept) {
  return item._tag === "Harness" ? [item.key.executionId] : [];
}

/**
 * List the executions of the kept harnesses.
 * @param items Items in the order in which the host received them.
 * @returns The ID of each execution in the same order. Every other item adds nothing.
 */
export function keptExecutions(items: readonly Kept[]) {
  return items.flatMap(keptExecutionOf);
}

/** Describe the client step that starts a run. */
export type Start = Extract<
  ClientStep,
  {
    /** Select the start. */
    _tag: "Start";
  }
>;

/**
 * Recognize the client step that starts a run.
 * @param step Step that a client took.
 * @returns Whether it starts a run.
 */
export function isStart(step: ClientStep): step is Start {
  return step._tag === "Start";
}

/**
 * Find the start among the client steps. It names the run and carries the plan.
 * @param taken Steps in the order of the clients.
 * @returns The first start. Without one the function throws.
 */
export function requireStart(taken: readonly ClientStep[]) {
  const start = taken.find(isStart);

  if (!start) {
    throw Error("No client started a run");
  }

  return start;
}

/**
 * Record what the route asks of clients, reviewer and approver, and pass every call on.
 * @param steps Steps that answer. Wrap changed steps, so that their calls are recorded too.
 * @returns The steps for the route, and four lists in the order of the calls: the `taken` client
 * steps, the `read` references, the `reviewed` changes and the `asked` terms. They grow while it runs.
 */
export function observeSteps(steps: Steps) {
  const taken: ClientStep[] = [];
  const read: Reference[] = [];
  const reviewed: Change[] = [];
  const asked: DeliveryScope[] = [];

  const observed: Steps = {
    ...steps,

    /** Record the step, then let the client take it. */
    client(step) {
      taken.push(step);

      return steps.client(step);
    },

    /** Record the reference, then let the clients read it. */
    read(reference) {
      read.push(reference);

      return steps.read(reference);
    },

    /** Record the change, then let the reviewer judge it. */
    review(change) {
      reviewed.push(change);

      return steps.review(change);
    },

    /** Record the terms, then let the approver answer. */
    approveDelivery(scope) {
      asked.push(scope);

      return steps.approveDelivery(scope);
    },
  };

  return {
    taken,
    read,
    reviewed,
    asked,
    steps: observed,
  };
}

/** Answer one call of the check in another way. `run` calls the check of the installation. */
export type CheckReplacement = (plan: CheckPlan, run: () => Promise<unknown>) => Promise<unknown>;

/** Choose the one call of the check that gets another answer. */
type ReplacedCheck = {
  /** Name the call by its number. The first call is 1. */
  readonly at: number;

  /** Supply the other answer. */
  readonly answer: CheckReplacement;
};

/**
 * Record the plan of every check, and answer one call in another way if a case asks for it. A route
 * can end before that call, so such a case has to require the number of recorded plans.
 * @param installation Installation whose check is observed. It can already be an observed one.
 * @param replaced Call with another answer. Without it every call runs the check of the installation.
 * @returns The installation for the route, and the plans in the order of the calls, which grow while
 * it runs.
 */
export function observeChecks(installation: Installation, replaced?: ReplacedCheck) {
  const { guided } = installation;

  const judged: CheckPlan[] = [];

  /** Record the plan, then give the chosen call its other answer and run the check for the rest. */
  const test: GuidedHost["test"] = (...question) => {
    const [plan] = question;

    judged.push(plan);

    /** Run the check of the installation for this call. */
    function run() {
      return guided.test(...question);
    }

    return replaced?.at === judged.length ? replaced.answer(plan, run) : run();
  };

  const observed: Installation = {
    ...installation,
    guided: {
      ...guided,
      test,
    },
  };

  return {
    judged,
    installation: observed,
  };
}

/**
 * Create a promise that a test fulfils itself.
 * @returns The promise `done`, and the function `settle` that fulfils it.
 */
export function pending() {
  /** Do nothing. The promise replaces this at once, because it calls `keepSettle` while it is made. */
  let settle = () => {};

  const done = new Promise<void>(
    /** Keep the function that fulfils the promise. */
    function keepSettle(resolve) {
      /** Fulfil the promise without a value. */
      settle = () => resolve();
    },
  );

  return {
    done,
    settle,
  };
}

/** Name the running OpenCode service and the access to it. */
type ServiceAccess = Pick<
  Options,
  /** Supply the address. */
  | "baseUrl"
  /** Supply the credentials. */
  | "headers"
>;

/**
 * Connect to OpenCode itself, which can hold more than the ledger of the product knows.
 * @param options Address and credentials of the service.
 * @returns The client of the service, past every transport that a case has put in between.
 */
export function serviceClient({ baseUrl, headers }: ServiceAccess) {
  return OpenCode.make({
    baseUrl,
    headers,
    fetch,
  });
}

/**
 * List the sessions that OpenCode holds.
 * @param options Address and credentials of the service.
 * @returns The first page of the sessions, which is enough for the few that one case creates.
 */
export async function sessionsOf(options: ServiceAccess) {
  const page = await serviceClient(options).session.list({});

  return page.data;
}
