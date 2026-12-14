import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Option } from "effect";
import { CliConfig, CliOutput, Command, Flag, GlobalFlag } from "effect/cli";
import { input, reply, report, watch } from "./cli-client.ts";
import { client, transport } from "./client.ts";
import { Artifact, Control, Decision, RunTarget, Selection, Start, Target } from "./operations.ts";

const project = { projectId: Flag.String("project") };
const run = { ...project, runId: Flag.String("run") };
const execution = { ...run, executionId: Flag.String("execution") };

const selection = {
  ...project,
  taskId: Flag.String("task"),
  profile: Flag.optional(Flag.String("profile")),
};

const identity = { actorId: Flag.String("actor"), requestId: Flag.String("request") };
const ticket = {
  ...execution,
  ...identity,
  digest: Flag.String("digest"),
  expectedVersion: Flag.Int("cursor").pipe(Flag.withDescription("Guided step from the ticket.")),
};

function selected(profile: Option.Option<string>) {
  return Option.isSome(profile) ? { profile: profile.value } : {};
}

const config = Command.make(
  "config",
  selection,
  Effect.fn(function* ({ profile, ...params }) {
    const query = selected(profile);
    const { projectId, taskId } = yield* input(Selection, { ...params, ...query });
    const api = yield* client;

    yield* reply(api.configuration({ params: { projectId, taskId }, query }));
  }),
);

const start = Command.make(
  "start",
  { ...selection, ...execution, ...identity },
  Effect.fn(function* ({ profile, ...args }) {
    const payload = yield* input(Start, {
      _tag: "StartExecution",
      schemaVersion: 1,
      expectedVersion: 0,
      ...args,
      ...selected(profile),
    });

    const api = yield* client;
    yield* reply(api.start({ payload }));
  }),
);

function inspect(name: "plan" | "status") {
  return Command.make(
    name,
    execution,
    Effect.fn(function* (args) {
      const params = yield* input(Target, args);
      const api = yield* client;

      if (name === "plan") return yield* reply(api.plan({ params }));

      yield* reply(api.status({ params }));
    }),
  );
}

const follow = Command.make(
  "watch",
  {
    ...run,
    after: Flag.optional(
      Flag.String("after").pipe(Flag.withDescription("Resume after the last applied event ID.")),
    ),
  },
  Effect.fn(function* ({ after, ...args }) {
    const target = yield* input(RunTarget, args);

    yield* watch(target, Option.getOrUndefined(after));
  }),
);

const decide = Command.make(
  "decide",
  { ...ticket, action: Flag.Literals("action", ["approve", "reject"]) },
  Effect.fn(function* (args) {
    const payload = yield* input(Decision, { schemaVersion: 1, ...args });
    const api = yield* client;

    yield* reply(api.decide({ payload }));
  }),
);

function control(action: "pause" | "resume" | "cancel") {
  return Command.make(
    action,
    ticket,
    Effect.fn(function* (args) {
      const payload = yield* input(Control, { schemaVersion: 1, action, ...args });
      const api = yield* client;

      yield* reply(api.control({ payload }));
    }),
  );
}

const evidence = Command.make(
  "evidence",
  { ...project, ownerId: Flag.String("owner"), digest: Flag.String("digest") },
  Effect.fn(function* (args) {
    const params = yield* input(Artifact, args);
    const api = yield* client;

    yield* reply(
      api.artifact({ params }).pipe(
        Effect.map((bytes) => ({
          ownerId: params.ownerId,
          digest: params.digest,
          base64: Buffer.from(bytes).toString("base64"),
        })),
      ),
    );
  }),
);

const cli = Command.make("tessera").pipe(
  Command.withDescription(
    "Use the local API with TESSERA_ORIGIN, TESSERA_TOKEN and optional TESSERA_SOCKET.",
  ),
  Command.withSubcommands([
    config.pipe(Command.withDescription("Check the resolved task profile.")),
    start.pipe(Command.withDescription("Start a run and request approval.")),
    inspect("status").pipe(
      Command.withDescription("Show the phase, ticket and evidence reference."),
    ),
    inspect("plan").pipe(Command.withDescription("Inspect the frozen plan before deciding.")),
    follow.pipe(Command.withDescription("Stream run progress as JSON Lines.")),
    decide.pipe(Command.withDescription("Approve or reject the exact plan ticket.")),
    control("pause").pipe(Command.withDescription("Pause a ready execution.")),
    control("resume").pipe(Command.withDescription("Resume a paused execution.")),
    control("cancel").pipe(Command.withDescription("Cancel the execution at the given ticket.")),
    evidence.pipe(Command.withDescription("Retrieve evidence as base64 in JSON.")),
  ]),
);

// Effect runs an action whenever its flag is present, even when it parsed as false.
const help = GlobalFlag.Action({
  flag: GlobalFlag.Help.flag.pipe(
    Flag.filter(
      (requested) => requested,
      () => "Help must be enabled when specified.",
    ),
  ),
  run: GlobalFlag.Help.run,
});

// Only explicit help may replace machine-readable output.
const presenter = CliOutput.layerPresenter({
  present: (event) =>
    event._tag === "Help" && event.reason === "Requested"
      ? CliOutput.defaultPresenter.present(event)
      : Effect.void,
});

/** Run the shared terminal commands after the host verifies its local binding. */
export function runCli(verify: Effect.Effect<void, unknown>) {
  const execute = Command.runWith(cli, { version: "1", renderErrors: false })(
    process.argv.slice(2),
  );

  const main = verify.pipe(
    Effect.andThen(execute),
    Effect.catch(report),
    Effect.provide(CliConfig.layer({ builtIns: [help] })),
    Effect.provide(presenter),
    Effect.provide(transport),
    Effect.provide(NodeServices.layer),
  );

  NodeRuntime.runMain(main, { disableErrorReporting: true });
}

if (import.meta.main) runCli(Effect.void);
