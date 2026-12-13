import { Effect, Schema as S, Stdio, Stream } from "effect";
import { CliError } from "effect/cli";
import { cursor, cursorPosition, type ProgressFrame, type RunKey } from "../events/progress.ts";
import { client, disconnected, failure } from "./client.ts";

/** Decode flags before path interpolation or submission with the server's input schemas. */
export function input<A>(schema: S.ConstraintDecoder<A>, value: unknown) {
  return S.decodeUnknownEffect(schema)(value).pipe(Effect.mapError(() => "invalid" as const));
}

const write = Effect.fn(function* (value: unknown, channel: "stdout" | "stderr") {
  const io = yield* Stdio.Stdio;
  const line = JSON.stringify(value) + "\n";

  yield* Stream.run(Stream.succeed(line), io[channel]());
});

/** Do not print rejected arguments, request headers, response bodies or transport diagnostics. */
export const report = Effect.fn(function* (cause: unknown) {
  const { code, error } = failure(CliError.isCliError(cause) ? "invalid" : cause);

  yield* write({ error }, "stderr");
  process.exitCode = code;
});

/** Retry the same encoded command identity once, before writing any result. */
export function reply<A, E>(request: Effect.Effect<A, E>) {
  return request.pipe(
    Effect.retry({ times: 1, while: disconnected }),
    Effect.flatMap((result) => write(result, "stdout")),
  );
}

function classify(run: RunKey, last: number | undefined, frame: ProgressFrame) {
  if (frame.event === "ready") return "ready";

  const { data, id } = frame;
  if (id !== cursor(data, data.sequence) || id !== cursor(run, data.sequence)) return "invalid";

  if (frame.event === "snapshot") return frame.data.cursor === id ? "apply" : "invalid";
  if (last !== undefined && data.sequence <= last) return "duplicate";

  return last !== undefined && data.sequence === last + 1 ? "apply" : "gap";
}

function reconnect(error: unknown) {
  return error === "closed" || error === "gap" || disconnected(error);
}

/** Resume from the last completed write. A closed connection is never a successful run result. */
export const watch = Effect.fn(function* (run: RunKey, after?: string) {
  let last = after === undefined ? undefined : cursorPosition(run, after);
  if (after !== undefined && last === undefined) return yield* Effect.fail("invalid");

  const api = yield* client;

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
    if (frame.event !== "ready") last = frame.data.sequence;
  });

  const attach = Effect.gen(function* () {
    const headers = last === undefined ? {} : { "last-event-id": cursor(run, last) };
    const events = yield* api.events({ params: run, headers });

    yield* Stream.runForEach(events, emit);
    return yield* Effect.fail("closed");
  });

  yield* attach.pipe(Effect.retry({ times: 1, while: reconnect }));
});
