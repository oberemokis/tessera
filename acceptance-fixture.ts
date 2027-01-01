import { isDeepStrictEqual } from "node:util";
import { Effect, Struct } from "effect";
import { SqlClient } from "effect/sql";
import type { Change, ClientStep, Installation, Kept, ReviewAnswer, Steps } from "./acceptance.ts";
import {
  childTerminal,
  type Direction,
  openClients,
  type OpenTerminal,
  readTwice,
} from "./acceptance-clients.ts";
import {
  controlledEnd,
  isolatedCheckout,
  layout,
  openSite,
  runCheck,
  type Site,
  trackedCheck,
} from "./acceptance-site.ts";
import { controlledTerms } from "./acceptance-terms-fixture.ts";
import { judgeStored, storingRegistry } from "./acceptance-tools-fixture.ts";
import { approverClient, launch, operatorClient } from "./guided-fixture.ts";
import { client as harnessClient } from "./harness-fixture.ts";
import type { HarnessHost } from "./harness.ts";
import { initial, listen, owner } from "./local-api-fixture.ts";
import { migrateContinuity } from "./memory/continuity.ts";
import { migrateKnowledge } from "./memory/knowledge.ts";
import { openCodeStore } from "./runtime/operations.ts";
import { migrate } from "./state/migrations.ts";
import { migrateGuided } from "./state/postgres-guided.ts";
import { migrateHarness } from "./state/postgres-harness.ts";

export {
  childTerminal,
  ClientRefused,
  ClientsDisagreed,
  type CommandLine,
  type Direction,
  type OpenTerminal,
  orcaWindow,
} from "./acceptance-clients.ts";
export { layout, openSite, type Site } from "./acceptance-site.ts";

/** Name the accounts of the installation. The reviewer only stores the review. */
const accounts = {
  projectId: owner.projectId,
  operatorId: owner.actorId,
  approverId: initial.approverId,
  reviewerId: "ACTOR-reviewer",
};

/** Run agent stages in the project and give every storing step its tool. */
function harnessHost({ options }: Site, sql: SqlClient.SqlClient): HarnessHost {
  const agentHost = harnessClient(options);

  return {
    ...agentHost,
    evaluatorVersion: "acceptance-v1",

    /** Leave agent stages to the agent host and judge every other stage by its stored artifact. */
    evaluate: (input) =>
      input.stage._tag === "agent" ? agentHost.evaluate(input) : judgeStored(input),

    operations: {
      registry: storingRegistry(accounts, sql),
      fallback: {
        adapter: "controlled",
        from: ["acceptance"],
      },

      /** Permit every tool call, because the tools only store artifacts of the route. */
      authorize: () => Effect.succeed(true),
    },
  };
}

/** Prepare a guided host whose runs start from the issue and are judged by the check script. */
const guidedHost = Effect.fn(function* (site: Site, createHost: typeof operatorClient) {
  const host = yield* Effect.promise(() => createHost(site.options));

  return Object.assign(host, {
    test: runCheck,
    issues: site.issues,
  });
});

/** Accept exactly the shown change without a finding. */
function approveChange({ digest }: Change): ReviewAnswer {
  return {
    digest,
    decision: "approve",
    findings: [],
  };
}

/** Keep the answer of the reviewer and the edit that happens during the review. */
function controlledReview(site: Site) {
  let answer = approveChange;
  let edit: ((directory: string) => void) | undefined;

  return {
    /**
     * Edit the checkout when a test asked for it, then answer. The method is `async`, so that a throw
     * of the edit or of the answer rejects the review.
     */
    async review(change: Change) {
      edit?.(isolatedCheckout(site));

      return answer(change);
    },

    /** Replace the answer of every later review. */
    answerReview(next: typeof approveChange) {
      answer = next;
    },

    /** Edit the checkout of the run inside every later review, before the answer. */
    editDuringReview(next: (directory: string) => void) {
      edit = next;
    },
  };
}

/** Open one listener for the operator and one for the approver. `nextPlan` supplies each new plan. */
const listenAccounts = Effect.fn(function* (
  site: Site,
  guided: Effect.Success<ReturnType<typeof guidedHost>>,
  nextPlan: () => string,
) {
  const approving = yield* guidedHost(site, approverClient);

  const session = {
    ...owner,

    /** Admit every request of both accounts, so that only the hosts and their authority refuse. */
    allow: () => true,

    /** Give a new run the next plan, on the first commit of the project. */
    prepare: () =>
      Effect.succeed({
        ...Struct.omit(launch(site.base), ["command"]),
        plan: nextPlan(),
      }),
  };

  const operator = {
    ...(yield* listen({
      ...session,
      guided,
    })),
    actorId: owner.actorId,
  };

  const approver = {
    ...(yield* listen({
      ...session,
      guided: approving,
      actorId: initial.approverId,
    })),
    actorId: initial.approverId,
  };

  return {
    operator,
    approver,
  };
});

