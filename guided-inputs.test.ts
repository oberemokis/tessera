// Section 5 of the D-08 design: how a guided run selects, saves and sends its inputs.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { crc32, deflateSync } from "node:zlib";
import { Context, Effect, Layer, Result, Schema as S } from "effect";
import { SqlClient } from "effect/sql";
import { beforeEach, expect, test } from "vitest";

import type { Blocked, Ticket } from "./core/guided.ts";
import type { InputType, ManifestEntry, Part } from "./core/input.ts";
import { actGuided, readGuided, startGuided, stepGuided, type GuidedHost } from "./guided.ts";
import {
  approverClient,
  completedSession,
  guidedInProgress,
  launch,
  operatorClient,
  repository,
} from "./guided-fixture.ts";
import { status } from "./local-views.ts";
import type { Layer as SettingsLayer } from "./orchestration/settings.ts";
import {
  createRegistry,
  type Executor,
  type Lifecycle,
  type Registration,
} from "./runtime/adapters.ts";
import { controlledRuntime } from "./runtime/controlled-fixture.ts";
import { configureModel } from "./runtime/loopback-fixture.ts";
import type { Options } from "./runtime/opencode.ts";
import { migrateOperations } from "./runtime/operations.ts";
import {
  Cancellation,
  Dispatch,
  Reconciliation,
  RuntimeFailure,
  type Media,
} from "./runtime/runtime.ts";
import { fixture, serviceOptions, type Scenario } from "./runtime/service-fixture.ts";
import { migrate } from "./state/migrations.ts";
import { setReader, storeArtifact } from "./state/postgres-artifacts.ts";
import { type DatabaseFixture, postgresSuite } from "./state/postgres-fixture.ts";
import { migrateGuided } from "./state/postgres-guided.ts";

/** The actor who starts every run. */
const actor = "ACTOR-owner";

/** Another actor, whose artifacts the starting actor reads only with a grant. */
const author = "ACTOR-author";

/** Keep an import for 30 days, as the product does. */
const retention = 2_592_000;

/** End a test whose run does not end. A complete run takes fewer steps. */
const stepLimit = 35;

/** Take every type and leave room for every input. */
const wideMedia: Media = {
  types: ["image/png", "image/jpeg", "application/pdf"],
  context: 200_000,
  output: 4_000,
};

/** Take pictures only. */
const pictureMedia: Media = {
  types: ["image/png", "image/jpeg"],
  context: 200_000,
  output: 4_000,
};

/** One stored input with the content that the tests compare. */
type Stored = {
  /** Supply the manifest entry that the launch freezes. */
  readonly entry: ManifestEntry;

  /** Keep the content that was stored. */
  readonly bytes: Uint8Array;
};

/** Describe what an inspection found, apart from the reference of the entry. */
type Facts = {
  /** Name the media type. */
  readonly type: InputType;

  /** Supply the content. */
  readonly bytes: Uint8Array;

  /** Count the pixels across a picture. */
  readonly width?: number;

  /** Count the pixels down a picture. */
  readonly height?: number;

  /** Count the pages of a document. */
  readonly pages?: number;
};

/** Frame one PNG chunk with its length, name and CRC. */
function pngChunk(name: string, data: Uint8Array) {
  const body = Buffer.concat([Buffer.from(name), data]);

  const frame = Buffer.alloc(body.length + 8);

  frame.writeUInt32BE(data.length, 0);

  body.copy(frame, 4);

  frame.writeUInt32BE(crc32(body), body.length + 4);

  return frame;
}

/** Describe a one-pixel gray PNG, or a picture that declares another size for the estimate. */
function png(side = 1): Facts {
  const header = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0]);

  const bytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(Buffer.from([0, 0]))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);

  return {
    type: "image/png",
    bytes,
    width: side,
    height: side,
  };
}

/** Describe a baseline JPEG with one gray pixel. */
function jpeg(): Facts {
  // Each Huffman table holds one code of one bit, for the symbol 0.
  const table = [1, ...Array<number>(15).fill(0), 0];

  const bytes = Buffer.from([
    ...[0xff, 0xd8],
    ...[0xff, 0xdb, 0, 67, 0, ...Array<number>(64).fill(1)],
    ...[0xff, 0xc0, 0, 11, 8, 0, 1, 0, 1, 1, 1, 0x11, 0],
    ...[0xff, 0xc4, 0, 20, 0x00, ...table],
    ...[0xff, 0xc4, 0, 20, 0x10, ...table],
    ...[0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0],
    ...[0x3f, 0xff, 0xd9],
  ]);

  return {
    type: "image/jpeg",
    bytes,
    width: 1,
    height: 1,
  };
}

/** Describe a PDF with one empty page. */
function pdf(): Facts {
  const bytes = Buffer.from(
    [
      "%PDF-1.7",
      "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
      "2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj",
      "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] >> endobj",
      "trailer << /Root 1 0 R >>",
      "startxref",
      "9",
      "%%EOF",
      "",
    ].join("\n"),
  );

  return {
    type: "application/pdf",
    bytes,
    pages: 1,
  };
}

/** Name the content of a manifest entry and its media type. */
function sentPart({ entry }: Stored) {
  return {
    digest: entry.digest,
    type: entry.type,
  };
}

/** Name an input that is left out or missing, with its reason. */
function refusal({ entry }: Stored, reason: "UnsupportedType" | "Budget" | "Unavailable") {
  return {
    digest: entry.digest,
    reason,
  };
}

