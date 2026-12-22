import { Effect, Layer, Context } from "effect";
import { beforeEach, expect, it, vi } from "vitest";

const db = {
  setConfig: vi.fn<
    (options: {
      /** Supply the connection URL for the DBOS system database. */
      systemDatabaseUrl: string;
      /** Application version used to match pending DBOS executions. */
      applicationVersion: string;
    }) => void
  >(),
  launch: vi.fn(
    /** Simulate successful DBOS startup without launching any services. */
    async function simulateDbosLaunch() {},
  ),
  shutdown: vi.fn(
    /** Simulate successful DBOS shutdown without stopping any services. */
    async function simulateDbosShutdown() {},
  ),

  /** Return the supplied workflow unchanged without running it. */
  registerWorkflow: (workflow: () => Promise<number>) => workflow,

  /** Return a starter that defers workflow execution until result retrieval. */
  startWorkflow: (workflow: () => Promise<number>) =>
    /** Provide access to workflow results and status without executing the workflow. */
    async function provideWorkflowAccess() {
      return {
        /** Run the workflow and pass its numeric output through the result mock. */
        getResult: async () => result(await workflow()),
        getStatus: status,
      };
    },

  /** Run the step and retry failures once unless the caller disables retries. */
  async runStep(
    step: () => Promise<number>,
    options: {
      /** Supply false to disable the default single retry. */
      retriesAllowed?: boolean;
    },
  ) {
    try {
      return await step();
    } catch (error) {
      if (options.retriesAllowed !== false) {
        return step();
      }

      throw error;
    }
  },
};

const result = vi.fn(
  /** Return the workflow's numeric output unchanged by default. */
  function preserveWorkflowOutput(value: number) {
    return value;
  },
);

const status = vi.fn<
  () => Promise<
    /** Receive a report describing the workflow's current state. */
    | {
        /** Receive the workflow status as text indicating success or another state. */
        status: string;
      }
    /** Receive no status report for the workflow. */
    | undefined
  >
>();

const query = vi.fn<
  () => Effect.Effect<
    readonly {
      /** Each query row supplies a number or a null value. */
      value:
        /** Receive a numeric value from the PostgreSQL query. */
        | number
        /** Receive a SQL null rather than a numeric value. */
        | null;
    }[],
    Error
  >
>();

const client = Context.Service<typeof query>("test/sql");

const sdk = {
  /** Return a fresh mock function for each SDK entry point lookup. */
  get create(): unknown {
    return vi.fn();
  },
};

vi.mock(
  "@opencode/sdk",
  /** Expose the test SDK as the OpenCode module export. */
  function supplyOpenCodeMock() {
    return {
      OpenCode: sdk,
    };
  },
);

vi.mock(
  "@dbos-inc/dbos-sdk",
  /** Substitute the workflow mock for the DBOS runtime. */
  function supplyDbosMock() {
    return {
      DBOS: db,
    };
  },
);

vi.mock(
  "@effect/sql-pg",
  /** Expose the mock PostgreSQL client and its query service layer. */
  function supplyPostgresMock() {
    return {
      PgClient: {
        PgClient: client,
        /** Provide the mock query as the PostgreSQL client service. */
        layer: () => Layer.succeed(client, query),
      },
    };
  },
);

/** Import the stack validation script to run its checks. */
const run = () => import("./check-stack.ts");

beforeEach(
  /** Reset modules and call histories, configure PostgreSQL, silence logs, and supply successful defaults. */
  function prepareStackTest() {
    vi.resetModules();

    vi.clearAllMocks();

    vi.stubEnv("POSTGRES_USER", "a:@/é");

    vi.stubEnv("POSTGRES_PASSWORD", "p#%/?契");

    vi.stubEnv("POSTGRES_DB", "db/one");

    vi.stubEnv("POSTGRES_PORT", "55432");

    vi.spyOn(console, "log").mockImplementation(
      /** Suppress console output while the spy records log calls. */
      function silenceConsoleOutput() {},
    );

    status.mockResolvedValue({
      status: "SUCCESS",
    });

    query.mockReturnValue(
      Effect.succeed([
        {
          value: 1,
        },
      ]),
    );
  },
);