/** Name the parts of an installation that a test can control or that need a connection. */
type Hosts = Pick<
  Installation,
  /** Advance the guided run. */
  | "guided"
  /** Store the artifacts. */
  | "harness"
  /** Resolve the authority of a delivery. */
  | "facts"
  /** Store what the host program can leave open. */
  | "keep"
>;

/**
 * Copy an item through JSON text, as a host does that stores its items in a file. No schema describes
 * `Kept`, so the comparison with the item shows without a cast that the copy is one too.
 * @param item Item as the program hands it over.
 * @returns The copy. It throws if the item holds something that JSON text does not keep.
 */
function copyAsJson(item: Kept): Kept {
  /** Recognize a value that equals the item in every part. */
  function isSameItem(value: unknown): value is Kept {
    return isDeepStrictEqual(value, item);
  }

  const copy: unknown = JSON.parse(JSON.stringify(item));
  if (!isSameItem(copy)) {
    throw Error(`The kept item ${item._tag} changes when it is written as JSON`);
  }

  return copy;
}

/** Collect what the host program hands over. A case can replace `installation.keep` to refuse it. */
function collectKept() {
  const items: Kept[] = [];

  return {
    /**
     * Store a copy, so that no later change of the item reaches it. The method is `async`, so that an
     * item that JSON does not keep rejects, which ends the route or the study.
     */
    async keep(item: Kept) {
      items.push(copyAsJson(item));
    },

    /** List the items since this connection, in the order in which they arrived. */
    kept: (): readonly Kept[] => [...items],
  };
}

/** Describe the project, its accounts and its hosts to the host program. */
function installationOf(site: Site, hosts: Hosts): Installation {
  return {
    ...Struct.pick(layout, ["target", "source", "specification"]),
    ...Struct.pick(site, ["issue", "study"]),
    ...hosts,
    project: hosts.guided.project,
    accounts,
    check: trackedCheck,

    // `runCheck` starts the script with the executable of this process.
    environment: {
      node: process.version,
    },
  };
}

/** Connect hosts, listeners and clients to the present database. Repeat it after a reconnect. */
export const connectSite = Effect.fn(function* (
  site: Site,
  direction: Direction,
  openTerminal: OpenTerminal = childTerminal,
) {
  const sql = yield* SqlClient.SqlClient;

  const guided = yield* guidedHost(site, operatorClient);

  let { plan } = initial;

  /** Supply the plan of the latest start, which changes after the listeners are open. */
  function nextPlan() {
    return plan;
  }

  const actors = yield* listenAccounts(site, guided, nextPlan);

  const { starting, deciding, ...commands } = yield* openClients(
    site.directory,
    direction,
    openTerminal,
    actors,
  );

  /**
   * Send the step through the client that the direction names. No client sends the text of the plan,
   * so a start first gives it to the host, which prepares the run with it, and to the model.
   */
  function takeStep(step: ClientStep) {
    if (step._tag === "Approve") {
      return deciding.approve(step);
    }

    ({ plan } = step);

    site.assign(plan);

    return starting.start(step, step.issue);
  }

  const { review, ...reviewing } = controlledReview(site);

  const { facts, ...terms } = controlledTerms();

  // Only the host program gets the observed host, so that no client request triggers the edit.
  const { host, ...ending } = controlledEnd(guided, site);

  const { keep, kept } = collectKept();

  const installation = installationOf(site, {
    guided: host,
    harness: harnessHost(site, sql),
    facts,
    keep,
  });

  const steps: Steps = {
    /** Reject with `ClientRefused` if the server refuses the step. */
    client: (step) => Effect.runPromise(Effect.asVoid(takeStep(step))),

    /** Reject with `ClientRefused` if one refuses, or with `ClientsDisagreed` if both differ. */
    read: (reference) => Effect.runPromise(readTwice(starting, deciding, reference)),

    review,

    /** Allow every write as the approver. */
    approveDelivery: () => Promise.resolve("approve"),
  };

  return {
    installation,
    steps,
    kept,
    ...reviewing,
    ...terms,
    ...ending,
    ...commands,
    ...Struct.pick(site, ["agentRequests", "studyRequests", "answerStudy"]),

    /** List every ref of the project with its object, in the order of their names. */
    refs: () => site.git("for-each-ref", "--format=%(refname) %(objectname)").split("\n"),
  };
});

/**
 * Create the tables with the functions of `api/install.ts`, in the same order.
 * The command `init` also holds one transaction with an advisory lock, requires a live database of
 * the exact server version with an empty schema, and verifies the history and the tables at the end.
 * None of that happens here, because importing the command would run it.
 */
export const installSchema = Effect.gen(function* () {
  yield* migrate;

  yield* migrateGuided;

  yield* migrateHarness;

  yield* openCodeStore.migrate;

  yield* migrateContinuity;

  yield* migrateKnowledge;
});

/** Install the schema and open one complete installation, which closes with the scope. */
export const openAcceptance = Effect.fn(function* (
  direction: Direction,
  openTerminal: OpenTerminal = childTerminal,
) {
  yield* installSchema;

  const site = yield* openSite();

  const connected = yield* connectSite(site, direction, openTerminal);

  return {
    site,
    ...connected,
  };
});
