import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Option } from "effect";
import { CliConfig, CliOutput, Command, Flag, GlobalFlag } from "effect/cli";
import { input, reply, report, watch } from "./cli-client.ts";
import { client, encodedArtifact, transport } from "./client.ts";
import {
  Artifact,
  Control,
  Decision,
  IssueSelection,
  RunTarget,
  Selection,
  Start,
  Target,
} from "./operations.ts";

/** Project scope common to all project-bound commands. */
const project = {
  /** Identify the project to address. */
  projectId: Flag.String("project"),
};

/** Scope progress reads to a single run. */
const run = {
  /** Use the selected project. */
  ...project,
  /** Name the run to inspect. */
  runId: Flag.String("run"),
};

/** Identify an execution for status, plan or control requests. */
const execution = {
  /** Keep the containing project and run. */
  ...run,
  /** Select one execution within the run. */
  executionId: Flag.String("execution"),
};

/** Select the task and any explicit profile for configuration or launch. */
const selection = {
  /** Resolve configuration within this project. */
  ...project,
  /** Name the task to configure. */
  taskId: Flag.String("task"),
  /** Override the task's default profile when provided. */
  profile: Flag.optional(Flag.String("profile")),
};

/** Bind a command to its caller and retry identifier. */
const identity = {
  /** Identify the actor submitting the command. */
  actorId: Flag.String("actor"),
  /** Reuse this identifier when retrying the same request. */
  requestId: Flag.String("request"),
};

/** Require the exact plan ticket for a change to an existing execution. */
const ticket = {
  /** Select the execution named on the ticket. */
  ...execution,
  /** Identify the caller and the retryable request. */
  ...identity,
  /** Pin the plan digest shown to the caller. */
  digest: Flag.String("digest"),
  /** Supply the guided cursor from that plan ticket. */
  expectedVersion: Flag.Int("cursor").pipe(Flag.withDescription("Guided step from the ticket.")),
};

/** Defer profile selection to the task configuration. */
function defaultProfile() {
  return {};
}

/** Include the explicit CLI override in the configuration query. */
function requestedProfile(profile: string) {
  return {
    profile,
  };
}

/** Return the supplied profile selection or an empty object when absent. */
function selected(profile: Option.Option<string>) {
  return Option.isSome(profile) ? requestedProfile(profile.value) : defaultProfile();
}

/** Inspect the resolved configuration for a task and optional profile. */
const config = Command.make(
  "config",
  selection,
  Effect.fn(
    /** Validate the task selection and display its resolved profile configuration. */
    function* showTaskConfiguration({ profile, ...params }) {
      const query = selected(profile);

      const { projectId, taskId } = yield* input(Selection, {
        ...params,
        ...query,
      });

      const api = yield* client;

      yield* reply(
        api.configuration({
          params: {
            projectId,
            taskId,
          },
          query,
        }),
      );
    },
  ),
);

/** Name one issue by the alias of its repository and its number. */
const issueFlag = Flag.String("issue").pipe(
  Flag.withDescription("Issue as <alias>#<number>, not a web link."),
);

/** Leave the key out, because an absent issue must not change the digest of the request. */
function noIssue() {
  return {};
}

/** Start from the issue that the caller named. */
function requestedIssue(issue: string) {
  return {
    issue,
  };
}

/** Return the named issue, or an empty object when the flag is absent. */
function named(issue: Option.Option<string>) {
  return Option.isSome(issue) ? requestedIssue(issue.value) : noIssue();
}

/** Start an execution using a caller-supplied request ID. */
const start = Command.make(
  "start",
  {
    /** Choose the task and optional profile. */
    ...selection,
    /** Identify the execution to start. */
    ...execution,
    /** Supply the actor and retry identity. */
    ...identity,
    /** Start from this issue when provided. */
    issue: Flag.optional(issueFlag),
  },
  Effect.fn(
    /** Submit a validated start request at expected version zero and display the receipt. */
    function* startExecution({ profile, issue, ...args }) {
      const payload = yield* input(Start, {
        _tag: "StartExecution",
        schemaVersion: 1,
        expectedVersion: 0,
        ...args,
        ...selected(profile),
        ...named(issue),
      });

      const api = yield* client;

      yield* reply(
        api.start({
          payload,
        }),
      );
    },
  ),
);

/** Build a command to inspect an execution's frozen plan or current status. */
function inspect(
  name:
    /** Select the frozen execution plan for review before deciding. */
    | "plan"
    /** Select the execution's current phase, ticket, and evidence reference. */
    | "status",
) {
  return Command.make(
    name,
    execution,
    Effect.fn(
      /** Validate the execution target and display the requested plan or status. */
      function* inspectExecution(args) {
        const params = yield* input(Target, args);

        const api = yield* client;

        if (name === "plan") {
          return yield* reply(
            api.plan({
              params,
            }),
          );
        }

        yield* reply(
          api.status({
            params,
          }),
        );
      },
    ),
  );
}

/** Show the captured issue of an execution. */
const source = Command.make(
  "source",
  execution,
  Effect.fn(
    /** Validate the execution target and display its issue with the analysis. */
    function* showSource(args) {
      const params = yield* input(Target, args);

      const api = yield* client;

      yield* reply(
        api.runSource({
          params,
        }),
      );
    },
  ),
);

