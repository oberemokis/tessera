import { Plugin } from "@opencode/plugin";

const commands = {
  profile: "Resolve a task and optional profile.",
  start: "Start with task, run, execution and request IDs. Repeat the same input to recover.",
  attach: "Read execution status and one progress frame, optionally after an event ID.",
  plan: "Read the frozen plan and approval ticket.",
  decide: "Approve or reject a digest at the expected version with a new request ID.",
  evidence: "Read authorized evidence by owner and digest.",
};

const unavailable = { error: "unavailable" };

type Pending = Map<string, (result: unknown) => void>;

function exchange(pending: Pending, directory: string, command: string, text: string) {
  return new Promise<unknown>((resolve) => {
    if (!process.send || !process.connected) return resolve(unavailable);

    // Exchange IDs live only on this connection. The requestId inside text survives reload.
    const id = crypto.randomUUID();
    const timer = setTimeout(() => finish(unavailable), 12000);

    function finish(result: unknown) {
      clearTimeout(timer);
      pending.delete(id);
      resolve(result);
    }

    pending.set(id, finish);
    process.send({ id, directory, command, text }, (error) => {
      if (error) finish(unavailable);
    });
  });
}

function channel() {
  const pending: Pending = new Map();
  let active = true;

  function receive(message: unknown) {
    if (typeof message !== "object" || message === null || !("id" in message)) return;
    if (typeof message.id !== "string" || !("result" in message)) return;

    pending.get(message.id)?.(message.result);
  }

  function close() {
    active = false;
    process.off("message", receive);
    process.off("disconnect", close);

    for (const finish of pending.values()) finish(unavailable);
  }

  function send(directory: string, command: string, text: string) {
    return active ? exchange(pending, directory, command, text) : unavailable;
  }

  process.on("message", receive);
  process.on("disconnect", close);

  return { send, close };
}

type Bridge = ReturnType<typeof channel>;

async function invoke(
  ctx: Plugin.Context,
  bridge: Bridge,
  sessionID: string,
  command: string,
  text: string,
) {
  const session = await ctx.session.get({ sessionID });
  const directory = session.location.directory;

  if (directory !== ctx.location.directory) return { error: "forbidden" };

  return bridge.send(directory, command, text);
}

function register(ctx: Plugin.Context, bridge: Bridge) {
  return ctx.command.transform((editor) => {
    for (const [command, description] of Object.entries(commands)) {
      editor.add({
        name: "tessera-" + command,
        description,
        async execute({ sessionID, prompt }) {
          const { files, agents, skills, text } = prompt;
          const result =
            files?.length || agents?.length || skills?.length
              ? { error: "invalid" }
              : await invoke(ctx, bridge, sessionID, command, text);

          // Queue the result for this session without starting a model turn.
          await ctx.session.synthetic({ sessionID, text: JSON.stringify(result), resume: false });
        },
      });
    }
  });
}

async function setup(ctx: Plugin.Context) {
  if (process.env.TESSERA_OPENCODE !== "1" || !process.send) return;

  const bridge = channel();
  const registration = await register(ctx, bridge).catch((error: unknown) => {
    bridge.close();
    throw error;
  });

  return () => {
    bridge.close();
    return registration.dispose();
  };
}

export default Plugin.define({ id: "tessera", setup });
