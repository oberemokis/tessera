import { Deferred, Effect, Result, Schema as S, type Scope } from "effect";
import { SqlClient } from "effect/sql";
import { demo, demoSite } from "./runtime/browser-fixture.ts";
import { BrowserFailure, type BrowserAdapter, type HostIdentity } from "./runtime/browser.ts";
import { judgeResult, type BrowserCheck } from "./core/browser.ts";
import type { Evaluation } from "./core/harness.ts";
import { Key } from "./core/guided.ts";
import { AttemptId, OperationId, StageId } from "./core/vocabulary.ts";
import { browserTools, checkDefinition } from "./local-browser.ts";
import { readHarness, startHarness, stepHarness, type HarnessHost } from "./harness.ts";
import { callTool, type AttemptOperation, type Operations } from "./orchestration/tools.ts";
import { evaluateImports } from "./evaluation/evidence.ts";
import { createRegistry } from "./runtime/adapters.ts";
import { orcaOutputs } from "./runtime/native-output.ts";
import { migrateOperations } from "./runtime/operations.ts";
import { migrate } from "./state/migrations.ts";
import { readArtifact, readImport, type ImportPermit } from "./state/postgres-artifacts.ts";
import { migrateHarness } from "./state/postgres-harness.ts";
import type { DatabaseFixture } from "./state/postgres-fixture.ts";
import { startExecution } from "./state/postgres.ts";
import { allowTestStart } from "./state/start-fixture.ts";

/** Address the one execution that every case runs in. */
export const key = {
  projectId: "PROJECT-local",
  runId: "RUN-one",
  executionId: "EXEC-one",
};

/** Own the execution and both imports. */
export const owner = {
  actorId: "ACTOR-owner",
  projectId: key.projectId,
};

/** Identify what the trusted host wants to have checked. */
export const candidate = {
  project: key.projectId,
  revision: "a".repeat(40),
  inputs: "b".repeat(64),
};

/** Press the button once and expect exactly one press, with a picture. */
export const passingCheck: BrowserCheck = {
  path: "/",
  marker: demo.marker,
  steps: [
    {
      action: "click",
      target: demo.button,
    },
  ],
  assertions: [
    {
      id: "pressed-once",
      kind: "text",
      target: demo.presses,
      equals: "1",
    },
  ],
  capture: true,
};

/** Expect a second press that never happens. */
export const failingCheck: BrowserCheck = {
  ...passingCheck,
  assertions: [
    {
      id: "pressed-once",
      kind: "text",
      target: demo.presses,
      equals: "2",
    },
  ],
};

/** Press twice, so that a host can stop between two actions. */
export const twoStepCheck: BrowserCheck = {
  ...passingCheck,
  steps: [
    {
      action: "click",
      target: demo.button,
    },
    {
      action: "click",
      target: demo.button,
    },
  ],
  assertions: [
    {
      id: "pressed-twice",
      kind: "text",
      target: demo.presses,
      equals: "2",
    },
  ],
};

/** Allow every import. */
const permitAll: ImportPermit = function allowImport() {
  return Effect.succeed(true);
};

/** Apply the migrations and start the execution as its owner. */
const setup = Effect.gen(function* prepareDatabase() {
  yield* migrate;

  yield* migrateOperations;

  yield* migrateHarness;

  yield* startExecution(
    {
      ...key,
      actorId: owner.actorId,
      taskId: "TASK-test",
      requestId: "REQUEST-start",
      schemaVersion: 1,
      expectedVersion: 0,
      _tag: "StartExecution",
    },

    allowTestStart,
  );
});

/** Vary the tools of one host. An omitted option keeps the plain behavior. */
export type ToolOptions = {
  /** Name both registrations. */
  readonly name?: string;
  /** Wrap the adapter that the tools receive. */
  readonly wrap?: (adapter: BrowserAdapter) => BrowserAdapter;
  /** Decide each import. */
  readonly permit?: ImportPermit;
  /** Read the pictures of a host that keeps them in another way than Orca. */
  readonly outputs?: typeof orcaOutputs.implementation;
  /** Replace the reading of the candidate. */
  readonly candidate?: Effect.Effect<typeof candidate>;
  /** Run when the site is asked for, before it is served. */
  readonly beforeServe?: Effect.Effect<void>;
};

/** Name the registrations of a case that does not choose another name. */
export const plainName = "controlled";

/** A browser that already runs, controlled or real. */
export type HostedBrowser = {
  /** Reach its pages through this adapter. */
  readonly adapter: BrowserAdapter;
};

