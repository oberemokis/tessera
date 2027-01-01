import { Data, Effect, Schema as S, type Scope, Struct } from "effect";
import type { ClientStep } from "./acceptance.ts";
import { type Connection, terminal } from "./api/cli-fixture.ts";
import { openCode } from "./api/opencode-fixture.ts";
import { type Control, Receipt } from "./api/operations.ts";
import { orca, orcaTerminal } from "./api/orca-fixture.ts";
import type { Ticket } from "./core/guided.ts";
import { owner, start } from "./local-api-fixture.ts";
import type { Reference } from "./state/postgres-artifacts.ts";

/** Report a client whose reply has not the shape of a success, which is how it shows a refusal. */
export class ClientRefused extends Data.TaggedError("ClientRefused")<{
  /** Repeat what the client showed. */
  readonly reply: unknown;
}> {}

/** Report two clients that showed different bytes for the same evidence. Neither of them refused. */
export class ClientsDisagreed extends Data.TaggedError("ClientsDisagreed")<{
  /** Name the evidence that both clients read. */
  readonly reference: Reference;
}> {}

/** Decode one reply of a client. */
type Decode<A> = (reply: unknown) => Effect.Effect<A, unknown>;

/** Send one command and require a reply of the expected shape. */
function ask<A, E>(request: Effect.Effect<unknown, E, Scope.Scope>, decode: Decode<A>) {
  /** Decode the reply, or show it unchanged. */
  function requireReply(reply: unknown) {
    /** Keep the reply, which holds the reason of a refusal. */
    function asRefusal() {
      return new ClientRefused({
        reply,
      });
    }

    return Effect.mapError(decode(reply), asRefusal);
  }

  return Effect.scoped(request).pipe(Effect.flatMap(requireReply));
}

const decodeReceipt = S.decodeUnknownEffect(Receipt);

const decodeTicket = S.decodeUnknownEffect(S.Struct(Struct.pick(Receipt.fields, ["ticket"])));

const decodeSource = S.decodeUnknownEffect(
  S.Struct({
    /** Receive the digest of the captured issue. */
    sourceDigest: S.String,
  }),
);

/** Describe the reply that shows stored evidence. */
const Evidence = S.Struct({
  /** Receive the stored bytes as Base64. */
  base64: S.String,
});

const decodeEvidence = S.decodeUnknownEffect(Evidence);

/** Turn the shown text back into bytes. */
function evidenceBytes({ base64 }: typeof Evidence.Type) {
  return new Uint8Array(Buffer.from(base64, "base64"));
}

// The clients have a method `start` of their own, so the task is taken out of the fixture here.
const { taskId } = start;

/** Name the guided execution that a client works on. */
type Execution = Pick<ClientStep, "runId" | "executionId">;

/** Name a command that stops or continues a run. */
type ControlAction = (typeof Control.Type)["action"];

/** Name a decision on the plan of a run. */
export type PlanDecision =
  /** Let the run begin its work. */
  | "approve"
  /** End the run before it works. */
  | "reject";

/**
 * Recognize a decision among the recorded commands. Both clients send it as `decide`.
 * @param command Name of the command, as `SentCommand` holds it.
 * @returns Whether the command decides on a plan.
 */
export function isPlanDecision(command: string): command is PlanDecision {
  return command === "approve" || command === "reject";
}

/**
 * Derive a request key from the run, so that a repeated step is a retry and not a new request.
 * @param verb What the request does, such as `start` or `approve`.
 * @param step Run that the request is about.
 * @returns The key that both clients send with the request.
 */
export function requestKey(verb: string, { runId }: Pick<Execution, "runId">) {
  return `REQUEST-${verb}-${runId.replace("RUN-", "")}`;
}

/** Describe one command that a client sent for an account. */
export type SentCommand = {
  /** Name the client that sent it. */
  readonly client:
    /** The command line in the terminal that the installation was opened with, such as Orca. */
    | "terminal"
    /** The OpenCode plugin. */
    | "plugin";

  /** Name the account that the client worked for. */
  readonly actorId: string;

  /** Name the command. A decision is `approve` or `reject`, because both use `decide`. */
  readonly command: string;
};

