import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Schema as S } from "effect";
import { TestClock } from "effect/testing";
import { builtin, external, script, startStage, type Stage } from "./tools.ts";

const contract = {
  id: "summary",
  version: "1",
  description: "Summarize",
  capability: "read",
  input: S.Struct({ text: S.String }),
  output: S.Struct({ length: S.Int }),
  timeoutMs: 100,
  cache: "pure" as const,
};
const input = '{"text":"abc"}';
const plan: Stage = {
  required: [],
  optional: ["summary"],
  calls: 5,
  timeoutMs: 1000,
  bytes: 1024,
  authorize: () => Effect.succeed(true),
};

it.effect("run mandatory scripts before exposing only the relevant optional tools", () =>
  Effect.gen(function* () {
    const log: string[] = [];
    const check = script(
      { ...contract, id: "verify", output: S.Struct({ passed: S.Boolean }) },
      ({ text }) =>
        Effect.sync(() => {
          log.push(text);
          return '{"passed":false}';
        }),
    );
    const summary = builtin(contract, ({ text }) => Effect.succeed({ length: text.length }));
    const unrelated = builtin({ ...contract, id: "edit" }, () => Effect.succeed({ length: 0 }));

    const stage = yield* startStage([[check, summary], [unrelated]], {
      ...plan,
      required: [{ id: "verify", input }],
      optional: ["summary", "verify"],
    });

    expect(log).toEqual(["abc"]);
    expect(stage.results).toEqual([{ id: "verify", output: { passed: false } }]);
    expect(stage.tools.map((tool) => tool.id)).toEqual(["summary"]);
    for (const id of ["verify", "edit", "missing"]) {
      expect((yield* Effect.flip(stage.invoke(id, input))).reason).toBe("Denied");
    }
  }),
);

it.effect("deny cached reads after revocation, including replay of an already built effect", () =>
  Effect.gen(function* () {
    let granted = true;
    let runs = 0;
    const tool = builtin(contract, () => Effect.sync(() => ({ length: ++runs })));
    const stage = yield* startStage([[tool]], {
      ...plan,
      authorize: () => Effect.sync(() => granted),
    });
    const read = stage.invoke("summary", input);

    const first = yield* read;
    expect(first).toEqual({ length: 1 });
    expect(yield* read).toEqual({ length: 1 });

    granted = false;
    expect((yield* Effect.flip(read)).reason).toBe("Denied");
    expect(runs).toBe(1);
  }),
);

it.effect("validate exact inputs, nested output and cumulative call limits", () =>
  Effect.gen(function* () {
    const tool = external(contract, async () => ({ length: "bad" }));
    const stage = yield* startStage([[tool]], { ...plan, calls: 2 });
    const malformed = stage.invoke("summary", '{"text":"ok","extra":true}');

    expect((yield* Effect.flip(malformed)).reason).toBe("Input");
    expect((yield* Effect.flip(stage.invoke("summary", input))).reason).toBe("Output");
    expect((yield* Effect.flip(stage.invoke("summary", input))).reason).toBe("Budget");
  }),
);

it.effect("interrupt external work on both deadline and caller cancellation", () =>
  Effect.gen(function* () {
    for (const cancel of [true, false]) {
      const started = yield* Deferred.make<void>();
      let aborted = false;
      const tool = external(
        contract,
        (_, signal) =>
          new Promise((resolve) => {
            signal.addEventListener("abort", () => {
              aborted = true;
              resolve({ length: 0 });
            });
            Effect.runSync(Deferred.succeed(started, undefined));
          }),
      );
      const stage = yield* startStage([[tool]], plan);
      const fiber = yield* stage.invoke("summary", input).pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(started);

      if (cancel) yield* Fiber.interrupt(fiber);
      else {
        yield* TestClock.adjust(100);
        expect((yield* Fiber.join(fiber)).reason).toBe("Deadline");
      }

      expect(aborted).toBe(true);
    }
  }),
);

it.effect("reject missing mandatory tools, duplicate bindings and oversized evidence", () =>
  Effect.gen(function* () {
    const tool = builtin(contract, () => Effect.succeed({ length: 1 }));
    const required = [{ id: "missing", input }];

    expect((yield* Effect.flip(startStage([[tool]], { ...plan, required }))).reason).toBe(
      "Missing",
    );
    expect((yield* Effect.flip(startStage([[tool], [tool]], plan))).reason).toBe("Duplicate");
    const stage = yield* startStage([[tool]], { ...plan, bytes: 4 });
    expect((yield* Effect.flip(stage.invoke("summary", "{}"))).reason).toBe("Input");
    expect((yield* Effect.flip(stage.invoke("summary", input))).reason).toBe("Budget");
  }),
);

it.effect("keep required observations fresh and refuse malformed script stdout", () =>
  Effect.gen(function* () {
    let runs = 0;
    const tool = script(contract, () => Effect.sync(() => JSON.stringify({ length: ++runs })));
    const call = { id: "summary", input };
    const required = [call, call];

    const stage = yield* startStage([[tool]], { ...plan, required });
    expect(stage.results.map((r) => r.output)).toEqual([{ length: 1 }, { length: 2 }]);

    const invalid = script(contract, () => Effect.succeed("not-json"));
    expect((yield* Effect.flip(startStage([[invalid]], { ...plan, required }))).reason).toBe(
      "Output",
    );
  }),
);

it.effect("deny results when authority changes during a call and never cache them", () =>
  Effect.gen(function* () {
    let allowed = true;
    let runs = 0;
    const tool = builtin(contract, () =>
      Effect.sync(() => {
        runs++;
        if (runs === 1) allowed = false;

        return { length: runs };
      }),
    );
    const stage = yield* startStage([[tool]], {
      ...plan,
      authorize: () => Effect.sync(() => allowed),
    });
    const read = stage.invoke("summary", input);

    expect((yield* Effect.flip(read)).reason).toBe("Denied");
    allowed = true;
    expect(yield* read).toEqual({ length: 2 });
  }),
);

it.effect("reject oversized script output even if JSON whitespace would disappear", () =>
  Effect.gen(function* () {
    const tool = script(contract, () => Effect.succeed(" ".repeat(1024) + '{"length":1}'));
    const stage = yield* startStage([[tool]], plan);

    expect((yield* Effect.flip(stage.invoke("summary", input))).reason).toBe("Budget");
  }),
);

it.effect("decode a fixed local script's actual JSON stdout", () =>
  Effect.gen(function* () {
    const command = promisify(execFile);
    const tool = script(contract, ({ text }) =>
      Effect.tryPromise(async (signal) => {
        const program = "console.log(JSON.stringify({length:process.argv[1].length}))";
        const { stdout } = await command(process.execPath, ["-e", program, "--", text], {
          signal,
          env: {},
          maxBuffer: 1024,
        });

        return stdout;
      }),
    );

    const stage = yield* startStage([[tool]], { ...plan, required: [{ id: "summary", input }] });
    expect(stage.results).toEqual([{ id: "summary", output: { length: 3 } }]);
  }),
);