/** Open both tools of one host over a browser that may already have served another host. */
export function openTools<Browser extends HostedBrowser>(
  browser: Browser,
  options: ToolOptions = {},
) {
  /** Register both tools and grant them. */
  function* openHostTools() {
    const {
      name = plainName,
      wrap,
      permit = permitAll,
      outputs = orcaOutputs.implementation,
      beforeServe = Effect.void,
      candidate: readCandidate = Effect.succeed(candidate),
    } = options;

    const adapter = wrap ? wrap(browser.adapter) : browser.adapter;

    const registrations = yield* browserTools({
      name,
      adapter,
      site: {
        candidate: readCandidate,
        serve: Effect.andThen(beforeServe, demoSite()),
      },
      outputs,
      ownerId: owner.actorId,
      permit,
      retentionSeconds: 3600,
    });

    const registry = Result.getOrThrow(createRegistry([registrations.view, registrations.check]));

    const operations: Operations = {
      registry,

      /** Grant both capabilities. */
      authorize: function grantAll() {
        return Effect.succeed(true);
      },
    };

    return {
      browser,
      adapter,
      registrations,
      operations,
    };
  }

  return Effect.gen(openHostTools);
}

/** Check the IDs of an execution, as every caller of a tool has done. */
const decodeKey = S.decodeSync(Key);

/** Name the attempt of a direct call under the started execution. */
export function operationOf(operationId: string): AttemptOperation {
  return {
    ...decodeKey(key),
    stageId: StageId.make("STAGE-browser"),
    attemptId: AttemptId.make(`ATTEMPT-${operationId.slice(3)}`),
    operationId: OperationId.make(operationId),
    snapshot: "snapshot-one",
  };
}

/** The two tools of one host with the operations that grant them. */
type ToolHost = Pick<
  Effect.Success<ReturnType<typeof openTools>>,
  /** Call one of the tools. */
  | "registrations"
  /** Ask for the permission. */
  | "operations"
>;

/** Call one of the two tools directly, as the only call of an attempt. */
export const callBrowser = Effect.fn(function* callBrowserTool(
  world: ToolHost,
  tool: "view" | "check",
  check: BrowserCheck,
  operationId: string = "OP-direct",
) {
  return yield* callTool(
    world.operations,
    world.registrations[tool].implementation,
    JSON.stringify(check),
    operationOf(operationId),
  );
});

/** Build the plan whose single check calls a browser tool. */
export function browserPlan(check: BrowserCheck, adapter: string) {
  const base = {
    input: null,
    when: "always",
    failure: "block",
    units: 1,
  };

  return {
    schemaVersion: 1,
    ...key,
    objective: {
      revision: candidate.revision,
      brief: "Check the demo page",
      selected: [],
    },
    bounds: {
      depth: 3,
      children: 8,
      concurrency: 1,
      timeoutMs: 120_000,
      retries: 3,
    },
    stages: [
      {
        ...base,
        _tag: "sequence",
        id: "STAGE-root",
        parent: null,
        grants: ["check"],
        result: "STAGE-browser",
      },
      {
        ...base,
        _tag: "check",
        id: "STAGE-browser",
        parent: "STAGE-root",
        grants: ["check"],
        rule: "browser",
        maxAttempts: 1,
        tool: {
          contract: {
            id: "browser-check",
            version: "1",
          },
          adapter,
          input: JSON.stringify(check),
        },
      },
    ],
  };
}

/** Run a harness without any executor, and keep every observation that it judges. */
export function browserHost(operations: Operations) {
  const observations: string[] = [];

  const host: HarnessHost = {
    /** Allow every action on the run. */
    allow: function allowAction() {
      return true;
    },

    /** Admit every plan. */
    admit: function admitPlan() {
      return true;
    },

    evaluatorVersion: "browser-1",

    /** Judge the tool's output for the wanted candidate. */
    evaluate: function judgeObservation({ observation }: Evaluation) {
      const text = observation ?? "none";

      observations.push(text);

      return {
        status: judgeResult(text, candidate),
        reference: text,
      };
    },

    operations,
  };

  return {
    host,
    observations,
  };
}

/** Step until the cursor stops, and read the run. */
export const driveRun = Effect.fn(function* driveHarness(host: HarnessHost) {
  let { ticket } = yield* readHarness(host, key);

  for (let step = 0; step < 32; step++) {
    const next = yield* stepHarness(host, ticket);

    if (next.cursor === ticket.cursor) {
      break;
    }

    ticket = next;
  }

  return yield* readHarness(host, key);
});