/** Hold a command until the promise ends. */
export type HoldCommand = (command: SentCommand) => Promise<void>;

/** Record a command of a client as soon as it may be sent. */
type Note = (command: SentCommand) => Effect.Effect<void>;

/** Record a command when it is sent, not when its request is only described. */
function recorded(note: Note, command: SentCommand, request: Effect.Effect<unknown>) {
  return Effect.andThen(note(command), request);
}

/** Name the commands that both clients offer. */
export type Client = {
  /** Start the run from the issue. */
  readonly start: (step: Execution, issue: string) => Effect.Effect<unknown, unknown>;

  /** Approve the plan that the client shows at this moment. */
  readonly approve: (step: Execution) => Effect.Effect<unknown, unknown>;

  /** Read stored evidence with the evidence command of the client. */
  readonly read: (reference: Reference) => Effect.Effect<Uint8Array, unknown>;
};

/** Add the commands that only the command line offers. */
type TerminalClient = Client & {
  /** Show the digest of the issue record behind the run. */
  readonly source: (step: Execution) => Effect.Effect<string, ClientRefused>;

  /** Reject the plan that the client shows at this moment. */
  readonly reject: (step: Execution) => Effect.Effect<typeof Receipt.Type, ClientRefused>;

  /** Stop or continue the run at the cursor that the client shows at this moment. */
  readonly control: (
    action: ControlAction,
    step: Execution,
  ) => Effect.Effect<typeof Receipt.Type, ClientRefused>;
};

/** Bind a client to one listener and the account behind it. */
type Actor = {
  /** Supply the address and the token of the listener. */
  readonly server: Connection;

  /** Name the account. */
  readonly actorId: string;
};

/** Run one command of the Tessera CLI against a server and give its JSON reply. */
export type CommandLine = (server: Connection, args: string[]) => Effect.Effect<unknown>;

/** Open a terminal in a directory. */
export type OpenTerminal = (directory: string) => Effect.Effect<CommandLine, never, Scope.Scope>;

/** Run one command in a child process. A refusal arrives on the error stream. */
const childReply = Effect.fn(
  /** Read the one line of the reply, then the exit status of the process. */
  function* readReply(server: Connection, args: string[], directory: string) {
    const child = yield* terminal(server, args, directory);

    const line = yield* child.next;

    const { code, stderr } = yield* child.exit;

    if (code === 0) {
      return line;
    }

    const refusal: unknown = JSON.parse(stderr);

    return refusal;
  },
  Effect.scoped,
);

/** Run every command in a child process of its own. */
export const childTerminal: OpenTerminal = (directory) =>
  Effect.succeed((server, args) => childReply(server, args, directory));

/** Run every command in one temporary Orca terminal. Use it only when `TESSERA_TEST_ORCA` is set. */
export const orcaWindow: OpenTerminal = Effect.fn(function* (directory: string) {
  const runtime = yield* orca(directory);

  return yield* orcaTerminal(runtime, directory);
}, Effect.orDie);