/** Read the manifest entry of one stored input. */
function manifestEntry({ entry }: Stored) {
  return entry;
}

/** List the entries in the order of the stored inputs. */
function manifestOf(inputs: readonly Stored[]) {
  return inputs.map(manifestEntry);
}

/** Prefer the controlled adapter over OpenCode, which every run uses by default. */
const controlledPreference: SettingsLayer = {
  kind: "run",
  file: "adapter.jsonc",
  config: {
    version: 1,
    runtime: {
      adapter: "controlled",
    },
  },
};

/** Propose a run with these inputs, and without the key when there are none. */
function proposalWith({ base, preferences }: Place, inputs: readonly Stored[]) {
  const proposal = launch(base, 2, ...preferences);

  if (inputs.length === 0) {
    return proposal;
  }

  return {
    ...proposal,
    inputs: manifestOf(inputs),
  };
}

/** Read a field that a record may not have. */
function field(record: object, key: string): unknown {
  return Reflect.get(record, key);
}

/** A workspace and the commit that its run starts from. */
type Place = {
  /** Supply the service options, which name the directory. */
  readonly options: Options;

  /** Name the commit. */
  readonly base: string;

  /** List the settings that choose the adapter. The list is empty for OpenCode. */
  readonly preferences: readonly SettingsLayer[];
};

/** Commit the workspace first, because a host registers only an existing repository. */
function commitWorkspace(options: Options, ...preferences: SettingsLayer[]): Place {
  return {
    options,
    base: repository(options.directory, "approved"),
    preferences,
  };
}

/** Bind artifact and run operations to the database of the current test. */
function inputRuns({ database }: DatabaseFixture) {
  /** Store the content under its owner and describe it as a manifest entry. */
  async function store(facts: Facts, required: boolean, ownerId = actor): Promise<Stored> {
    const { bytes, ...found } = facts;

    const principal = {
      projectId: "PROJECT-a",
      actorId: ownerId,
    };

    const reference = await database().runPromise(storeArtifact(principal, bytes, retention));

    return {
      entry: {
        ...reference,
        ...found,
        required,
        size: bytes.byteLength,
      },
      bytes,
    };
  }

  /** Grant or end the right of the starting actor to read an artifact of another actor. */
  function grant({ entry }: Stored, allow: boolean) {
    const principal = {
      projectId: "PROJECT-a",
      actorId: entry.ownerId,
    };

    return database().runPromise(setReader(principal, entry.digest, actor, allow));
  }

  /** Store the content under another actor and let the starting actor read it. */
  async function shared(facts: Facts, required: boolean) {
    const stored = await store(facts, required, author);

    await grant(stored, true);

    return stored;
  }

  /** Read the committed run. */
  function read(host: GuidedHost, ticket: Ticket) {
    return database().runPromise(readGuided(host, ticket));
  }

  /** Advance the run by one step. */
  function step(host: GuidedHost, ticket: Ticket) {
    return database().runPromise(stepGuided(host, ticket));
  }

  /** Request cancellation at the current cursor. */
  function cancel(host: GuidedHost, ticket: Ticket) {
    return database().runPromise(actGuided(host, ticket, "cancel"));
  }

  /** Start and approve a run, then allocate and attach until the next step is the first send. */
  async function prepare(place: Place, host: GuidedHost, inputs: readonly Stored[]) {
    const first = await database().runPromise(startGuided(host, proposalWith(place, inputs)));

    const approver = await approverClient(place.options);

    const ready = await database().runPromise(actGuided(approver, first.ticket, "approve"));

    const open = await step(host, ready.ticket);

    const send = await step(host, open);

    return {
      send,
    };
  }

  /** Step until the run ends, waiting for the session outcome before each observation. */
  async function settle(host: GuidedHost, ticket: Ticket) {
    let run = await read(host, ticket);

    for (let count = 0; count < stepLimit; count++) {
      if (!guidedInProgress(run)) {
        break;
      }

      if (run.progress._tag === "observe") {
        await database().runPromise(completedSession(host, run));
      }

      await step(host, run.ticket);

      run = await read(host, ticket);
    }

    return run;
  }

  /** List the reasons of the denied actions in the order of the audit. */
  function denials() {
    /** Read the audit of the current test database. */
    const query = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      return yield* sql`select event, reason from tessera_audit where result='denied' order by id`;
    });

    return database().runPromise(query);
  }

  /** Replace the content of one artifact and keep its digest, past the integrity constraint. */
  function corrupt({ entry }: Stored) {
    /** Drop the constraint of the test database before the change. */
    const change = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`alter table tessera_artifacts drop constraint artifact_integrity`;

      yield* sql`update tessera_artifacts set content=${Buffer.from("replaced")}
       where digest=${entry.digest}`;
    });

    return database().runPromise(change);
  }

  return {
    database,
    store,
    shared,
    grant,
    read,
    step,
    cancel,
    prepare,
    settle,
    denials,
    corrupt,
  };
}

/** Operations that every case of this file shares. */
type Runs = ReturnType<typeof inputRuns>;

/** Replace the executors of a host and keep everything else. */
function withExecutor(host: GuidedHost, executor: Registration<Executor>): GuidedHost {
  return {
    ...host,
    executors: Result.getOrThrow(createRegistry([executor])),
  };
}

