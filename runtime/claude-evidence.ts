import { open } from "node:fs/promises";
import { Effect } from "effect";
import { hasNodeCode } from "../node-error.ts";
import { type Ending, readEnding } from "./claude-events.ts";
import { type ChildIdentity, type ChildSpec, sessionFile } from "./claude-process.ts";
import { type ObservationResult, RuntimeFailure } from "./runtime.ts";

/** Receive the session whose event file is read, with the tools that it may name. */
type ReadSession = Pick<ChildSpec, "stateDirectory" | "session" | "tools">;

/** Receive what the row of a session says about a stop. */
type SavedStop = {
  /** Tell whether somebody asked Tessera to stop the session. */
  readonly stopping: boolean;

  /** Receive the process of the session, or null if it was never saved. */
  readonly identity: ChildIdentity | null;
};

/** Refuse an event file that is too large to be read. */
const oversized = new RuntimeFailure({
  reason: "InvalidReport",
});

/** Report that the runtime cannot do this, without the cause, which can quote a path. */
function unavailable() {
  return new RuntimeFailure({
    reason: "Unavailable",
  });
}

/** Limit the event file of a session, in bytes. */
const eventLimit = 32 * 1024 * 1024;

/** Read a file up to its present size. The child can still append to it. */
async function readBounded(path: string) {
  const file = await open(path, "r");

  try {
    const { size } = await file.stat();

    if (size > eventLimit) {
      throw oversized;
    }

    // A read into an empty buffer can be refused.
    if (size === 0) {
      return "";
    }

    const { buffer, bytesRead } = await file.read(Buffer.alloc(size), 0, size, 0);

    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
}

/** Keep the refusal of a large file and hide any other cause, which can quote a path. */
function readFailure(cause: unknown) {
  return cause === oversized ? oversized : unavailable();
}

/** Read the text of an event file. */
function readEvents(path: string) {
  /** Treat a missing file as an empty one, because both say nothing about the session. */
  async function readExisting() {
    try {
      return await readBounded(path);
    } catch (cause) {
      if (hasNodeCode(cause, "ENOENT")) {
        return "";
      }

      throw cause;
    }
  }

  return Effect.tryPromise({
    try: readExisting,
    catch: readFailure,
  });
}

/**
 * Read what the event file says about the end of a session. A missing file says nothing.
 * @param child The session and its configured tools.
 * @returns The end, or `InvalidReport` for a file that is too large to be read.
 */
export function readSessionEnding(child: ReadSession): Effect.Effect<Ending, RuntimeFailure> {
  const { session, tools } = child;

  /** Judge the text for this session and its tools. */
  function judgeText(text: string) {
    return readEnding(text, {
      session,
      tools,
    });
  }

  return Effect.map(readEvents(sessionFile(child, "out")), judgeText);
}

/**
 * Report a state that has no reference.
 * @param state Any state but the completed one, which names its proof.
 * @returns The state as an observation.
 */
export function stateOnly(
  state: Exclude<ObservationResult["state"], "completed">,
): ObservationResult {
  return {
    state,
  };
}

/**
 * Read an end that counts even while the child lives.
 * @param ending What the event file says.
 * @param stop What the row says about a stop.
 * @returns The completed or the cancelled state, or null if the file proves neither.
 */
export function provenEnd(ending: Ending, { stopping }: SavedStop): ObservationResult | null {
  if (ending.state === "completed") {
    return ending;
  }

  const isCancelled = ending.state === "cancelled" && stopping;

  return isCancelled ? stateOnly("cancelled") : null;
}

/**
 * Judge a session whose child has gone.
 * @param ending What the event file says after the child has gone.
 * @param saved What the row says about a stop, read after the file.
 * @returns The final state, or `unknown` if nothing proves how the session ended.
 */
export function judgeGone(ending: Ending, saved: SavedStop): ObservationResult {
  const proven = provenEnd(ending, saved);

  if (proven) {
    return proven;
  }

  // An interrupt that nobody asked Tessera for also ends here.
  if (ending.state !== "open") {
    return stateOnly("failed");
  }

  // Without a saved identity the search could have missed the child.
  const wasStopped = saved.stopping && saved.identity !== null;

  return stateOnly(wasStopped ? "cancelled" : "unknown");
}