/** Work through the command line. Its approval names the issue record that `source` showed. */
function terminalClient(call: CommandLine, { server, actorId }: Actor, note: Note): TerminalClient {
  const project = ["--project", owner.projectId];

  /** Send one command for this account and record it, a decision under the name of its action. */
  function send(command: string, options: string[], name = command) {
    const sent: SentCommand = {
      client: "terminal",
      actorId,
      command: name,
    };

    return recorded(note, sent, call(server, [command, ...options]));
  }

  /** Name the execution on the command line. */
  function target({ runId, executionId }: Execution) {
    return [...project, "--run", runId, "--execution", executionId];
  }

  /** Name the account and the request on the command line. */
  function identity(verb: string, step: Execution) {
    return ["--actor", actorId, "--request", requestKey(verb, step)];
  }

  /** Name the plan and the cursor on the command line. The server refuses an outdated cursor. */
  function shown({ cursor, digest }: Ticket) {
    return ["--cursor", String(cursor), "--digest", digest];
  }

  /** Show the digest of the issue record behind the run. */
  const source = Effect.fn(function* (step: Execution) {
    const { sourceDigest } = yield* ask(send("source", target(step)), decodeSource);

    return sourceDigest;
  });

  /** Decide on the plan that the command line shows at this moment. */
  const decide = Effect.fn(function* (action: PlanDecision, step: Execution, basis: string[]) {
    const { ticket } = yield* ask(send("plan", target(step)), decodeTicket);

    const identified = [...target(step), ...identity(action, step), ...shown(ticket)];

    const options = [...identified, "--action", action, ...basis];

    return yield* ask(send("decide", options, action), decodeReceipt);
  });

  /** Approve the plan together with the issue record that the command line shows. */
  const approve = Effect.fn(function* (step: Execution) {
    return yield* decide("approve", step, ["--source-digest", yield* source(step)]);
  });

  /** Refuse the plan. The server accepts a source only with an approval. */
  function reject(step: Execution) {
    return decide("reject", step, []);
  }

  /** Stop or continue the run at the cursor that the command line shows at this moment. */
  const control = Effect.fn(function* (action: ControlAction, step: Execution) {
    const { ticket } = yield* ask(send("status", target(step)), decodeTicket);

    // A run can pause more than once, so the key also holds the cursor.
    const request = identity(`${action}-${ticket.cursor}`, step);

    const options = [...target(step), ...request, ...shown(ticket)];

    return yield* ask(send(action, options), decodeReceipt);
  });

  return {
    source,
    approve,
    reject,
    control,

    /** Start the guided run from the issue. */
    start: (step, issue) => {
      const selection = ["--task", taskId, "--profile", "guided", "--issue", issue];

      const options = [...target(step), ...identity("start", step), ...selection];

      return ask(send("start", options), decodeReceipt);
    },

    /** Read the bytes that the owner stored under this digest. */
    read: ({ ownerId, digest }) => {
      const options = [...project, "--owner", ownerId, "--digest", digest];

      return ask(send("evidence", options), decodeEvidence).pipe(Effect.map(evidenceBytes));
    },
  };
}

/**
 * Work through the OpenCode plugin. It has no command that shows the source, see
 * `api/opencode-client.ts`. Its approval therefore names the issue record that `readSource` shows,
 * which has to read with the access of the same account.
 */
const pluginClient = Effect.fn(function* (
  directory: string,
  { server, actorId }: Actor,
  readSource: TerminalClient["source"],
  note: Note,
) {
  const scope = {
    projectId: owner.projectId,
    actorId,
  };

  const { call } = yield* openCode(server, scope, directory);

  /** Send one command for this account and record it, a decision under the name of its action. */
  function send(command: string, input: unknown, name = command) {
    const sent: SentCommand = {
      client: "plugin",
      actorId,
      command: name,
    };

    return recorded(note, sent, call(command, input));
  }

  /** Approve the plan that the plugin shows, together with the issue record of `readSource`. */
  const approve = Effect.fn(function* (step: Execution) {
    const run = Struct.pick(step, ["runId", "executionId"]);

    const { ticket } = yield* ask(send("plan", run), decodeTicket);

    const decision = {
      ...run,
      requestId: requestKey("approve", step),
      action: "approve",
      digest: ticket.digest,
      expectedVersion: ticket.cursor,
      sourceDigest: yield* readSource(step),
    };

    return yield* ask(send("decide", decision, decision.action), decodeReceipt);
  });

  const client: Client = {
    approve,

    /** Start the guided run from the issue. */
    start: (step, issue) => {
      const command = {
        ...Struct.pick(step, ["runId", "executionId"]),
        taskId,
        profile: "guided",
        requestId: requestKey("start", step),
        issue,
      };

      return ask(send("start", command), decodeReceipt);
    },

    /** Read the bytes that the owner stored under this digest. */
    read: ({ ownerId, digest }) => {
      const stored = {
        ownerId,
        digest,
      };

      return ask(send("evidence", stored), decodeEvidence).pipe(Effect.map(evidenceBytes));
    },
  };

  return client;
});