/** Own an isolated workspace for the controlled adapter, which needs no service. */
async function withWorkspace(run: (options: Options) => Promise<void>) {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), "tessera-inputs-")));

  try {
    const directory = join(temporary, "workspace");

    mkdirSync(directory);

    writeFileSync(join(directory, "opencode.jsonc"), "{}");

    await run(serviceOptions("http://127.0.0.1:9", directory, {}, fetch));
  } finally {
    rmSync(temporary, {
      recursive: true,
      force: true,
    });
  }
}

/** The part of the fixture configuration that the declared model keeps. */
const fixtureProvider = S.Struct({
  /** Hold the only provider of the fixture. */
  providers: S.Struct({
    /** Describe the loopback provider. */
    probe: S.Struct({
      /** Name the variable with the synthetic key. */
      env: S.Array(S.String),

      /** Name the provider package. */
      package: S.String,

      /** Hold the address of the loopback endpoint. */
      settings: S.Struct({
        /** Give the address that was bound for this service. */
        baseURL: S.String,
      }),
    }),
  }),
});

/** Declare that the fixture model takes pictures and documents. */
function mediaSetup(home: string, directory: string, model: object) {
  const { providers } = S.decodeUnknownSync(fixtureProvider)(model);

  return configureModel(home, directory, {
    model: "probe/fixture",
    providers: {
      probe: {
        ...providers.probe,
        models: {
          fixture: {
            modelID: "fixture",
            capabilities: {
              tools: true,
              input: ["text", "image", "pdf"],
              output: ["text"],
            },
            limit: {
              context: 200_000,
              output: 4_000,
            },
          },
        },
      },
    },
  });
}

/** Answer every model request with plain text and keep its body. */
function modelRecorder() {
  const bodies: string[] = [];

  /** Keep the body and call no tool. */
  function respond(body: string) {
    bodies.push(body);

    return undefined;
  }

  const scenario: Scenario = {
    setup: mediaSetup,
    respond,
  };

  /** Join the bodies that have arrived so far. */
  function received() {
    return bodies.join("\n");
  }

  return {
    scenario,
    received,
  };
}

/** What one row of the contract observed after its run ended. */
type Delivered = {
  /** Name the final phase. */
  readonly phase: string;

  /** Count the prompts that reached the runtime. */
  readonly prompts: number;

  /** List the inputs that the runtime got, in the order in which it got them. */
  readonly received: readonly string[];

  /** Supply the selection that the status reports. */
  readonly inputs: unknown;
};

/** The three inputs of the contract: a required PNG, an optional PDF and an optional JPEG. */
async function contractInputs({ store }: Runs) {
  return {
    picture: await store(png(), true),
    document: await store(pdf(), false),
    photo: await store(jpeg(), false),
  };
}

/** Receive the inputs of the contract. */
type ContractInputs = Awaited<ReturnType<typeof contractInputs>>;

/** List the inputs whose exact content the model got, in the order of the request. */
function orderInRequest(received: string, inputs: readonly Stored[]) {
  /** Find the first position of the stored content in the requests. */
  function positionOf({ bytes }: Stored) {
    return received.indexOf(Buffer.from(bytes).toString("base64"));
  }

  /** The requests carry exactly the stored content. */
  function reachedModel(input: Stored) {
    return positionOf(input) !== -1;
  }

  /** Put the content that the request names first in front. */
  function byPosition(left: Stored, right: Stored) {
    return positionOf(left) - positionOf(right);
  }

  return inputs.filter(reachedModel).toSorted(byPosition).map(manifestDigest);
}

/** Run the contract on a real service whose model takes every type. */
async function deliverByOpenCode(runs: Runs, inputs: ContractInputs) {
  const model = modelRecorder();

  const observed: Delivered[] = [];

  await fixture(
    /** Drive one run to its end and read what the model got. */
    async function runContract(service) {
      const place = commitWorkspace(service.options);

      const host = await operatorClient(service.options);

      const all = [inputs.picture, inputs.document, inputs.photo];

      const { send } = await runs.prepare(place, host, all);

      const run = await runs.settle(host, send);

      observed.push({
        phase: run.progress._tag,
        prompts: service.prompts(),
        received: orderInRequest(model.received(), all),
        inputs: field(status(run), "inputs"),
      });
    },
    model.scenario,
  );

  return observed[0];
}

/** Name the content of one stored input. */
function manifestDigest({ entry }: Stored) {
  return entry.digest;
}

/** Run the contract on the controlled adapter whose model takes no documents. */
async function deliverByControlled(runs: Runs, inputs: ContractInputs) {
  const observed: Delivered[] = [];

  await withWorkspace(
    /** Drive one run to its end and read the ledger of the adapter. */
    async function runContract(options) {
      const place = commitWorkspace(options, controlledPreference);

      const controlled = controlledRuntime();

      const host = withExecutor(
        await operatorClient(options),
        controlled.executor({
          media: pictureMedia,
        }),
      );

      const all = [inputs.picture, inputs.document, inputs.photo];

      const { send } = await runs.prepare(place, host, all);

      const run = await runs.settle(host, send);

      observed.push({
        phase: run.progress._tag,
        prompts: controlled.prompts(),
        received: controlled.inputs().flat().map(partDigest),
        inputs: field(status(run), "inputs"),
      });
    },
  );

  return observed[0];
}