/** Read every import of the project with its record, in the order of the operation. */
export const storedImports = Effect.gen(function* readImportRows() {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<{
    /** Identify the operation of the import. */
    operationId: string;
    /** Identify the stored bytes. */
    digest: string;
  }>`select operation_id as "operationId", digest from tessera_imports order by operation_id`;

  return yield* Effect.forEach(
    rows,
    /** Read the record of one stored import. */
    function readRecord({ operationId, digest }) {
      const permit =
        /** Allow the test to read every record. */
        function allowRead() {
          return Effect.succeed(true);
        };

      return Effect.map(
        readImport(
          owner,
          {
            ownerId: owner.actorId,
            operationId,
          },
          permit,
        ),

        /** Add the digest of the bytes, which the record states too. */
        function withDigest(record) {
          return {
            ...record,
            digest,
          };
        },
      );
    },
  );
});

/** Read the JSON report that one digest names. */
export const storedReport = Effect.fn(function* readReport(digest: string) {
  const bytes = yield* readArtifact(owner, {
    ownerId: owner.actorId,
    digest,
  });

  // The driver may hand out plain bytes, whose text would be a list of numbers.
  return parseJson(Buffer.from(bytes).toString("utf8"));
});

/** Name the two records that a decided check with a picture leaves. */
export function importFacts(records: Effect.Success<typeof storedImports>) {
  return records.map(
    /** Leave out the digests, the sizes and the attempt. */
    function describeImport({ operationId, kind, type, tool, producer, host }) {
      return {
        operationId,
        kind,
        type,
        tool,
        producer,
        host,
      };
    },
  );
}

/**
 * Judge the imports of one whole run as the acceptance of a criterion does.
 * @param check The check that the trusted host asked for.
 * @param verdict What the submitted record claims about the check.
 * @param records Both imports of the run, the report first.
 * @returns The evaluation of the only criterion.
 */
export function evaluateCheck(
  check: BrowserCheck,
  verdict: string,
  records: Effect.Success<typeof storedImports>,
) {
  const [report] = records;

  const reference = {
    ownerId: owner.actorId,
    digest: report?.digest,
  };

  // Without a report there is no operation to name, and the evaluation rejects an undefined one.
  const judged = report && {
    operationId: report.operationId,
  };

  return evaluateImports(
    {
      candidate,
      criteria: [
        {
          id: "CRITERION-browser",
          tool: "browser-check",
          trials: ["TRIAL-1"],
          metric: null,
        },
      ],
      records: [
        {
          candidate,
          criterion: "CRITERION-browser",
          tool: "browser-check",
          trial: "TRIAL-1",
          observation: "OBSERVATION-1",
          source: "fresh",
          command: ["browser-check"],
          operation: "completed",
          check: verdict,
          failures: [],
          measurement: null,
          report: reference,
          ...judged,
        },
      ],
    },

    new Map([
      [
        "CRITERION-browser",
        {
          projectId: owner.projectId,
          definition: checkDefinition("browser-check", check),
          operations: [
            {
              ownerId: owner.actorId,
              operationId: report?.operationId ?? "",
            },
          ],
        },
      ],
    ]),

    records,
  );
}

/** Run one scoped scenario on a fresh database. */
export function runScenario<A, E>(
  { database }: DatabaseFixture,
  scenario: Effect.Effect<A, E, SqlClient.SqlClient | Scope.Scope>,
) {
  return database().runPromise(Effect.scoped(Effect.andThen(setup, scenario)));
}

/** Choose where the first host stops. */
export type StopPoint =
  /** After the check began, before the site is served. */
  | "serve"
  /** After the intent was saved. */
  | "identify"
  /** After the page was opened, before its target is saved. */
  | "open"
  /** After the target was saved. */
  | "saved"
  /** After the first action. */
  | "first action"
  /** After the second action. */
  | "second action"
  /** After the picture was imported, before the report is. */
  | "between imports"
  /** At the last question about the report, before the check is settled. */
  | "settle";

/**
 * Model a host that stops at one point. None of its later calls reaches the browser, not even the
 * cleanup of its interrupted tool, because the process of a real host would be gone.
 */
