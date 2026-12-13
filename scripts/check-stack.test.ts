import { Effect, Layer, Context } from "effect";
import { beforeEach, expect, it, vi } from "vitest";

const db = {
  setConfig: vi.fn<(options: { systemDatabaseUrl: string }) => void>(),
  launch: vi.fn(async () => {}),
  shutdown: vi.fn(async () => {}),
  registerWorkflow: (workflow: () => Promise<number>) => workflow,
  startWorkflow: (workflow: () => Promise<number>) => async () => ({
    getResult: async () => result(await workflow()),
    getStatus: status,
  }),
  async runStep(step: () => Promise<number>, options: { retriesAllowed?: boolean }) {
    try {
      return await step();
    } catch (error) {
      if (options.retriesAllowed !== false) return step();
      throw error;
    }
  },
};
const result = vi.fn((value: number) => value);
const status = vi.fn<() => Promise<{ status: string } | undefined>>();
const query = vi.fn<() => Effect.Effect<readonly { value: number | null }[], Error>>();
const client = Context.Service<typeof query>("test/sql");

const sdk = {
  get create(): unknown {
    return vi.fn();
  },
};
vi.mock("@opencode/sdk", () => ({ OpenCode: sdk }));
vi.mock("@dbos-inc/dbos-sdk", () => ({ DBOS: db }));
vi.mock("@effect/sql-pg", () => ({
  PgClient: { PgClient: client, layer: () => Layer.succeed(client, query) },
}));

const run = () => import("./check-stack.ts");

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv("POSTGRES_USER", "a:@/é");
  vi.stubEnv("POSTGRES_PASSWORD", "p#%/?契");
  vi.stubEnv("POSTGRES_DB", "db/one");
  vi.stubEnv("POSTGRES_PORT", "55432");
  vi.spyOn(console, "log").mockImplementation(() => {});
  status.mockResolvedValue({ status: "SUCCESS" });
  query.mockReturnValue(Effect.succeed([{ value: 1 }]));
});

it("round-trips credentials and reports success only after shutdown", async () => {
  await run();

  const url = new URL(db.setConfig.mock.calls[0]![0].systemDatabaseUrl);

  expect([
    url.hostname,
    url.port,
    decodeURIComponent(url.username),
    decodeURIComponent(url.password),
    decodeURIComponent(url.pathname),
  ]).toEqual(["127.0.0.1", "55432", "a:@/é", "p#%/?契", "/db/one"]);

  expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/^Passed:/));
  expect(db.shutdown).toHaveBeenCalledBefore(vi.mocked(console.log));
});

it.each([
  ["POSTGRES_USER", undefined],
  ["POSTGRES_PASSWORD", ""],
  ...["0", "1.5", "65536", "invalid"].map((port) => ["POSTGRES_PORT", port] as const),
] as const)("rejects %s=%s before dispatch", async (name, value) => {
  vi.stubEnv(name, value);

  await expect(run()).rejects.toThrow();
  expect(db.launch).not.toHaveBeenCalled();
});

it("rejects a missing SDK entry point", async () => {
  vi.spyOn(sdk, "create", "get").mockReturnValue(undefined);

  await expect(run()).rejects.toThrow("OpenCode SDK failed to load");
});

it("does not retry a failed SQL step", async () => {
  query.mockReturnValueOnce(Effect.fail(new Error("connection reset")));

  await expect(run()).rejects.toThrow("connection reset");

  expect(query).toHaveBeenCalledTimes(1);
  expect(db.shutdown).toHaveBeenCalledOnce();
});

it.each([[], [{ value: null }], [{ value: 2 }]].map((rows) => ({ rows })))(
  "rejects invalid SQL rows $rows",
  async ({ rows }) => {
    query.mockReturnValueOnce(Effect.succeed(rows));

    await expect(run()).rejects.toThrow("PostgreSQL returned an unexpected result");
  },
);

async function injectFailure(failure: string) {
  const { InMemorySpanExporter, SimpleSpanProcessor } = await import("@opentelemetry/sdk-trace");

  switch (failure) {
    case "result":
      result.mockReturnValueOnce(0);
      break;

    case "status":
      status.mockResolvedValueOnce({ status: "ERROR" });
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
  async (failure) => {
    await injectFailure(failure);

    await expect(run()).rejects.toThrow();

    expect(db.shutdown).toHaveBeenCalledOnce();
    expect(console.log).not.toHaveBeenCalledWith(expect.stringMatching(/^Passed:/));
  },
);