/** Name the content of one submitted part. */
function partDigest({ digest }: Part) {
  return digest;
}

/** Expect the OpenCode row: all three inputs are sent with one prompt. */
function expectAllSent(
  observed: Delivered | undefined,
  { picture, document, photo }: ContractInputs,
) {
  const all = [picture, document, photo];

  expect(observed).toEqual({
    phase: "succeeded",
    prompts: 1,
    received: all.map(manifestDigest),
    inputs: {
      sent: all.map(sentPart),
      omitted: [],
      missing: [],
    },
  });
}

/** Expect the controlled row: the document is named as omitted and the pictures are sent. */
function expectDocumentOmitted(
  observed: Delivered | undefined,
  { picture, document, photo }: ContractInputs,
) {
  const pictures = [picture, photo];

  expect(observed).toEqual({
    phase: "succeeded",
    prompts: 1,
    received: pictures.map(manifestDigest),
    inputs: {
      sent: pictures.map(sentPart),
      omitted: [refusal(document, "UnsupportedType")],
      missing: [],
    },
  });
}

/** One contract for two adapters. */
function verifyDeliveryContract(runs: Runs) {
  const rows = [
    {
      route: "OpenCode with a model for all types",
      deliver: deliverByOpenCode,
      expectDelivered: expectAllSent,
    },
    {
      route: "a controlled adapter without PDF",
      deliver: deliverByControlled,
      expectDelivered: expectDocumentOmitted,
    },
  ];

  test.for(rows)(
    "$route sends what it takes with one prompt",
    {
      timeout: 90_000,
    },
    /** Store the inputs, run the row and compare what it observed. */
    async function deliversInputs({ deliver, expectDelivered }) {
      const inputs = await contractInputs(runs);

      const observed = await deliver(runs, inputs);

      expectDelivered(observed, inputs);
    },
  );
}

/** Receive the dispatch service of one bound adapter. */
type DispatchService = typeof Dispatch.Service;

/** Let a case act inside the dispatch service of an adapter. */
type DispatchChange = (dispatch: DispatchService) => DispatchService;

/** Let a case replace services of an adapter. */
type LifecycleChange = (services: Context.Context<Lifecycle>) => Context.Context<Lifecycle>;

/** Keep the registration of an adapter and change only its dispatch service. */
function withDispatch(executor: Registration<Executor>, change: DispatchChange) {
  /** Put the changed dispatch service beside the other services. */
  function replaceDispatch(services: Context.Context<Lifecycle>) {
    return Context.add(services, Dispatch, change(Context.get(services, Dispatch)));
  }

  return withLifecycle(executor, replaceDispatch);
}

/** Keep the registration of an adapter and change the services that it binds. */
function withLifecycle(
  executor: Registration<Executor>,
  change: LifecycleChange,
): Registration<Executor> {
  /** Build the services of the adapter, then change them. */
  function bind(...step: Parameters<Executor["bind"]>) {
    const built = Layer.build(executor.implementation.bind(...step));

    return Layer.effectContext(Effect.map(built, change));
  }

  return {
    ...executor,
    implementation: {
      bind,
    },
  };
}

/** Run the work of a case after the selection and before the claim of a submission. */
function beforeSubmit(work: () => Promise<unknown>): DispatchChange {
  /** Wrap the submission of this dispatch service. */
  function change(dispatch: DispatchService): DispatchService {
    /** Do the work, then submit as the adapter does. */
    function submit(submission: Parameters<DispatchService["submit"]>[0]) {
      /** Submit after the work has finished. */
      function submitAfterwards() {
        return dispatch.submit(submission);
      }

      return Effect.flatMap(Effect.promise(work), submitAfterwards);
    }

    return {
      ...dispatch,
      submit,
    };
  }

  return change;
}

/** Answer the first question about the media in another way and every later one as before. */
function answeringOnce(first: Effect.Effect<Media | undefined, RuntimeFailure>): DispatchChange {
  let pending = true;

  /** Wrap the media method of this dispatch service. */
  function change(dispatch: DispatchService): DispatchService {
    const later = dispatch.media;

    assert(later);

    const answer: NonNullable<DispatchService["media"]> =
      /** Give the prepared answer once. */
      function media(target) {
        if (!pending) {
          return later(target);
        }

        pending = false;

        return first;
      };

    return {
      ...dispatch,
      media: answer,
    };
  }

  return change;
}

/** Keep every submission that reaches the adapter. */
function recording(submissions: object[]): DispatchChange {
  /** Wrap the submission of this dispatch service. */
  function change(dispatch: DispatchService): DispatchService {
    /** Keep the value as the host passed it. */
    function submit(submission: Parameters<DispatchService["submit"]>[0]) {
      submissions.push(submission);

      return dispatch.submit(submission);
    }

    return {
      ...dispatch,
      submit,
    };
  }

  return change;
}

/** One controlled run whose next step is the first send. */
type Controlled = {
  /** Read the ledger of the adapter. */
  readonly runtime: ReturnType<typeof controlledRuntime>;

  /** Supply the host without an executor of the case. */
  readonly operator: GuidedHost;

  /** Supply the host that the run started with. */
  readonly host: GuidedHost;

  /** Supply the registration of that host. */
  readonly executor: Registration<Executor>;

  /** Supply the ticket of the first send step. */
  readonly send: Ticket;
};

