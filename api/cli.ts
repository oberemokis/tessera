import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Option, Schema as S } from "effect";
import { Argument, CliConfig, CliOutput, Command, Flag, GlobalFlag } from "effect/cli";
import { input, reply, report, watch } from "./cli-client.ts";
import { client, encodedArtifact, invalidInput, transport } from "./client.ts";
import { readImport } from "./import-file.ts";
import {
  Artifact,
  CiSelection,
  CiStart,
  Control,
  Decision,
  type ImportedInput,
  InputRefusal,
  InputSelection,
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

/** Leave the key out, because an absent list must not change the digest of the request. */
function noInputs() {
  return {};
}

/** Send the references in the order of the flags, which is the order of delivery. */
function requestedInputs(inputs: readonly string[]) {
  return {
    inputs,
  };
}

/** Return the named references, or an empty object when the flag is absent. */
function listed(inputs: readonly string[]) {
  return inputs.length > 0 ? requestedInputs(inputs) : noInputs();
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
    /** Collect the imported files for the stages, which can be none. */
    inputs: Flag.String("input").pipe(
      Flag.withDescription(
        "Imported file as <reference>:required or <reference>:optional. Repeat it in order.",
      ),
      Flag.atLeast(0),
    ),
  },
  Effect.fn(
    /** Submit a validated start request at expected version zero and display the receipt. */
    function* startExecution({ profile, issue, inputs, ...args }) {
      const payload = yield* input(Start, {
        _tag: "StartExecution",
        schemaVersion: 1,
        expectedVersion: 0,
        ...args,
        ...selected(profile),
        ...named(issue),
        ...listed(inputs),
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

/** Print the reference in the form that a start takes after its mode was added. */
function importedReference({ ownerId, digest, type, size }: typeof ImportedInput.Type) {
  return {
    reference: `${ownerId}/${digest}`,
    type,
    size,
  };
}

/** Report a refused file as invalid input, because the service itself was available. */
function importFailure<E>(error: E) {
  return S.is(InputRefusal)(error) ? invalidInput() : error;
}

/** Store one file of the working directory, so that a start can refer to it. */
const importFile = Command.make(
  "import",
  {
    /** Select the project that receives the file. */
    ...project,
    /** Name the file. Its path stays on this computer. */
    path: Argument.String("path").pipe(
      Argument.withDescription("PNG, JPEG or PDF file below the working directory."),
    ),
  },
  Effect.fn(
    /** Send the bytes with their claimed type alone and display the reference. */
    function* importFromDirectory({ path, projectId }) {
      const { type, bytes } = yield* readImport(path, process.cwd());

      const params = yield* input(InputSelection, {
        projectId,
        type,
      });

      const api = yield* client;

      const request = api.importInput({
        params: {
          projectId: params.projectId,
        },
        query: {
          type: params.type,
        },
        payload: bytes,
      });

      // A repetition after a lost reply is safe, because the same bytes keep their reference.
      yield* reply(request.pipe(Effect.map(importedReference), Effect.mapError(importFailure)));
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

/** Name the repository of a workflow. */
const repositoryFlag = Flag.String("repository").pipe(
  Flag.withDescription("Alias of a configured repository."),
);

/** Describe a workflow start with the same flags for its preview and for the start itself. */
const workflowFlags = {
  /** Select the execution that the start belongs to. */
  ...execution,
  /** Reuse this identifier when retrying the same start. */
  requestId: identity.requestId,
  /** Name the repository that contains the workflow. */
  repository: repositoryFlag,
  /** Supply the identifier that the host assigned to the workflow. */
  workflowId: Flag.String("workflow"),
  /** Pin the commit that the approval covers. */
  revision: Flag.String("revision"),
  /** Start through this branch when provided. */
  branch: Flag.optional(
    Flag.String("branch").pipe(
      Flag.withDescription("Branch at this revision. Without it only the commit may run."),
    ),
  ),
  /** Collect the inputs of the workflow, which can have none. */
  inputs: Flag.String("input").pipe(
    Flag.withDescription("Workflow input as <name>=<value>. Repeat it for each input."),
    Flag.atLeast(0),
  ),
};

/** Hold the name and the value of one workflow input. */
type InputEntry = readonly [name: string, value: string];

/** Receive one split input before the malformed ones are found. */
type ParsedInput =
  /** The text names an input and its value. */
  | InputEntry
  /** The text has no name or no equals sign. */
  | undefined;

/** Split an input at its first equals sign, because a value can contain the sign itself. */
function inputEntry(text: string): ParsedInput {
  const at = text.indexOf("=");

  // Position zero leaves an empty name, and a negative one means that the sign is missing.
  return at > 0 ? [text.slice(0, at), text.slice(at + 1)] : undefined;
}

/** Detect an input that has a name and an equals sign. */
function isInputEntry(entry: ParsedInput): entry is InputEntry {
  return entry !== undefined;
}

/** Take the name of an input. */
function inputName([name]: InputEntry) {
  return name;
}

/** Detect a repeated name, whose first value would otherwise be lost without a notice. */
function hasRepeatedName(entries: readonly InputEntry[]) {
  return new Set(entries.map(inputName)).size !== entries.length;
}

/** Collect the inputs by name, or reject all of them if one is malformed. */
function workflowInputs(texts: readonly string[]) {
  const entries = texts.map(inputEntry).filter(isInputEntry);

  if (entries.length !== texts.length) {
    return Effect.fail(invalidInput());
  }

  if (hasRepeatedName(entries)) {
    return Effect.fail(invalidInput());
  }

  return Effect.succeed(Object.fromEntries(entries));
}

/** Run the branch while it is at this commit. */
function branchTarget(ref: string, revision: string) {
  return {
    kind: "branch",
    ref,
    revision,
  };
}

/** Run only this commit. */
function commitTarget(revision: string) {
  return {
    kind: "commit",
    revision,
  };
}

/** Choose the branch if the caller named one, or the commit alone. */
function workflowTarget(branch: Option.Option<string>, revision: string) {
  return Option.isSome(branch) ? branchTarget(branch.value, revision) : commitTarget(revision);
}

/** Build a command that previews a workflow start or carries it out. */
function workflowCommand(
  name:
    /** Check the start without an effect. */
    | "preview"
    /** Start the workflow with the approval of the owner. */
    | "run",
) {
  return Command.make(
    name,
    workflowFlags,
    Effect.fn(
      /** Validate the request, then display the preview or the receipt. A refusal is an answer. */
      function* submitWorkflow({ branch, revision, inputs, ...args }) {
        const payload = yield* input(CiStart, {
          schemaVersion: 1,
          ...args,
          target: workflowTarget(branch, revision),
          inputs: yield* workflowInputs(inputs),
        });

        const api = yield* client;

        if (name === "preview") {
          return yield* reply(
            api.ciPreview({
              payload,
            }),
          );
        }

        yield* reply(
          api.ciStart({
            payload,
          }),
        );
      },
    ),
  );
}

/** Show the CI operations of a run and the actions of one repository. */
const workflowState = Command.make(
  "state",
  {
    /** Select the execution whose run is read. */
    ...execution,
    /** Name the repository whose actions are listed. */
    repository: repositoryFlag,
  },
  Effect.fn(
    /** Validate the selection and display the present state. */
    function* showWorkflowState(args) {
      const { repository, ...params } = yield* input(CiSelection, args);

      const api = yield* client;

      yield* reply(
        api.ciState({
          params,
          query: {
            repository,
          },
        }),
      );
    },
  ),
);

/** Group the CI commands. A repetition and a cancellation of a run have no command. */
const ci = Command.make("ci").pipe(
  Command.withSubcommands([
    workflowCommand("preview").pipe(
      Command.withDescription("Check a workflow start without starting it."),
    ),
    workflowCommand("run").pipe(Command.withDescription("Start an approved workflow once.")),
    workflowState.pipe(Command.withDescription("Show the CI operations of a run.")),
  ]),
);

const cli = Command.make("tessera").pipe(
  Command.withDescription(
    "Use the local API with TESSERA_ORIGIN, TESSERA_TOKEN and optional TESSERA_SOCKET.",
  ),
  Command.withSubcommands([
    config.pipe(Command.withDescription("Check the resolved task profile.")),
    importFile.pipe(Command.withDescription("Store a picture or a PDF for later starts.")),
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
    ci.pipe(Command.withDescription("Preview, start and read workflow runs.")),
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