/**
 * Read the first DBOS configuration even if the script configures it again.
 * @param calls DBOS configuration calls recorded in invocation order.
 * @returns The database and application identity used to launch the stack check.
 * @throws TypeError if the script skipped configuration.
 */
function firstConfiguration(calls: typeof db.setConfig.mock.calls) {
  const [first] = calls;
  if (!first) {
    throw new TypeError("The stack check did not configure DBOS.");
  }

  return first[0];
}

it(
  "round-trips credentials and reports success only after shutdown",
  /** The stack check preserves credentials and calls shutdown before reporting success. */
  async function verifyCredentialsAndShutdownOrder() {
    await run();

    const config = firstConfiguration(db.setConfig.mock.calls);

    const url = new URL(config.systemDatabaseUrl);

    expectDatabaseUrlRoundTrip(
      [
        url.hostname,
        url.port,
        decodeURIComponent(url.username),
        decodeURIComponent(url.password),
        decodeURIComponent(url.pathname),
      ],
      ["127.0.0.1", "55432", "a:@/é", "p#%/?契", "/db/one"],
    );

    expectSuccessPrefix(console.log, expect.stringMatching(/^Passed:/));

    expectShutdownBeforeLogging(db.shutdown, vi.mocked(console.log));
  },
);

/** The URL targets 127.0.0.1:55432 and preserves decoded credentials and the database path. */
function expectDatabaseUrlRoundTrip(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

/** The stack check logs a message beginning with the success prefix. */
function expectSuccessPrefix(observed: unknown, expected: unknown) {
  expect(observed).toHaveBeenCalledWith(expected);
}

/** The stack check calls DBOS shutdown before its first console log. */
function expectShutdownBeforeLogging(observed: unknown, expected: ReturnType<typeof vi.fn>) {
  expect(observed).toHaveBeenCalledBefore(expected);
}

/** The stack check must rejoin its original DBOS version unless the caller chose one. */
function expectStackVersion(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

it.each([
  [undefined, "9fbc5ea59573a5dee002075c1419f9c2"],
  ["", "9fbc5ea59573a5dee002075c1419f9c2"],
  ["deployment-v2", "deployment-v2"],
] as const)(
  "preserves the stack workflow version with DBOS__APPVERSION=%j",
  /** Run the real entry point and inspect the identity supplied to DBOS. */
  async function checkStackVersion(override, expected) {
    vi.stubEnv("DBOS__APPVERSION", override);

    await run();

    const config = firstConfiguration(db.setConfig.mock.calls);

    expectStackVersion(config.applicationVersion, expected);
  },
);

/** Pair each invalid port string with the PostgreSQL port setting. */
function pairInvalidPortSetting(port: string) {
  return ["POSTGRES_PORT", port] as const;
}

/** Exercise the rejected port values with their setting names. */
function invalidPortCases() {
  return ["0", "1.5", "65536", "invalid"].map(pairInvalidPortSetting);
}

it.each([["POSTGRES_USER", undefined], ["POSTGRES_PASSWORD", ""], ...invalidPortCases()] as const)(
  "rejects %s=%s before dispatch",
  /** The stack rejects missing usernames, empty passwords, or invalid ports before DBOS launch. */
  async function rejectInvalidDatabaseSettings(name, value) {
    vi.stubEnv(name, value);

    await expectConfigurationRejection(run(), name);

    expectNoDbosLaunch(db.launch, 0);
  },
);

/** The stack check throws for each invalid PostgreSQL setting. */
async function expectConfigurationRejection(observed: ReturnType<typeof run>, expected: string) {
  await expect(observed).rejects.toMatchObject({
    _tag: "ConfigError",
    cause: {
      message: expect.stringContaining(expected),
    },
  });
}

/** The stack check never launches DBOS with invalid settings. */
function expectNoDbosLaunch(observed: unknown, expected: number) {
  expect(observed).toHaveBeenCalledTimes(expected);
}

it(
  "rejects a missing SDK entry point",
  /** The stack check rejects an unavailable OpenCode creation function. */
  async function rejectMissingSdkEntryPoint() {
    vi.spyOn(sdk, "create", "get").mockReturnValue(undefined);

    await expectStackCheckFailure(run(), "OpenCode SDK failed to load");
  },
);

/**
 * Check the diagnostic returned when the stack probe fails.
 * @param observed - Pending stack check.
 * @param expected - Required error text.
 * @returns Resolves only if the rejection matches the expected failure.
 */
async function expectStackCheckFailure(observed: ReturnType<typeof run>, expected: string) {
  await expect(observed).rejects.toThrow(expected);
}

it(
  "does not retry a failed SQL step",
  /** The stack check propagates a connection reset without retrying the query. */
  async function propagateSqlFailureWithoutRetry() {
    query.mockReturnValueOnce(Effect.fail(new Error("connection reset")));

    await expectStackCheckFailure(run(), "connection reset");

    expectQueryAttempts(query, 1);

    expectSingleShutdownAttempt(db.shutdown, 1);

    /** A connection reset stops the check without retrying the SQL statement. */
    function expectQueryAttempts(observed: typeof query, expected: number) {
      expect(observed).toHaveBeenCalledTimes(expected);
    }
  },
);

/** Wrap each invalid row set in a separate test case. */
function invalidDatabaseRows() {
  const invalidRows = [
    [],
    [
      {
        value: null,
      },
    ],
    [
      {
        value: 2,
      },
    ],
  ];

  /** Wrap each invalid row set in a separate test case. */
  function prepareInvalidRowCase(rows: NonNullable<typeof invalidRows>[number]) {
    return {
      rows,
    };
  }

  return invalidRows.map(prepareInvalidRowCase);
}

it.each(invalidDatabaseRows())(
  "rejects invalid SQL rows $rows",

  /** The stack check rejects empty results and rows containing null or two. */
  async function rejectUnexpectedSqlRows({ rows }) {
    query.mockReturnValueOnce(Effect.succeed(rows));

    await expectStackCheckFailure(run(), "PostgreSQL returned an unexpected result");
  },
);

/** Configure mocks to simulate a selected workflow, tracing, startup, or shutdown failure. */
async function injectFailure(failure: string) {
  const { InMemorySpanExporter, SimpleSpanProcessor } = await import("@opentelemetry/sdk-trace");

  switch (failure) {
    case "result":
      result.mockReturnValueOnce(0);
      break;

    case "status":
      status.mockResolvedValueOnce({
        status: "ERROR",
      });
      break;

    case "absent":
      status.mockResolvedValueOnce(undefined);
      break;

    case "span":
      vi.spyOn(InMemorySpanExporter.prototype, "getFinishedSpans").mockReturnValue([]);
      break;

    case "flush":
      vi.spyOn(SimpleSpanProcessor.prototype, "forceFlush").mockRejectedValueOnce(
        new Error("flush"),
      );
      break;

    case "launch":
      db.launch.mockRejectedValueOnce(new Error("launch"));
      break;

    case "shutdown":
      db.shutdown.mockRejectedValueOnce(new Error("shutdown"));
      break;
  }
}

it.each(["result", "status", "absent", "span", "flush", "launch", "shutdown"])(
  "never prints success on %s failure",

  /** The stack check attempts shutdown and withholds success for each simulated failure. */
  async function suppressSuccessOnFailure(failure) {
    await injectFailure(failure);

    await expectInjectedFailureRejection(run(), Error);

    expectSingleShutdownAttempt(db.shutdown, 1);

    expectNoSuccessLog(console.log, expect.stringMatching(/^Passed:/));
  },
);

/** The stack check throws for every simulated failure. */
async function expectInjectedFailureRejection(
  observed: ReturnType<typeof run>,
  expected: ErrorConstructor,
) {
  await expect(observed).rejects.toThrow(expected);
}

/** The stack check attempts DBOS shutdown once, even when shutdown fails. */
function expectSingleShutdownAttempt(observed: unknown, expected: number) {
  expect(observed).toHaveBeenCalledTimes(expected);
}

/** The console receives no success message in any failure scenario. */
function expectNoSuccessLog(observed: unknown, expected: unknown) {
  expect(observed).not.toHaveBeenCalledWith(expected);
}