/** List the runs that started from one issue. */
const issueRuns = Command.make(
  "issue-runs",
  {
    /** Search the selected project only. */
    ...project,
    /** Name the issue to look up. */
    issue: issueFlag,
  },
  Effect.fn(
    /** Validate the reference and display the runs that the caller may read. */
    function* listIssueRuns(args) {
      const { projectId, issue } = yield* input(IssueSelection, args);

      const api = yield* client;

      yield* reply(
        api.issueRuns({
          params: {
            projectId,
          },
          query: {
            issue,
          },
        }),
      );
    },
  ),
);

/** Stream progress after an optional acknowledged event ID. */
const follow = Command.make(
  "watch",
  {
    /** Watch the selected run. */
    ...run,
    /** Resume after the last event applied by the caller. */
    after: Flag.optional(
      Flag.String("after").pipe(Flag.withDescription("Resume after the last applied event ID.")),
    ),
  },
  Effect.fn(
    /** Validate the run and stream events, resuming after a supplied event ID. */
    function* watchRunEvents({ after, ...args }) {
      const target = yield* input(RunTarget, args);

      yield* watch(target, Option.getOrUndefined(after));
    },
  ),
);

/** Record a decision on the plan the caller inspected. */
const decide = Command.make(
  "decide",
  {
    /** Identify the request and original plan version. */
    ...ticket,
    /** Choose approval or rejection of this plan. */
    action: Flag.Literals("action", ["approve", "reject"]),
  },
  Effect.fn(
    /** Submit a validated approval or rejection for the exact plan ticket. */
    function* submitTicketDecision(args) {
      const payload = yield* input(Decision, {
        schemaVersion: 1,
        ...args,
      });

      const api = yield* client;

      yield* reply(
        api.decide({
          payload,
        }),
      );
    },
  ),
);

/** Build a ticket-based command to pause, resume, or cancel an execution. */
function control(
  action:
    /** Request a pause for a ready execution. */
    | "pause"
    /** Request that a paused execution resume. */
    | "resume"
    /** Request cancellation of the execution at the supplied ticket. */
    | "cancel",
) {
  return Command.make(
    action,
    ticket,
    Effect.fn(
      /** Submit the validated ticket and control action, then display the receipt. */
      function* submitExecutionControl(args) {
        const payload = yield* input(Control, {
          schemaVersion: 1,
          action,
          ...args,
        });

        const api = yield* client;

        yield* reply(
          api.control({
            payload,
          }),
        );
      },
    ),
  );
}

/** Fetch the published evidence at a content-addressed reference. */
const evidence = Command.make(
  "evidence",
  {
    /** Limit the evidence lookup to the selected project. */
    ...project,
    /** Name the principal who owns the artifact. */
    ownerId: Flag.String("owner"),
    /** Select the expected bytes by digest. */
    digest: Flag.String("digest"),
  },
  Effect.fn(
    /** Validate the evidence reference and display the retrieved bytes as base64 in JSON. */
    function* retrieveEvidence(args) {
      const params = yield* input(Artifact, args);

      const api = yield* client;

      /** Return base64 evidence with its owner ID and digest. */
      function encodeEvidence(bytes: Uint8Array) {
        return encodedArtifact(params, bytes);
      }

      yield* reply(
        api
          .artifact({
            params,
          })
          .pipe(Effect.map(encodeEvidence)),
      );
    },
  ),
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
    source.pipe(Command.withDescription("Show the captured issue of an execution.")),
    issueRuns.pipe(Command.withDescription("List the runs that started from an issue.")),
    follow.pipe(Command.withDescription("Stream run progress as JSON Lines.")),
    decide.pipe(Command.withDescription("Approve or reject the exact plan ticket.")),
    control("pause").pipe(Command.withDescription("Pause a ready execution.")),
    control("resume").pipe(Command.withDescription("Resume a paused execution.")),
    control("cancel").pipe(Command.withDescription("Cancel the execution at the given ticket.")),
    evidence.pipe(Command.withDescription("Retrieve evidence as base64 in JSON.")),
  ]),
);

// Effect runs an action whenever its flag is present, even when it parsed as false.

/** Accept the help flag only when its parsed value is true. */
function isHelpEnabled(requested: boolean) {
  return requested;
}

/** Tell callers to enable help whenever they supply the flag. */
function disabledHelpMessage() {
  return "Help must be enabled when specified.";
}

/** Reject an explicit request to disable help. */
function explicitHelpFlag() {
  return Flag.filter(isHelpEnabled, disabledHelpMessage);
}

const help = GlobalFlag.Action({
  flag: GlobalFlag.Help.flag.pipe(explicitHelpFlag()),
  run: GlobalFlag.Help.run,
});

// Only explicit help may replace machine-readable output.
const presenter = CliOutput.layerPresenter({
  /** Display explicitly requested help and suppress all other presentation events. */
  present: (event) => {
    /** The event reports an explicit request for help. */
    function isExplicitHelpRequest() {
      return event._tag === "Help" && event.reason === "Requested";
    }

    return isExplicitHelpRequest() ? CliOutput.defaultPresenter.present(event) : Effect.void;
  },
});

/** Run the shared terminal commands after the host verifies its local binding. */
export function runCli(verify: Effect.Effect<void, unknown>) {
  const execute = Command.runWith(cli, {
    version: "1",
    renderErrors: false,
  })(process.argv.slice(2));

  const main = verify.pipe(
    Effect.andThen(execute),
    Effect.catch(report),
    Effect.provide(
      CliConfig.layer({
        builtIns: [help],
      }),
    ),
    Effect.provide(presenter),
    Effect.provide(transport),
    Effect.provide(NodeServices.layer),
  );

  NodeRuntime.runMain(main, {
    disableErrorReporting: true,
  });
}

if (import.meta.main) {
  runCli(Effect.void);
}
