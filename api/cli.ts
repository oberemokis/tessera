import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Option, Schema as S } from "effect";
import { Argument, CliConfig, CliOutput, Command, Flag, GlobalFlag } from "effect/cli";
import { input, reply, report, watch } from "./cli-client.ts";
import { client, encodedArtifact, invalidInput, transport } from "./client.ts";
import { readImport } from "./import-file.ts";
import {
  Answer,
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
  SourceRemoval,
  Start,
  Target,
  TriggerRefresh,
  TriggerSelection,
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

/** Remove the captured issue text of an execution for good. */
const removeSource = Command.make(
  "remove-source",
  {
    /** Select the execution whose captured text is removed. */
    ...execution,
    /** Reuse this identifier with the same reason when the receipt was lost. */
    requestId: identity.requestId,
    /** State why the text is removed. */
    reason: Flag.String("reason").pipe(
      Flag.withDescription("Reason in 1 to 500 characters. Do not repeat the removed text."),
    ),
  },
  Effect.fn(
    /** Validate the request, then remove the text and display the receipt. */
    function* removeCapturedText(args) {
      const payload = yield* input(SourceRemoval, args);

      const api = yield* client;

      yield* reply(
        api.removeSource({
          payload,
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

/** Leave the key out, because an absent digest must not change the digest of the request. */
function noRecord() {
  return {};
}

/** Build the part of the payload that names the captured record. */
function requestedRecord(sourceDigest: string) {
  return {
    sourceDigest,
  };
}

/** Build the part of the payload that names a record. It is empty when the flag is absent. */
function namedRecord(sourceDigest: Option.Option<string>) {
  return Option.isSome(sourceDigest) ? requestedRecord(sourceDigest.value) : noRecord();
}

/** Record a decision on the plan the caller inspected. */
const decide = Command.make(
  "decide",
  {
    /** Identify the request and original plan version. */
    ...ticket,
    /** Choose approval or rejection of this plan. */
    action: Flag.Literals("action", ["approve", "reject"]),
    /** Bind an approval to the captured record that `source` showed. */
    sourceDigest: Flag.optional(
      Flag.String("source-digest").pipe(
        Flag.withDescription("The sourceDigest that source showed. Only for an approval."),
      ),
    ),
  },
  Effect.fn(
    /** Submit a validated approval or rejection for the exact plan ticket. */
    function* submitTicketDecision({ sourceDigest, ...args }) {
      const payload = yield* input(Decision, {
        schemaVersion: 1,
        ...args,
        ...namedRecord(sourceDigest),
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

/** Name the repository of a workflow or of an object that the triggers judge. */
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

/** Hold a key and the value that a caller gave for it. */
type Entry<Value> = readonly [key: string, value: Value];

/** Receive one split text before the malformed ones are found. */
type ParsedEntry =
  /** The text names a key and its value. */
  | Entry<string>
  /** The text has no key or no equals sign. */
  | undefined;

/** Split a text at its first equals sign, because a value can contain the sign itself. */
function textEntry(text: string): ParsedEntry {
  const at = text.indexOf("=");

  // Position zero leaves an empty key, and a negative one means that the sign is missing.
  return at > 0 ? [text.slice(0, at), text.slice(at + 1)] : undefined;
}

/** Detect a text that has a key and an equals sign. */
function isTextEntry(entry: ParsedEntry): entry is Entry<string> {
  return entry !== undefined;
}

/** Take the key of an entry. */
function entryKey([key]: Entry<unknown>) {
  return key;
}

/** Detect a repeated key, whose first value would otherwise be lost without a notice. */
function hasRepeatedKey(entries: readonly Entry<unknown>[]) {
  return new Set(entries.map(entryKey)).size !== entries.length;
}

/** Split the texts in their order, or reject all of them if one is malformed. */
function textEntries(texts: readonly string[]) {
  const entries = texts.map(textEntry).filter(isTextEntry);

  return entries.length === texts.length ? Effect.succeed(entries) : Effect.fail(invalidInput());
}

/** Collect the values by key, or reject all of them if a key is repeated. */
function entryRecord<Value>(entries: readonly Entry<Value>[]) {
  // `Object.fromEntries` defines own keys, so `__proto__` stays an ordinary key as well.
  return hasRepeatedKey(entries)
    ? Effect.fail(invalidInput())
    : Effect.succeed(Object.fromEntries(entries));
}

/** Collect the workflow inputs by name, or reject all of them if one is malformed or repeated. */
const workflowInputs = Effect.fn(function* (texts: readonly string[]) {
  const entries = yield* textEntries(texts);

  return yield* entryRecord(entries);
});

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

/** Show what the triggers of a project decided. Reading the decisions judges nothing again. */
const listTriggers = Command.make(
  "list",
  project,
  Effect.fn(
    /** Validate the project and display its decisions with the evidence of their runs. */
    function* showTriggerState(args) {
      const params = yield* input(TriggerSelection, args);

      const api = yield* client;

      yield* reply(
        api.triggerState({
          params,
        }),
      );
    },
  ),
);

/** Ask the triggers to judge one object now, for example after a missed delivery. */
const refreshTrigger = Command.make(
  "refresh",
  {
    /** Select the project whose rules apply. */
    ...project,
    /** Name the repository that contains the object. */
    repository: repositoryFlag,
    /** Name the issue or the change to judge. */
    object: Flag.String("object").pipe(
      Flag.withDescription("Object as issue/<number> or change/<number>."),
    ),
  },
  Effect.fn(
    /** Validate the request and display the report. An ignored or deferred object is an answer. */
    function* refreshObject(args) {
      const payload = yield* input(TriggerRefresh, {
        schemaVersion: 1,
        ...args,
      });

      const api = yield* client;

      yield* reply(
        api.triggerRefresh({
          payload,
        }),
      );
    },
  ),
);

/** Group the trigger commands. The rules have no command, because only the host supplies them. */
const trigger = Command.make("trigger").pipe(
  Command.withSubcommands([
    listTriggers.pipe(Command.withDescription("Show what the trigger rules decided.")),
    refreshTrigger.pipe(
      Command.withDescription("Judge one issue or change by the present trigger rules."),
    ),
  ]),
);

/** Build a flag that is a whole reply of its own. Without the flag its value is false. */
function replyFlag(name: string, description: string) {
  return Flag.Boolean(name).pipe(Flag.withDescription(description), Flag.withDefault(false));
}

/** Describe a reply to one native request. The caller must give exactly one kind of reply. */
const answerFlags = {
  /** Select the execution that waits for the reply. */
  ...execution,
  /** Name the decision as the list shows it. */
  decisionId: Flag.String("decision").pipe(Flag.withDescription("Decision ID from the list.")),
  /** Reuse this identifier with the same reply when the answer was lost. */
  requestId: identity.requestId,
  /** Repeat the digest of the request that the caller has read. */
  seen: Flag.String("seen").pipe(Flag.withDescription("Digest of the request from the list.")),
  /** Collect the fields that get one text, which can be none. */
  values: Flag.String("value").pipe(
    Flag.withDescription("Text of a field as <key>=<text>. Use each key once."),
    Flag.atLeast(0),
  ),
  /** Collect the entries of the fields that get a list, which can be none. */
  items: Flag.String("item").pipe(
    Flag.withDescription("List entry of a field as <key>=<text>. Repeat it in order."),
    Flag.atLeast(0),
  ),
  /** Let the tool run this one time. */
  allowOnce: replyFlag(
    "allow-once",
    "Let this one tool call run. This approves no plan of Tessera.",
  ),
  /** Keep the tool from running. */
  reject: replyFlag("reject", "Keep this one tool call from running."),
  /** End the question without an answer. */
  dismiss: replyFlag("dismiss", "Dismiss the question without an answer."),
};

/** Receive the flags that can make up a reply. */
type ReplyFlags = {
  /** Supply the fields with one text, each as `<key>=<text>`. */
  readonly values: readonly string[];

  /** Supply the list entries in their order, each as `<key>=<text>`. */
  readonly items: readonly string[];

  /** Let the tool run this one time. */
  readonly allowOnce: boolean;

  /** Keep the tool from running. */
  readonly reject: boolean;

  /** End the question without an answer. */
  readonly dismiss: boolean;
};

/** Hold what an answer gives for one field. The server judges whether the field takes it. */
type AnswerValue =
  /** The caller gave one text. */
  | string
  /** The caller gave list entries, which can be a single one. */
  | readonly string[];

/** Take the text of an entry. */
function entryText([, text]: Entry<string>) {
  return text;
}

/** Turn the entries that share a key into one list. */
function listEntry([key, entries]: Entry<readonly Entry<string>[]>): Entry<readonly string[]> {
  return [key, entries.map(entryText)];
}

/** Join the entries of each key into a list in the order of the flags. */
function listEntries(entries: readonly Entry<string>[]) {
  return [...Map.groupBy(entries, entryKey)].map(listEntry);
}

/** Collect the values of an answer by key, or reject all of them if a key has no single value. */
const answerValues = Effect.fn(function* (values: readonly string[], items: readonly string[]) {
  const texts = yield* textEntries(values);

  const lists = listEntries(yield* textEntries(items));

  // Each list has a key of its own, so a repeated key has two texts, or a text beside a list.
  const entries: readonly Entry<AnswerValue>[] = [...texts, ...lists];

  return yield* entryRecord(entries);
});

/** Answer the fields of a question. */
function answerReply(values: Readonly<Record<string, AnswerValue>>) {
  return {
    kind: "answer",
    values,
  };
}

/** Decide about one tool call. A permanent permission has no form here. */
function permissionReply(
  decision:
    /** Let the tool run this one time. */
    | "once"
    /** Keep the tool from running. */
    | "reject",
) {
  return {
    kind: "permission",
    decision,
  };
}

/** End a question without an answer. */
function dismissal() {
  return {
    kind: "dismiss",
  };
}

/** The caller gave this kind of reply. */
function isGiven(given: boolean) {
  return given;
}

/** Choose the reply that the flags describe, or reject them unless they give exactly one kind. */
const chosenReply = Effect.fn(function* (flags: ReplyFlags) {
  const { values, items, allowOnce, reject, dismiss } = flags;

  const hasAnswer = values.length > 0 || items.length > 0;

  const given = [hasAnswer, allowOnce, reject, dismiss].filter(isGiven);

  if (given.length !== 1) {
    return yield* Effect.fail(invalidInput());
  }

  if (allowOnce) {
    return permissionReply("once");
  }

  if (reject) {
    return permissionReply("reject");
  }

  if (dismiss) {
    return dismissal();
  }

  return answerReply(yield* answerValues(values, items));
});

/** Show the native requests of an execution. Reading them answers nothing. */
const listDecisions = Command.make(
  "list",
  execution,
  Effect.fn(
    /** Validate the execution target and display its requests with their digests. */
    function* showDecisions(args) {
      const params = yield* input(Target, args);

      const api = yield* client;

      yield* reply(
        api.pending({
          params,
        }),
      );
    },
  ),
);

/** Reply to one native request with the digest that the caller has seen. */
const answerDecision = Command.make(
  "answer",
  answerFlags,
  Effect.fn(
    /** Validate the whole call, then send the reply and display its receipt. */
    function* submitReply({ values, items, allowOnce, reject, dismiss, ...args }) {
      const chosen = yield* chosenReply({
        values,
        items,
        allowOnce,
        reject,
        dismiss,
      });

      const payload = yield* input(Answer, {
        schemaVersion: 1,
        ...args,
        reply: chosen,
      });

      const api = yield* client;

      yield* reply(
        api.answer({
          payload,
        }),
      );
    },
  ),
);

/** Group the commands for native requests. The approval of a plan stays with `decide`. */
const decision = Command.make("decision").pipe(
  Command.withSubcommands([
    listDecisions.pipe(
      Command.withDescription("Show the questions and permission requests of an execution."),
    ),
    answerDecision.pipe(Command.withDescription("Send one reply to a request from the list.")),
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
    removeSource.pipe(
      Command.withDescription("Remove the captured issue text of an execution for good."),
    ),
    issueRuns.pipe(Command.withDescription("List the runs that started from an issue.")),
    follow.pipe(Command.withDescription("Stream run progress as JSON Lines.")),
    decide.pipe(Command.withDescription("Approve or reject the exact plan ticket.")),
    control("pause").pipe(Command.withDescription("Pause a ready execution.")),
    control("resume").pipe(Command.withDescription("Resume a paused execution.")),
    control("cancel").pipe(Command.withDescription("Cancel the execution at the given ticket.")),
    evidence.pipe(Command.withDescription("Retrieve evidence as base64 in JSON.")),
    ci.pipe(Command.withDescription("Preview, start and read workflow runs.")),
    trigger.pipe(Command.withDescription("List trigger decisions and refresh one object.")),
    decision.pipe(Command.withDescription("List and answer what waits inside a run.")),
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
