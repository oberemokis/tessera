import { Effect, Stream } from "effect";
import { type Change, cursor, type ProgressFrame, resumeAfter, type Snapshot } from "./progress.ts";

/** Most missed changes a resuming client may replay instead of receiving a new snapshot. */
const replayWindow = 32;

/** Most changes to request from the journal at once. */
const pageSize = 8;

/** Pause between checks for a new commit while the client is up to date. */
const pollInterval = "250 millis";

/** Progress reads can fail through access denial, missing data, or unavailability. */
type Failure = {
  /** Distinguish access denial from missing data or an unavailable operation. */
  readonly _tag:
    /** The reader denies access to the requested run progress. */
    | "Denied"
    /** The reader cannot find the requested progress data. */
    | "Missing"
    /** The reader reports that the requested operation is unavailable. */
    | "Unavailable";
};

/** A request-scoped reader. Check the run before lookup and all members before disclosure. */
export type ProgressSource = {
  /** Read the latest run snapshot. A reader may return the previous one if the run did not advance. */
  readonly head: (previous?: Snapshot) => Effect.Effect<Snapshot, Failure>;

  /** Request changes between sequence numbers, excluding the start and including the end. */
  readonly page: (after: number, through: number) => Effect.Effect<readonly Change[], Failure>;

  /** Check run or snapshot access, optionally auditing stream opening or frame delivery. */
  readonly check: (
    view?: Snapshot,
    audit?:
      /** Request an access audit when opening the progress stream. */
      | "open"
      /** Specify the sequence number to audit before delivering a frame. */
      | number,
  ) => Effect.Effect<void, Failure>;
};

/** Track the latest snapshot, replay position, and frames awaiting delivery. */
type Subscription = {
  /** Keep the latest snapshot known to this subscription. */
  readonly head: Snapshot;

  /** Record the sequence after which the subscription requests changes. */
  readonly after: number;

  /** Keep the remaining frames in delivery order. */
  readonly pending: readonly ProgressFrame[];
};

/** Reset replay to the current sequence and queue only the snapshot frame. */
function refresh(head: Snapshot): Subscription {
  const frame = {
    event: "snapshot",
    id: head.cursor,
    data: head,
  } as const;

  return {
    head,
    after: head.sequence,
    pending: [frame],
  };
}

/** Flush an idle attachment without acknowledging any additional position. */
function ready(head: Snapshot, after: number): Subscription {
  return {
    head,
    after,
    pending: [
      {
        event: "ready",
        data: {},
      },
    ],
  };
}

/** Request the first missing page before publishing any progress frames. */
function pendingReplay(head: Snapshot, after: number): Subscription {
  return {
    head,
    after,
    pending: [],
  };
}

/** Refresh beyond the replay window, signal readiness when current, otherwise prepare replay. */
function resume(head: Snapshot, after: number): Subscription {
  if (head.sequence - after > replayWindow) {
    return refresh(head);
  }

  return after === head.sequence ? ready(head, after) : pendingReplay(head, after);
}

/** Create a progress frame with the change's run cursor as its ID. */
function notification(data: Change): ProgressFrame {
  return {
    event: "progress",
    id: cursor(data, data.sequence),
    data,
  };
}

/** Verify that the change matches the project, run, expected sequence, and a listed execution. */
function belongsTo(head: Snapshot, change: Change, expected: number) {
  /** Compare one snapshot execution ID with the change's execution ID. */
  function matchesChangeExecution({ executionId }: Snapshot["executions"][number]) {
    return executionId === change.executionId;
  }

  return (
    change.projectId === head.projectId &&
    change.runId === head.runId &&
    change.sequence === expected &&
    head.executions.some(matchesChangeExecution)
  );
}

/** Queue one page of consecutive changes or refresh the snapshot on any mismatch. */
const replay = Effect.fn(function* (source: ProgressSource, head: Snapshot, after: number) {
  const through = Math.min(head.sequence, after + pageSize);

  const changes = yield* source.page(after, through);

  /** Verify one change's project, run, execution membership, and sequence at its page position. */
  function matchesExpectedReplayChange(change: Change, index: number) {
    return belongsTo(head, change, after + index + 1);
  }

  /** The page violates length, project, run, sequence, or execution membership requirements. */
  function hasInvalidReplayPage() {
    return changes.length !== through - after || !changes.every(matchesExpectedReplayChange);
  }

  // Never acknowledge a later row across a gap in the ordered journal.
  if (hasInvalidReplayPage()) {
    return refresh(yield* snapshot(source));
  }

  /** Convert a validated page to notifications in sequence order. */
  function pendingNotifications() {
    return changes.map(notification);
  }

  return {
    head,
    after,
    pending: pendingNotifications(),
  };
});

/** Poll for a new commit with access checks, then replay changes or refresh on sequence rollback. */
const refill = Effect.fn(function* (source: ProgressSource, state: Subscription) {
  let { head } = state;
  const { after } = state;

  yield* source.check(head);

  while (after === head.sequence) {
    yield* Effect.sleep(pollInterval);

    yield* source.check(head);

    head = yield* source.head(head);

    yield* source.check(head);
  }

  // Only an attaching cursor expires. A live reader drains even a large commit in pages.
  if (head.sequence < after) {
    return refresh(head);
  }

  return yield* replay(source, head, after);
});

/** Return one authorized frame and updated subscription state, or nothing when empty. */
const pull = Effect.fn(function* (source: ProgressSource, state: Subscription) {
  const batch = state.pending.length ? state : yield* refill(source, state);

  const [frame, ...pending] = batch.pending;
  if (!frame) {
    return undefined;
  }

  const after = frame.event === "progress" ? frame.data.sequence : batch.head.sequence;

  const next = {
    head: batch.head,
    after,
    pending,
  };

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

/** Do not expose the current journal position when rejecting a resume token. */
function invalidCursor() {
  return {
    _tag: "InvalidCursor",
  } as const;
}

/**
 * Use one journal reader for replay and live delivery. Closing it owns no execution work.
 * @param source Reader bound to one caller and one run.
 * @param lastId Untrusted resume cursor. Omit it to start with a snapshot.
 * @returns A stream of authorized frames. An invalid cursor or a failed first read fails before
 * the stream opens; a later failure ends the stream silently.
 */
export const subscribe = Effect.fn(function* (source: ProgressSource, lastId?: string) {
  const head = yield* snapshot(source);

  const after = lastId === undefined ? head.sequence : resumeAfter(head, lastId);
  if (after === undefined) {
    return yield* Effect.fail(invalidCursor());
  }

  const initial = lastId === undefined ? refresh(head) : resume(head, after);

  /** End delivery without sending a frame describing the failure. */
  function endStreamSilently() {
    return undefined;
  }

  /** Read one frame and carry its cursor into the next iteration. */
  function advanceProgressStream(state: Subscription) {
    return pull(source, state).pipe(Effect.orElseSucceed(endStreamSilently));
  }

  // After HTTP headers, denial or unavailable verification ends the stream without a payload.
  return Stream.unfold(initial, advanceProgressStream);
});
