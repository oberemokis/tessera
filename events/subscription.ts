import { Effect, Stream } from "effect";
import { type Change, cursor, type ProgressFrame, resumeAfter, type Snapshot } from "./progress.ts";

const replayWindow = 32;
const pageSize = 8;

type Failure = { readonly _tag: "Denied" | "Missing" | "Unavailable" };

/** A request-scoped reader. Check the run before lookup and all members before disclosure. */
export type ProgressSource = {
  readonly head: (previous?: Snapshot) => Effect.Effect<Snapshot, Failure>;
  readonly page: (after: number, through: number) => Effect.Effect<readonly Change[], Failure>;
  readonly check: (view?: Snapshot, audit?: "open" | number) => Effect.Effect<void, Failure>;
};

type Subscription = {
  readonly head: Snapshot;
  readonly after: number;
  readonly pending: readonly ProgressFrame[];
};

function refresh(head: Snapshot): Subscription {
  const frame = { event: "snapshot", id: head.cursor, data: head } as const;

  return { head, after: head.sequence, pending: [frame] };
}

function resume(head: Snapshot, after: number): Subscription {
  if (head.sequence - after > replayWindow) return refresh(head);

  // Flush an idle attachment without acknowledging any additional position.
  if (after === head.sequence) return { head, after, pending: [{ event: "ready", data: {} }] };

  return { head, after, pending: [] };
}

function notification(data: Change): ProgressFrame {
  return { event: "progress", id: cursor(data, data.sequence), data };
}

function belongsTo(head: Snapshot, change: Change, expected: number) {
  return (
    change.projectId === head.projectId &&
    change.runId === head.runId &&
    change.sequence === expected &&
    head.executions.some(({ executionId }) => executionId === change.executionId)
  );
}

const replay = Effect.fn(function* (source: ProgressSource, head: Snapshot, after: number) {
  const through = Math.min(head.sequence, after + pageSize);
  const changes = yield* source.page(after, through);

  // Never acknowledge a later row across a gap in the ordered journal.
  if (
    changes.length !== through - after ||
    !changes.every((row, i) => belongsTo(head, row, after + i + 1))
  ) {
    return refresh(yield* snapshot(source));
  }

  return { head, after, pending: changes.map(notification) };
});

const refill = Effect.fn(function* (source: ProgressSource, state: Subscription) {
  let { head } = state;
  const { after } = state;

  yield* source.check(head);

  while (after === head.sequence) {
    yield* Effect.sleep("250 millis");
    yield* source.check(head);

    head = yield* source.head(head);
    yield* source.check(head);
  }

  // Only an attaching cursor expires. A live reader drains even a large commit in pages.
  if (head.sequence < after) return refresh(head);

  return yield* replay(source, head, after);
});

const pull = Effect.fn(function* (source: ProgressSource, state: Subscription) {
  const batch = state.pending.length ? state : yield* refill(source, state);
  const [frame, ...pending] = batch.pending;
  if (!frame) return undefined;

  const after = frame.event === "progress" ? frame.data.sequence : batch.head.sequence;
  const next = { head: batch.head, after, pending };

  // No prefetch across this check: lend exactly one frame to the HTTP writer.
  yield* source.check(batch.head, after);

  return [frame, next] as const;
});

/** Authorize a consistent projection before exposing its version, including on reconnect. */
export const snapshot = Effect.fn(function* (source: ProgressSource) {
  yield* source.check();

  const head = yield* source.head();
  yield* source.check(head, "open");

  return head;
});

/** Use one journal reader for replay and live delivery. Closing it owns no execution work. */
export const subscribe = Effect.fn(function* (source: ProgressSource, lastId?: string) {
  const head = yield* snapshot(source);
  const after = lastId === undefined ? head.sequence : resumeAfter(head, lastId);
  if (after === undefined) return yield* Effect.fail({ _tag: "InvalidCursor" } as const);

  const initial = lastId === undefined ? refresh(head) : resume(head, after);

  // After HTTP headers, denial or unavailable verification ends the stream without a payload.
  return Stream.unfold(initial, (state) =>
    pull(source, state).pipe(Effect.orElseSucceed(() => undefined)),
  );
});