/** Name the client that starts the run. The other one approves it. */
export type Direction =
  /** Start from the command line and approve through the OpenCode plugin. */
  | "terminal"
  /** Start through the OpenCode plugin and approve from the command line. */
  | "plugin";

/** Name the two accounts that work on a run. */
type Actors = {
  /** Supply the account that starts the run in both directions. */
  readonly operator: Actor;

  /** Supply the account that approves it in both directions. */
  readonly approver: Actor;
};

/** Supply the command line for both accounts. */
type Terminals = {
  /** Work for the account that starts the run. */
  readonly operator: TerminalClient;

  /** Work for the account that approves it. */
  readonly approver: TerminalClient;
};

/** Divide the work on one run between two clients. */
type ClientPair = {
  /** Start the run with this client. */
  readonly starting: Client;

  /** Approve its plan with this client. */
  readonly deciding: Client;
};

/** Start from the command line and open the plugin for the approver. */
const openWithPluginApprover = Effect.fn(function* (
  directory: string,
  { approver }: Actors,
  terminals: Terminals,
  note: Note,
) {
  const pair: ClientPair = {
    starting: terminals.operator,
    deciding: yield* pluginClient(directory, approver, terminals.approver.source, note),
  };

  return pair;
});

/** Open the plugin for the operator and approve from the command line. */
const openWithPluginStarter = Effect.fn(function* (
  directory: string,
  { operator }: Actors,
  terminals: Terminals,
  note: Note,
) {
  const pair: ClientPair = {
    starting: yield* pluginClient(directory, operator, terminals.operator.source, note),
    deciding: terminals.approver,
  };

  return pair;
});

/** Open the command line for both accounts and the plugin for the one that the direction names. */
export const openClients = Effect.fn(function* (
  directory: string,
  direction: Direction,
  openTerminal: OpenTerminal,
  actors: Actors,
) {
  const sent: SentCommand[] = [];

  /** Send every command at once until a test asks for something else. */
  let hold: HoldCommand = () => Promise.resolve();

  /** Wait as long as a test holds the command, then put it behind every earlier one. */
  const note = Effect.fn(function* (command: SentCommand) {
    /** Ask the present choice of the test about this command. */
    function waitForRelease() {
      return hold(command);
    }

    yield* Effect.promise(waitForRelease);

    sent.push(command);
  });

  const call = yield* openTerminal(directory);

  const terminals: Terminals = {
    operator: terminalClient(call, actors.operator, note),
    approver: terminalClient(call, actors.approver, note),
  };

  const openPair = direction === "terminal" ? openWithPluginApprover : openWithPluginStarter;

  const pair = yield* openPair(directory, actors, terminals, note);

  return {
    ...pair,

    /**
     * Stop or continue a run as the operator, whom alone the server lets do this. The plugin has no
     * such command. A refusal fails with `ClientRefused`, whose reply holds the reason.
     */
    control: terminals.operator.control,

    /**
     * Reject a plan on the command line of the approver in both directions, so that a test can send
     * it together with the approval of the plugin. A refusal fails with `ClientRefused`.
     */
    rejectPlan: terminals.approver.reject,

    /** List what the clients sent so far, in this order. A refused command counts too. */
    sentCommands: () => [...sent],

    /**
     * Hold every later command as long as the test wants. A client reads the plan before it sends a
     * decision, so two held decisions rest on the same state, and the test fixes their order.
     */
    holdCommands(next: HoldCommand) {
      hold = next;
    },
  };
});

/**
 * Read the evidence through both clients, which must show the same bytes.
 * @param first Client that reads first.
 * @param second Client that repeats the read.
 * @param reference Evidence to read.
 * @returns The bytes. It fails with `ClientsDisagreed` if the clients show different ones.
 */
export const readTwice = Effect.fn(function* (first: Client, second: Client, reference: Reference) {
  const bytes = yield* first.read(reference);

  const repeated = yield* second.read(reference);

  const isSame = Buffer.from(bytes).equals(repeated);
  if (!isSame) {
    return yield* Effect.fail(
      new ClientsDisagreed({
        reference,
      }),
    );
  }

  return bytes;
});