export const stoppingHost = Effect.fn(function* createStoppingHost(point: StopPoint) {
  const reached = yield* Deferred.make<void>();

  let isStopped = false;

  let actions = 0;

  let questions = 0;

  /** Report the point and never answer. */
  const stop = Effect.suspend(
    /** Tell the test, then wait until the fiber is interrupted. */
    function stopForever() {
      isStopped = true;

      return Effect.andThen(Deferred.succeed(reached, undefined), Effect.never);
    },
  );

  /** Stop if this is the chosen point. */
  function stopAt(isHere: boolean) {
    return isHere ? stop : Effect.void;
  }

  /** Keep a stopped host away from the browser. */
  function guarded<A>(call: Effect.Effect<A, BrowserFailure>) {
    return Effect.suspend(
      /** Refuse the call if the host has stopped by now. */
      function reachBrowser() {
        if (isStopped) {
          return Effect.fail(
            new BrowserFailure({
              reason: "lost",
            }),
          );
        }

        return call;
      },
    );
  }

  /** Put the stop points around the calls of an adapter. */
  function wrap(adapter: BrowserAdapter): BrowserAdapter {
    return {
      capabilities: adapter.capabilities,
      captureNeeds: adapter.captureNeeds,

      identify: guarded(Effect.andThen(stopAt(point === "identify"), adapter.identify)),

      /** Stop once the page exists. */
      open: function openThenStop(operationId, address) {
        return guarded(
          Effect.tap(
            adapter.open(operationId, address),
            /** Stop with an open page. */
            function afterOpen() {
              return stopAt(point === "open");
            },
          ),
        );
      },

      /** Stop at the first reading of the state after the chosen step. */
      state: function stopThenReadState(target) {
        return guarded(
          Effect.suspend(
            /** Count the actions so far and stop at the chosen one. */
            function chooseStop() {
              const isHere =
                (point === "saved" && actions === 0) ||
                (point === "first action" && actions === 1) ||
                (point === "second action" && actions === 2);

              return Effect.andThen(stopAt(isHere), adapter.state(target));
            },
          ),
        );
      },

      /** Pass a reading through. */
      read: function readPage(target) {
        return guarded(adapter.read(target));
      },

      /** Count the actions that took effect. */
      act: function actAndCount(target, ref, step) {
        return guarded(
          Effect.tap(
            adapter.act(target, ref, step),
            /** Count one more action. */
            function countAction() {
              actions += 1;

              return Effect.void;
            },
          ),
        );
      },

      /** Pass a capture through. */
      capture: function capturePage(target) {
        return guarded(adapter.capture(target));
      },

      /** Pass a search through. */
      find: function findPage(intent) {
        return guarded(adapter.find(intent));
      },

      /** Pass a close through. */
      close: function closeOwnPage(target) {
        return guarded(adapter.close(target));
      },
    };
  }

  /** Each import asks three times: the fourth question opens the second, the sixth ends it. */
  const permit: ImportPermit = function permitUntilStop() {
    return Effect.suspend(
      /** Count one more question and stop at the chosen one. */
      function countQuestion() {
        questions += 1;

        const isHere =
          (point === "between imports" && questions === 4) ||
          (point === "settle" && questions === 6);

        return Effect.as(stopAt(isHere), true);
      },
    );
  };

  return {
    reached,
    wrap,
    permit,
    beforeServe: stopAt(point === "serve"),
  };
});

/**
 * Start a run and let its first host stop at the chosen point.
 * @param browser The browser that stays open when the host stops.
 * @param point Where the host stops.
 * @param check The check of the only stage.
 * @returns The browser with the tools of the stopped host.
 */
export function stopRun<Browser extends HostedBrowser>(
  browser: Browser,
  point: StopPoint,
  check: BrowserCheck,
) {
  /** Drive the run until the point is reached. */
  function* runUntilStop() {
    const stopping = yield* stoppingHost(point);

    const world = yield* openTools(browser, {
      wrap: stopping.wrap,
      permit: stopping.permit,
      beforeServe: stopping.beforeServe,
    });

    const { host } = browserHost(world.operations);

    yield* startHarness(host, browserPlan(check, plainName));

    // The winner interrupts the step, as the end of a process would.
    yield* Effect.raceFirst(Effect.asVoid(driveRun(host)), Deferred.await(stopping.reached));

    return world;
  }

  return Effect.gen(runUntilStop);
}

/** What a stopped host leaves behind. */
type StoppedHost = {
  /** Supply the browser, which still runs. */
  readonly browser: HostedBrowser;
};

/** Start another host over the browser of a stopped one, possibly under another identity. */
export const nextHost = Effect.fn(function* takeOver(
  world: StoppedHost,
  change: Partial<HostIdentity> = {},
) {
  /** Change only what the browser says about itself. */
  function wrap(adapter: BrowserAdapter): BrowserAdapter {
    return {
      ...adapter,

      identify: Effect.map(
        adapter.identify,
        /** Report the identity that the next host sees. */
        function applyChange(identity) {
          return {
            ...identity,
            ...change,
          };
        },
      ),
    };
  }

  const { operations } = yield* openTools(world.browser, {
    wrap,
  });

  return browserHost(operations);
});

/** End the lease of every check, so that another caller may take it over. */
export const endLease = Effect.gen(function* expireLease() {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`update tessera_browser_checks set lease_until = clock_timestamp() - interval '1 second'`;
});

/** Read JSON text without trusting its shape. */
export function parseJson(text: string): unknown {
  return JSON.parse(text);
}