/** Prepare one run on the controlled adapter and hand it to the case. */
async function controlledRun(
  runs: Runs,
  route: Parameters<ReturnType<typeof controlledRuntime>["executor"]>[0],
  inputs: readonly Stored[],
  run: (controlled: Controlled) => Promise<void>,
) {
  await withWorkspace(
    /** Own the workspace for the whole case. */
    async function prepareRun(options) {
      const place = commitWorkspace(options, controlledPreference);

      const runtime = controlledRuntime();

      const executor = runtime.executor(route);

      const operator = await operatorClient(options);

      const host = withExecutor(operator, executor);

      const { send } = await runs.prepare(place, host, inputs);

      await run({
        runtime,
        operator,
        host,
        executor,
        send,
      });
    },
  );
}

/** Collect what a case compares after a step. */
async function snapshot(runs: Runs, { runtime, host, send }: Controlled) {
  const run = await runs.read(host, send);

  return {
    ticket: run.ticket,
    phase: run.progress._tag,
    saved: field(run.progress, "delivery"),
    inputs: field(status(run), "inputs"),
    prompts: runtime.prompts(),
    submitted: runtime.inputs(),
  };
}

/** Receive what a case compares after a step. */
type Snapshot = Awaited<ReturnType<typeof snapshot>>;

/** Expect a saved selection that the status repeats, and no prompt. */
function expectSelectionOnly(observed: Snapshot, delivery: object) {
  expect(observed).toMatchObject({
    phase: "send",
    prompts: 0,
    submitted: [],
  });

  expect(observed.saved).toEqual(delivery);

  expect(observed.inputs).toEqual(delivery);
}

/** Expect one prompt with exactly these inputs. */
function expectOnePrompt(observed: Snapshot, sent: readonly Stored[]) {
  expect(observed).toMatchObject({
    phase: "observe",
    prompts: 1,
  });

  expect(observed.submitted).toEqual([sent.map(sentPart)]);
}

/** Expect a step that is refused for this reason. */
async function expectBlocked(attempt: Promise<unknown>, reason: Blocked["reason"]) {
  await expect(attempt).rejects.toMatchObject({
    reason,
  });
}

/** Expect a refused step whose error tells nothing about the input. */
async function expectQuietRefusal(attempt: Promise<unknown>, { entry }: Stored) {
  /** The error in full, with its causes, names neither the content nor its type. */
  function hidesInput(cause: unknown) {
    const report = inspect(cause, {
      depth: 10,
    });

    return !report.includes(entry.digest) && !report.includes(entry.type);
  }

  await expect(attempt).rejects.toSatisfy(hidesInput);
}

/** Expect a step that is refused, whatever the reason is. */
async function expectRefused(attempt: Promise<unknown>) {
  await expect(attempt).rejects.toBeDefined();
}

/** Expect that nothing was saved or sent and that the cursor did not move. */
function expectUntouched(observed: Snapshot, send: Ticket) {
  expect(observed).toMatchObject({
    phase: "send",
    ticket: send,
    prompts: 0,
  });

  expect(observed.saved).toBeUndefined();
}

/** Expect the whole operation to be unspent: the same record, phase and cursor, and no prompt. */
function expectUnspent(observed: Snapshot, before: Snapshot) {
  expect(observed).toEqual(before);
}

/** Expect a cancelled run without any prompt. */
function expectCancelled(phase: string, prompts: number) {
  expect({
    phase,
    prompts,
  }).toEqual({
    phase: "cancelled",
    prompts: 0,
  });
}

/** Store three required inputs: a document, a large picture and a photo of another actor. */
async function requiredInputs({ store, shared }: Runs) {
  return {
    document: await store(pdf(), true),
    large: await store(png(2000), true),
    foreign: await shared(jpeg(), true),
  };
}

/** Required inputs that cannot be sent block the run, and the same ones pass otherwise. */
function verifyRequiredInputs(runs: Runs) {
  test(
    "blocks a required input that the route, the budget or the read right rules out",
    /** Block the run, keep the operation unspent and cancel it. */
    async function blocksRequired() {
      const { document, large, foreign } = await requiredInputs(runs);

      const narrow = {
        media: {
          ...pictureMedia,
          context: 4_000,
          output: 1_000,
        },
      };

      await controlledRun(
        runs,
        narrow,
        [document, large, foreign],
        /** End the read right, then step past the selection. */
        async function stepBlocked(controlled) {
          const { host, send } = controlled;

          await runs.grant(foreign, false);

          const saved = await runs.step(host, send);

          const before = await snapshot(runs, controlled);

          expectSelectionOnly(before, {
            sent: [],
            omitted: [],
            missing: [
              refusal(document, "UnsupportedType"),
              refusal(large, "Budget"),
              refusal(foreign, "Unavailable"),
            ],
          });

          await expectBlocked(runs.step(host, saved), "Evidence");

          await expectBlocked(runs.step(host, saved), "Evidence");

          expectUnspent(await snapshot(runs, controlled), before);

          await runs.cancel(host, saved);

          const cancelled = await runs.read(host, send);

          expectCancelled(cancelled.progress._tag, controlled.runtime.prompts());
        },
      );
    },
    60_000,
  );

  test(
    "sends the same three required inputs when the route and the read right allow them",
    /** The accepted neighbour of the blocked run. */
    async function sendsRequired() {
      const { document, large, foreign } = await requiredInputs(runs);

      const all = [document, large, foreign];

      await controlledRun(
        runs,
        {
          media: wideMedia,
        },
        all,
        /** Save the selection, then send it. */
        async function stepAllowed(controlled) {
          const saved = await runs.step(controlled.host, controlled.send);

          await runs.step(controlled.host, saved);

          expectOnePrompt(await snapshot(runs, controlled), all);
        },
      );
    },
    60_000,
  );
}

