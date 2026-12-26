import { Effect, Schema as S, Stdio, Stream } from "effect";
import { CliError } from "effect/cli";
import {
  cursor,
  cursorPosition,
  mismatchedCursor,
  type ProgressFrame,
  type RunKey,
} from "../events/progress.ts";
import { client, disconnected, failure, invalidInput, progressHeaders } from "./client.ts";
import { escapeTerminalText } from "./terminal-text.ts";

/** Decode flags before path interpolation or submission with the server's input schemas. */
export function input<A>(schema: S.ConstraintDecoder<A>, value: unknown) {
  return S.decodeUnknownEffect(schema)(value).pipe(Effect.mapError(invalidInput));
}

/** Write one newline-terminated JSON line to the chosen output channel. */
const write = Effect.fn(function* (
  value: unknown,
  channel:
    /** Send successful command replies and progress frames to standard output. */
    | "stdout"
    /** Send sanitized command errors to standard error. */
    | "stderr",
) {
  const io = yield* Stdio.Stdio;

  const line = escapeTerminalText(JSON.stringify(value)) + "\n";

  yield* Stream.run(Stream.succeed(line), io[channel]());
});

/** Do not print rejected arguments, request headers, response bodies or transport diagnostics. */
export const report = Effect.fn(function* (cause: unknown) {
  const { code, error } = failure(CliError.isCliError(cause) ? "invalid" : cause);

  yield* write(
    {
      error,
    },
    "stderr",
  );

  process.exitCode = code;
});

/** Retry the same encoded command identity once, before writing any result. */
export function reply<A, E>(request: Effect.Effect<A, E>) {
  /** Write the successful command reply as JSON to standard output. */
  function writeCommandReply(result: A) {
    return write(result, "stdout");
  }

  return request.pipe(
    Effect.retry({
      times: 1,
      while: disconnected,
    }),
    Effect.flatMap(writeCommandReply),
  );
}

/** Distinguish readiness, applicable updates, cursor mismatches, duplicate events, and sequence gaps. */
function classify(
  run: RunKey,
  last:
    /** Supply the last known sequence number for this run. */
    | number
    /** Indicate that the watcher has no known sequence position. */
    | undefined,
  frame: ProgressFrame,
) {
  if (frame.event === "ready") {
    return "ready";
  }

  const { data, id } = frame;

  if (mismatchedCursor(run, data, id)) {
    return "invalid";
  }

  if (frame.event === "snapshot") {
    return frame.data.cursor === id ? "apply" : "invalid";
  }

  /** The event sequence matches or precedes the last known sequence. */
  function repeatsOrPrecedesLastSequence() {
    return last !== undefined && data.sequence <= last;
  }

  if (repeatsOrPrecedesLastSequence()) {
    return "duplicate";
  }

  /** The event sequence exceeds the last known sequence by exactly one. */
  function immediatelyFollowsLastSequence() {
    return last !== undefined && data.sequence === last + 1;
  }

  return immediatelyFollowsLastSequence() ? "apply" : "gap";
}

/** Recognize stream closure, sequence gaps, and disconnections as reasons to reconnect. */
function reconnect(error: unknown) {
  return error === "closed" || error === "gap" || disconnected(error);
}

/** Resume from the last completed write. A closed connection is never a successful run result. */
export const watch = Effect.fn(function* (run: RunKey, after?: string) {
  let last = after === undefined ? undefined : cursorPosition(run, after);

  /** The caller supplies a cursor that yields no position for this run. */
  function hasInvalidResumeCursor() {
    return after !== undefined && last === undefined;
  }

  if (hasInvalidResumeCursor()) {
    return yield* Effect.fail("invalid");
  }

  const api = yield* client;

  /** Write accepted frames, skip duplicates, reject invalid cursors, and clear progress on gaps. */
  const emit = Effect.fn(function* (frame: ProgressFrame) {
    switch (classify(run, last, frame)) {
      case "duplicate":
        return;
      case "invalid":
        return yield* Effect.fail("protocol");
      case "gap":
        // Omit Last-Event-ID on the next attachment to request a fresh snapshot.
        last = undefined;
        return yield* Effect.fail("gap");
    }

    yield* write(frame, "stdout");

    if (frame.event !== "ready") {
      last = frame.data.sequence;
    }
  });

  /** Stream events using any saved cursor and report closure as a failure. */
  const attach = Effect.gen(function* () {
    const position = last === undefined ? undefined : cursor(run, last);

    const headers = progressHeaders(position);

    const events = yield* api.events({
      params: run,
      headers,
    });

    yield* Stream.runForEach(events, emit);

    return yield* Effect.fail("closed");
  });

  yield* attach.pipe(
    Effect.retry({
      times: 1,
      while: reconnect,
    }),
  );
});
