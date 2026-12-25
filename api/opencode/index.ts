import { Plugin } from "@opencode/plugin";
import type { CommandEditor } from "@opencode/plugin/promise/command";

const commands = {
  profile: "Resolve a task and optional profile.",
  start: "Start with task, run, execution and request IDs. Repeat the same input to recover.",
  attach: "Read execution status and one progress frame, optionally after an event ID.",
  plan: "Read the frozen plan and approval ticket.",
  decide: "Approve or reject a digest at the expected version with a new request ID.",
  evidence: "Read authorized evidence by owner and digest.",
  pending: "List the questions and permission requests that wait in a run and execution.",
  answer:
    "Reply to one pending decision with its seen digest and a request ID. Repeat the same input to recover.",
};

const unavailable = {
  error: "unavailable",
};

/** Associate each pending exchange ID with its reply callback. */
type Pending = Map<string, (result: unknown) => void>;

/** Send a command, reporting unavailability on disconnection, send failure, or a 12-second timeout. */
function exchange(pending: Pending, directory: string, command: string, text: string) {
  return new Promise<unknown>(
    /** Assign a fresh UUID, register a timed reply callback, and send the command. */
    function sendHostRequest(resolve) {
      const send = process.send;

      if (!send) {
        return resolve(unavailable);
      }

      if (!process.connected) {
        return resolve(unavailable);
      }

      // Exchange IDs live only on this connection. The requestId inside text survives reload.
      const id = crypto.randomUUID();

      const timer = setTimeout(
        /** Complete the exchange as unavailable after 12 seconds without a reply. */
        function expirePendingExchange() {
          return finish(unavailable);
        },
        12000,
      );

      /** Cancel the timer, remove the pending exchange, and deliver the reply. */
      function finish(result: unknown) {
        clearTimeout(timer);

        pending.delete(id);

        resolve(result);
      }

      pending.set(id, finish);

      send.call(
        process,
        {
          id,
          directory,
          command,
          text,
        },
        /** Complete the exchange as unavailable if sending the command fails. */
        function reportCommandSendFailure(error) {
          if (error) {
            finish(unavailable);
          }
        },
      );
    },
  );
}

/** Open a host channel that matches replies and closes on disconnection. */
function channel() {
  const pending: Pending = new Map();

  let active = true;

  /** Deliver well-formed replies to matching pending exchanges and ignore other messages. */
  function receive(message: unknown) {
    /** Require an object that carries a reply identifier. */
    function hasReplyId(candidate: typeof message): candidate is Record<"id", unknown> {
      return typeof candidate === "object" && candidate !== null && "id" in candidate;
    }

    if (!hasReplyId(message)) {
      return;
    }

    const id = message.id;

    if (typeof id !== "string") {
      return;
    }

    /** A reply may include an explicit undefined result. */
    function carriesResult(value: object): value is Record<"result", unknown> {
      return "result" in value;
    }

    if (!carriesResult(message)) {
      return;
    }

    pending.get(id)?.(message.result);
  }

  /** Stop forwarding commands, remove listeners, and complete pending exchanges as unavailable. */
  function close() {
    active = false;

    process.off("message", receive);

    process.off("disconnect", close);

    for (const finish of pending.values()) {
      finish(unavailable);
    }
  }

  /** Send commands while the channel remains active; otherwise report unavailability. */
  function send(directory: string, command: string, text: string) {
    return active ? exchange(pending, directory, command, text) : unavailable;
  }

  process.on("message", receive);

  process.on("disconnect", close);

  return {
    send,
    close,
  };
}

/** Receive controls to send commands and close the host channel. */
type Bridge = ReturnType<typeof channel>;

/** Deny commands for a session outside the plugin's current workspace. */
function foreignSession() {
  return {
    error: "forbidden",
  };
}

/** Only plain-text requests can be forwarded over the host bridge. */
function unsupportedPrompt() {
  return {
    error: "invalid",
  };
}

/** Name the way to supply a file, and leave out its name and content. */
function unsupportedFile() {
  return {
    ...unsupportedPrompt(),
    reason:
      "Attached files are not sent. Store each file with `tessera import` in a terminal and start with its reference in `inputs`.",
  };
}

/** Forbid directory mismatches and forward commands only for the plugin's workspace. */
async function invoke(
  ctx: Plugin.Context,
  bridge: Bridge,
  sessionID: string,
  command: string,
  text: string,
) {
  const session = await ctx.session.get({
    sessionID,
  });

  const directory = session.location.directory;

  if (directory !== ctx.location.directory) {
    return foreignSession();
  }

  return bridge.send(directory, command, text);
}

/** Register Tessera commands and return controls for removing them. */
function register(ctx: Plugin.Context, bridge: Bridge) {
  /** Add all eight Tessera commands with descriptions and session-specific actions. */
  function addTesseraCommands(editor: CommandEditor) {
    for (const [command, description] of Object.entries(commands)) {
      editor.add({
        name: "tessera-" + command,
        description,

        /** Queue a synthetic JSON reply without starting a model turn. */
        async execute({ sessionID, prompt }) {
          const { files, agents, skills, text } = prompt;

          /** The prompt includes at least one agent or skill. */
          function hasAgentsOrSkills() {
            return agents?.length || skills?.length;
          }

          /** Refuse everything but plain text, and forward the text of any other prompt. */
          function answerPrompt() {
            if (files?.length) {
              return unsupportedFile();
            }

            if (hasAgentsOrSkills()) {
              return unsupportedPrompt();
            }

            return invoke(ctx, bridge, sessionID, command, text);
          }

          const result = await answerPrompt();

          // Queue the result for this session without starting a model turn.
          await ctx.session.synthetic({
            sessionID,
            text: JSON.stringify(result),
            resume: false,
          });
        },
      });
    }
  }

  return ctx.command.transform(addTesseraCommands);
}

/** Register commands only in enabled hosts with messaging and return cleanup controls. */
async function setup(ctx: Plugin.Context) {
  /** The integration flag differs from one or the process lacks messaging support. */
  function isDisabledOrCannotSend() {
    return process.env.TESSERA_OPENCODE !== "1" || !process.send;
  }

  if (isDisabledOrCannotSend()) {
    return;
  }

  const bridge = channel();

  /** Close the bridge and rethrow the original registration error. */
  function closeBridgeOnRegistrationFailure(error: unknown): never {
    bridge.close();

    throw error;
  }

  const registration = await register(ctx, bridge).catch(closeBridgeOnRegistrationFailure);

  return (
    /** Close the host channel before removing the registered commands. */
    function removeTesseraCommands() {
      bridge.close();

      return registration.dispose();
    }
  );
}

export default Plugin.define({
  id: "tessera",
  setup,
});