/** The selection is saved before it is sent. */
function verifyStepOrder(runs: Runs) {
  test(
    "saves the selection in one step and sends exactly it in the next one",
    /** Compare the run after each of the two steps. */
    async function sendsSaved() {
      const picture = await runs.store(png(), true);

      const photo = await runs.store(jpeg(), false);

      const delivery = {
        sent: [sentPart(picture), sentPart(photo)],
        omitted: [],
        missing: [],
      };

      await controlledRun(
        runs,
        {
          media: wideMedia,
        },
        [picture, photo],
        /** Take the two send steps one after the other. */
        async function stepTwice(controlled) {
          const saved = await runs.step(controlled.host, controlled.send);

          expectSelectionOnly(await snapshot(runs, controlled), delivery);

          await runs.step(controlled.host, saved);

          const sent = await snapshot(runs, controlled);

          expectOnePrompt(sent, [picture, photo]);

          expectDelivery(sent, delivery);
        },
      );
    },
    60_000,
  );

  test(
    "saves a selection that changed between the steps and sends nothing in that step",
    /** Change the route and step twice more. */
    async function savesAgain() {
      const picture = await runs.store(png(), true);

      const photo = await runs.store(jpeg(), false);

      await controlledRun(
        runs,
        {
          media: wideMedia,
        },
        [picture, photo],
        /** Narrow the route after the first send step. */
        async function stepWithNarrowerRoute(controlled) {
          const { runtime, operator, host, send } = controlled;

          const narrower = runtime.executor({
            media: {
              ...wideMedia,
              types: ["image/png"],
            },
          });

          const changed = withExecutor(operator, narrower);

          const first = await runs.step(host, send);

          const second = await runs.step(changed, first);

          expectSelectionOnly(await snapshot(runs, controlled), {
            sent: [sentPart(picture)],
            omitted: [refusal(photo, "UnsupportedType")],
            missing: [],
          });

          await runs.step(changed, second);

          expectOnePrompt(await snapshot(runs, controlled), [picture]);
        },
      );
    },
    60_000,
  );
}

/** Expect the record of the run and the status to keep this selection. */
function expectDelivery(observed: Snapshot, delivery: object) {
  expect(observed.saved).toEqual(delivery);

  expect(observed.inputs).toEqual(delivery);
}

/** Expect one refused claim whose audit row names only the lost access. */
function expectAccessRefusal(observed: readonly unknown[]) {
  expect(observed).toEqual([
    {
      event: expect.any(String),
      reason: "access",
    },
  ]);
}

/** The claim proves the right to read again. */
function verifyClaimRight(runs: Runs) {
  test(
    "refuses the claim when the read right ends after the selection",
    /** Refuse one claim and send after the right has returned. */
    async function refusesClaim() {
      const foreign = await runs.shared(png(), true);

      await controlledRun(
        runs,
        {
          media: wideMedia,
        },
        [foreign],
        /** End the right inside the submission, then give it back. */
        async function stepAroundRevocation(controlled) {
          const { operator, host, executor, send } = controlled;

          const revoking = withExecutor(
            operator,
            withDispatch(
              executor,
              beforeSubmit(
                /** End the right of the starting actor. */
                function revoke() {
                  return runs.grant(foreign, false);
                },
              ),
            ),
          );

          const saved = await runs.step(host, send);

          await expectQuietRefusal(runs.step(revoking, saved), foreign);

          const refused = await snapshot(runs, controlled);

          expectSelectionOnly(refused, {
            sent: [sentPart(foreign)],
            omitted: [],
            missing: [],
          });

          expectAccessRefusal(await runs.denials());

          await runs.grant(foreign, true);

          await runs.step(host, refused.ticket);

          expectOnePrompt(await snapshot(runs, controlled), [foreign]);
        },
      );
    },
    60_000,
  );
}

/** Content that lost its digest is never sent. */
function verifyDamagedContent(runs: Runs) {
  test(
    "counts content without its digest as unavailable",
    /** Damage one of two selected inputs. */
    async function omitsDamaged() {
      const picture = await runs.store(png(), true);

      const document = await runs.store(pdf(), false);

      await controlledRun(
        runs,
        {
          media: wideMedia,
        },
        [picture, document],
        /** Damage the document after it was selected. */
        async function stepOverDamage(controlled) {
          const { host, send } = controlled;

          const first = await runs.step(host, send);

          await runs.corrupt(document);

          const second = await runs.step(host, first);

          expectSelectionOnly(await snapshot(runs, controlled), {
            sent: [sentPart(picture)],
            omitted: [refusal(document, "Unavailable")],
            missing: [],
          });

          await runs.step(host, second);

          expectOnePrompt(await snapshot(runs, controlled), [picture]);
        },
      );
    },
    60_000,
  );
}

/** An adapter without media takes no inputs. */
function verifyAdapterWithoutMedia(runs: Runs) {
  test(
    "sends the text and names every optional input on an adapter without media",
    /** Run with two optional inputs. */
    async function omitsEverything() {
      const picture = await runs.store(png(), false);

      const document = await runs.store(pdf(), false);

      await controlledRun(
        runs,
        {},
        [picture, document],
        /** Save the omissions, then send the text. */
        async function stepWithoutMedia(controlled) {
          const saved = await runs.step(controlled.host, controlled.send);

          const delivery = {
            sent: [],
            omitted: [refusal(picture, "UnsupportedType"), refusal(document, "UnsupportedType")],
            missing: [],
          };

          expectSelectionOnly(await snapshot(runs, controlled), delivery);

          await runs.step(controlled.host, saved);

          const sent = await snapshot(runs, controlled);

          expectOnePrompt(sent, []);

          expectDelivery(sent, delivery);
        },
      );
    },
    60_000,
  );

  test(
    "blocks a required input on an adapter without media",
    /** Run with one required input. */
    async function blocksWithoutMedia() {
      const picture = await runs.store(png(), true);

      await controlledRun(
        runs,
        {},
        [picture],
        /** Save the missing input, then try to send. */
        async function stepRequired(controlled) {
          const saved = await runs.step(controlled.host, controlled.send);

          const before = await snapshot(runs, controlled);

          expectSelectionOnly(before, {
            sent: [],
            omitted: [],
            missing: [refusal(picture, "UnsupportedType")],
          });

          await expectBlocked(runs.step(controlled.host, saved), "Evidence");

          expectUnspent(await snapshot(runs, controlled), before);
        },
      );
    },
    60_000,
  );
}

/** Expect the refusal of a host that cannot tell what the model takes. */
function expectUncertain(attempt: Promise<unknown>) {
  return expectBlocked(attempt, "Uncertain");
}

/** A question about the media without an answer saves nothing. */
function verifyUnansweredMedia(runs: Runs) {
  const rows = [
    {
      answer: "undefined",
      first: Effect.succeed(undefined),
      expectFirstStep: expectUncertain,
    },
    {
      answer: "a failure",
      first: Effect.fail(
        new RuntimeFailure({
          reason: "UnknownOutcome",
        }),
      ),
      expectFirstStep: expectRefused,
    },
  ];

  test.for(rows)(
    "saves nothing when media answers $answer once and goes on in the next step",
    {
      timeout: 60_000,
    },
    /** Take one step without an answer and two with it. */
    async function survivesSilence({ first, expectFirstStep }) {
      const picture = await runs.store(png(), true);

      await controlledRun(
        runs,
        {
          media: wideMedia,
        },
        [picture],
        /** Ask an adapter that answers badly once. */
        async function stepThroughSilence(controlled) {
          const { operator, executor, send } = controlled;

          const host = withExecutor(operator, withDispatch(executor, answeringOnce(first)));

          await expectFirstStep(runs.step(host, send));

          expectUntouched(await snapshot(runs, controlled), send);

          const saved = await runs.step(host, send);

          expectSelectionOnly(await snapshot(runs, controlled), {
            sent: [sentPart(picture)],
            omitted: [],
            missing: [],
          });

          await runs.step(host, saved);

          expectOnePrompt(await snapshot(runs, controlled), [picture]);
        },
      );
    },
  );
}

/** Read the inputs that a question about submitted work names. */
function namedInputs(work: object) {
  return field(work, "inputs");
}

/** Report work that still runs and keep what every question about it named. */
function runningWork() {
  const reconciled: unknown[] = [];

  const cancelled: unknown[] = [];

  /** Keep the question and report a running session. */
  function reconcile(work: object) {
    reconciled.push(namedInputs(work));

    return Effect.succeed({
      state: "running",
    } as const);
  }

  /** Keep the request and accept it. */
  function cancel(work: object) {
    cancelled.push(namedInputs(work));

    return Effect.succeed("requested" as const);
  }

  /** Answer for the session instead of the adapter. */
  function change(services: Context.Context<Lifecycle>) {
    return services.pipe(
      Context.add(Reconciliation, {
        reconcile,
      }),
      Context.add(Cancellation, {
        cancel,
      }),
    );
  }

  return {
    change,
    asked: {
      reconciled,
      cancelled,
    },
  };
}

/** Every question after the submission names what was sent, so that an adapter can compare it. */
function verifyLaterQuestions(runs: Runs) {
  test(
    "names the sent inputs when it reads the state and when it cancels",
    /** Send one of two inputs, then cancel while the session runs. */
    async function namesSent() {
      const picture = await runs.store(png(), true);

      const document = await runs.store(pdf(), false);

      await controlledRun(
        runs,
        {
          media: pictureMedia,
        },
        [picture, document],
        /** Ask about the running session once and stop it. */
        async function cancelRunning(controlled) {
          const { operator, host, executor, send } = controlled;

          const session = runningWork();

          const watched = withExecutor(operator, withLifecycle(executor, session.change));

          const saved = await runs.step(host, send);

          const submitted = await runs.step(host, saved);

          const interrupted = await runs.cancel(watched, submitted);

          await runs.step(watched, interrupted.ticket);

          expect(session.asked).toEqual({
            reconciled: [[sentPart(picture)]],
            cancelled: [[sentPart(picture)]],
          });
        },
      );
    },
    60_000,
  );
}

/** Expect no key for inputs in the saved progress, the status and the submission. */
function expectNoInputKeys(values: readonly object[]) {
  for (const value of values) {
    expect(value).not.toHaveProperty("delivery");

    expect(value).not.toHaveProperty("inputs");
  }
}

/** A run without inputs is as before. */
function verifyRunWithoutInputs(runs: Runs) {
  test(
    "keeps the records and the steps of a run without inputs",
    /** One send step submits, as before. */
    async function keepsPlainRun() {
      await controlledRun(
        runs,
        {
          media: wideMedia,
        },
        [],
        /** Send with the first step and read every record. */
        async function stepOnce(controlled) {
          const { operator, executor, host, send } = controlled;

          const submissions: object[] = [];

          const watched = withExecutor(operator, withDispatch(executor, recording(submissions)));

          const before = await runs.read(host, send);

          await runs.step(watched, send);

          const after = await runs.read(host, send);

          expectOnePromptWithoutInputs(after.progress._tag, submissions);

          expectNoInputKeys([
            before.progress,
            after.progress,
            status(after),
            after.definition,
            ...submissions,
          ]);
        },
      );
    },
    60_000,
  );
}

/** Expect the first send step to submit once. */
function expectOnePromptWithoutInputs(phase: string, submissions: readonly object[]) {
  expect(phase).toBe("observe");

  expect(submissions).toHaveLength(1);
}

/** List the operations that the OpenCode store recorded as submitted. */
function submittedOperations({ database }: Runs) {
  /** Read the store of the current test database. */
  const query = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql`select operation_id from tessera_opencode where submitted`;
  });

  return database().runPromise(query);
}

/** Expect both clients to read one manifest, one selection and one submitted operation. */
function expectSameSubmission(
  observed: Awaited<ReturnType<Runs["read"]>>,
  original: Awaited<ReturnType<Runs["read"]>>,
  picture: Stored,
) {
  expect(observed).toEqual(original);

  expect(observed.progress._tag).toBe("observe");

  expect(field(observed.definition, "inputs")).toEqual([picture.entry]);

  expect(field(observed.progress, "delivery")).toEqual({
    sent: [sentPart(picture)],
    omitted: [],
    missing: [],
  });
}

/** What the end of a run with a lost reply left behind. */
type LostReplyResult = {
  /** Name the final phase. */
  readonly phase: string;

  /** Count the replies to prompt commands. */
  readonly prompts: number;

  /** Count the submitted operations before and after the second client. */
  readonly operations: readonly unknown[];

  /** Report whether the model got the content that was imported. */
  readonly imported: boolean;

  /** Report whether the model got the content that replaced the source file. */
  readonly replaced: boolean;
};

/** Expect one result, one operation and one prompt with the imported content. */
function expectOneResult(observed: LostReplyResult, operations: readonly unknown[]) {
  expect(observed).toEqual({
    phase: "succeeded",
    prompts: 1,
    operations,
    imported: true,
    replaced: false,
  });

  expect(operations).toHaveLength(1);
}

/** A lost reply does not repeat the submission. */
function verifyLostReply(runs: Runs) {
  test(
    "finishes a run with a lost prompt reply from another client with one prompt",
    /** Replace the source file while the reply is lost. */
    async function recoversLostReply() {
      const model = modelRecorder();

      await fixture(
        /** Lose the reply for one client and finish with another. */
        async function recover(service) {
          const place = commitWorkspace(service.options);

          const source = join(service.options.directory, "..", "source.png");

          await writeFile(source, png().bytes);

          const picture = await runs.store(
            {
              ...png(),
              bytes: await readFile(source),
            },
            true,
          );

          const lossy = await operatorClient({
            ...service.options,
            fetch: service.lossy,
          });

          const { send } = await runs.prepare(place, lossy, [picture]);

          const saved = await runs.step(lossy, send);

          // The step may fail or not. The record that the next client reads is what counts.
          await runs.database().runPromiseExit(stepGuided(lossy, saved));

          await writeFile(source, jpeg().bytes);

          const other = await operatorClient(service.options);

          const read = await runs.read(other, send);

          expectSameSubmission(read, await runs.read(lossy, send), picture);

          const operations = await submittedOperations(runs);

          const run = await runs.settle(other, send);

          const received = model.received();

          expectOneResult(
            {
              phase: run.progress._tag,
              prompts: service.prompts(),
              operations: await submittedOperations(runs),
              imported: received.includes(Buffer.from(picture.bytes).toString("base64")),
              replaced: received.includes(Buffer.from(jpeg().bytes).toString("base64")),
            },
            operations,
          );
        },
        model.scenario,
      );
    },
    90_000,
  );
}

/** Register every case over one database fixture. */
function verifyGuidedInputs(database: DatabaseFixture) {
  const runs = inputRuns(database);

  beforeEach(
    /** Create the tables before a case stores its first artifact. */
    async function migrateDatabase() {
      await runs.database().runPromise(migrate);

      await runs.database().runPromise(migrateOperations);

      await runs.database().runPromise(migrateGuided);
    },
  );

  verifyDeliveryContract(runs);

  verifyRequiredInputs(runs);

  verifyStepOrder(runs);

  verifyClaimRight(runs);

  verifyDamagedContent(runs);

  verifyAdapterWithoutMedia(runs);

  verifyUnansweredMedia(runs);

  verifyLaterQuestions(runs);

  verifyRunWithoutInputs(runs);

  verifyLostReply(runs);
}

postgresSuite("guided inputs", verifyGuidedInputs);
