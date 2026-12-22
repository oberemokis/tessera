import { it } from "@effect/vitest";
import { Effect, Fiber, Schema as S, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { Change, type ProgressFrame, Snapshot } from "./progress.ts";
import { type ProgressSource, snapshot, subscribe } from "./subscription.ts";

/** Fail a denied check with this exact object, so tests can assert its identity. */
const denial = {
  _tag: "Denied",
} as const;

/** Signal readiness without any position. */
const readyFrame: ProgressFrame = {
  event: "ready",
  data: {},
};

/** Decode a view of the run committed at the given sequence. */
function snapshotAt(sequence: number) {
  return S.decodeUnknownSync(Snapshot)({
    schemaVersion: 1,
    projectId: "PROJECT-a",
    runId: "RUN-1",
    sequence,
    cursor: `PROJECT-a:RUN-1:${sequence}`,
    executions: [
      {
        executionId: "EXEC-2",
        status: "running",
      },
    ],
  });
}

/** Decode the change at one sequence, replacing any identity the scenario varies. */
function changeAt(
  sequence: number,
  replacement: {
    /** Replace the project that owns the change. */
    projectId?: string;
    /** Replace the run that the change belongs to. */
    runId?: string;
    /** Replace the execution that the change concerns. */
    executionId?: string;
  } = {},
) {
  return S.decodeUnknownSync(Change)({
    schemaVersion: 1,
    projectId: "PROJECT-a",
    runId: "RUN-1",
    sequence,
    executionId: "EXEC-2",
    kind: "ExecutionStarted",
    ...replacement,
  });
}

/** List the consecutive changes after one sequence, up to and including another. */
function changesBetween(after: number, through: number) {
  /** Build the change at one offset into the range. */
  function changeAtOffset(_value: unknown, offset: number) {
    return changeAt(after + offset + 1);
  }

  return Array.from(
    {
      length: through - after,
    },
    changeAtOffset,
  );
}

/** Expect a snapshot frame that carries the view at one sequence. */
function snapshotFrame(id: string, sequence: number): ProgressFrame {
  return {
    event: "snapshot",
    id,
    data: snapshotAt(sequence),
  };
}

/** Expect a progress frame that carries the change at one sequence. */
function progressFrame(id: string, sequence: number): ProgressFrame {
  return {
    event: "progress",
    id,
    data: changeAt(sequence),
  };
}

/** Describe one access check as a call log line. */
function checkEntry(...[view, audit]: Parameters<ProgressSource["check"]>) {
  if (!view) {
    return "check";
  }

  if (audit === undefined) {
    return `check view ${view.sequence}`;
  }

  return audit === "open"
    ? `check view ${view.sequence} for open`
    : `check view ${view.sequence} for frame ${audit}`;
}

/** Describe one head lookup as a call log line. */
function headEntry(previous?: Snapshot) {
  return previous ? `head from ${previous.sequence}` : "head";
}

/** Describe one released frame as a call log line. */
function releaseEntry(frame: ProgressFrame) {
  return frame.event === "ready"
    ? "release ready"
    : `release ${frame.event} ${frame.data.sequence}`;
}

/** Choose what the scripted reader returns and which access check it denies. */
type Script = {
  /** Return these heads in order, then repeat the last one. */
  readonly heads: readonly [Snapshot, ...Snapshot[]];

  /** Answer each page request with this page instead of the requested changes. */
  readonly page?: readonly Change[];

  /** Deny the access check that writes this log line. */
  readonly denied?: string;
};

/** Build an in-memory reader whose three methods share one ordered call log. */
function scripted(script: Script) {
  const log: string[] = [];

  let current = script.heads[0];

  let reads = 0;

  const source: ProgressSource = {
    /** Log the lookup and return the next scripted head. */
    head(previous) {
      return Effect.sync(
        /** Record the lookup, then advance through the scripted heads. */
        function readHead() {
          log.push(headEntry(previous));

          current = script.heads[reads] ?? current;

          reads++;

          return current;
        },
      );
    },

    /** Log the requested range and return the scripted or matching page. */
    page(after, through) {
      return Effect.sync(
        /** Record the range, then answer it. */
        function readPage() {
          log.push(`page after ${after} through ${through}`);

          return script.page ?? changesBetween(after, through);
        },
      );
    },

    /** Log the access check and deny it when the script names it. */
    check(view, audit) {
      return Effect.suspend(
        /** Record the check, then allow or deny it. */
        function verifyAccess(): Effect.Effect<void, typeof denial> {
          const entry = checkEntry(view, audit);

          log.push(entry);

          return entry === script.denied ? Effect.fail(denial) : Effect.void;
        },
      );
    },
  };

  return {
    source,
    log,
  };
}

/** The call is a page request. */
function isPageRequest(entry: string) {
  return entry.startsWith("page ");
}

/** Select the page requests from a call log. */
function pageRequests(log: readonly string[]) {
  return log.filter(isPageRequest);
}

/** The reader received exactly these calls, in order. */
function expectCalls(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toStrictEqual(expected);
}

/** The subscriber received exactly these frames, in order. */
function expectFrames(observed: readonly ProgressFrame[], expected: readonly ProgressFrame[]) {
  expect(observed).toStrictEqual(expected);
}

it.effect(
  "authorizes the run before the head lookup and the head before returning it",
  /** Opening a view checks access on both sides of the lookup and audits the opening. */
  function authorizeOpening() {
    return Effect.gen(
      /** Read one snapshot and inspect the calls it made. */
      function* verifyOpeningOrder() {
        const { source, log } = scripted({
          heads: [snapshotAt(3)],
        });

        yield* snapshot(source);

        expectCalls(log, ["check", "head", "check view 3 for open"]);
      },
    );
  },
);

/** Describe a denied opening check and the calls made up to it. */
type DeniedOpening = {
  /** Name the denied check in the test title. */
  readonly label: string;

  /** Deny the check that writes this log line. */
  readonly denied: string;

  /** Expect exactly these calls before the failure. */
  readonly calls: readonly string[];
};

it.effect.each<DeniedOpening>([
  {
    label: "first",
    denied: "check",
    calls: ["check"],
  },
  {
    label: "opening",
    denied: "check view 3 for open",
    calls: ["check", "head", "check view 3 for open"],
  },
])(
  "fails with the original denial of the $label check",
  /** A denied opening returns no head and performs no later call. */
  function rejectDeniedOpening({ denied, calls }) {
    return Effect.gen(
      /** Capture the failure of one denied snapshot read. */
      function* verifyDeniedOpening() {
        const { source, log } = scripted({
          heads: [snapshotAt(3)],
          denied,
        });

        const failure = yield* Effect.flip(snapshot(source));

        expectOriginalDenial(failure, denial);

        expectCalls(log, calls);
      },
    );
  },
);

/** The failure is the very object the reader failed with. */
function expectOriginalDenial(
  observed: Effect.Error<ReturnType<typeof snapshot>>,
  expected: Effect.Error<ReturnType<typeof snapshot>>,
) {
  expect(observed).toBe(expected);
}

/** Describe a resume token that the subscription must reject. */
type RejectedToken = {
  /** Name the defect in the test title. */
  readonly label: string;

  /** Offer this value as the last received event ID. */
  readonly lastId: string;
};

it.effect.each<RejectedToken>([
  {
    label: "a malformed",
    lastId: "PROJECT-a:RUN-1:x",
  },
  {
    label: "a foreign",
    lastId: "PROJECT-b:RUN-1:2",
  },
  {
    label: "a not yet committed",
    lastId: "PROJECT-a:RUN-1:4",
  },
])(
  "rejects $label resume token without disclosing the head",
  /** A bad token fails with a bare tag instead of falling back to a snapshot. */
  function rejectResumeToken({ lastId }) {
    return Effect.gen(
      /** Capture the failure of one subscription attempt. */
      function* verifyRejectedToken() {
        const { source } = scripted({
          heads: [snapshotAt(3)],
        });

        const failure = yield* Effect.flip(subscribe(source, lastId));

        expectInvalidCursor(failure, {
          _tag: "InvalidCursor",
        });
      },
    );
  },
);

/** The failure carries its tag and no journal position. */
function expectInvalidCursor(
  observed: Effect.Error<ReturnType<typeof subscribe>>,
  expected: Effect.Error<ReturnType<typeof subscribe>>,
) {
  expect(observed).toStrictEqual(expected);
}

it.effect(
  "starts a fresh subscription with one snapshot frame and no page request",
  /** A new subscriber receives the whole view, identified by the head cursor. */
  function deliverFreshSnapshot() {
    return Effect.gen(
      /** Take the first frame of a subscription without a resume token. */
      function* verifyFreshSubscription() {
        const { source, log } = scripted({
          heads: [snapshotAt(3)],
        });

        const stream = yield* subscribe(source);

        const frames = yield* Stream.runCollect(Stream.take(stream, 1));

        expectFrames(frames, [snapshotFrame("PROJECT-a:RUN-1:3", 3)]);

        expectCalls(pageRequests(log), []);
      },
    );
  },
);

it.effect(
  "signals readiness first when resuming at the head",
  /** A current subscriber learns it is attached without receiving a position. */
  function signalReadiness() {
    return Effect.gen(
      /** Take the first frame of a subscription resumed at the head. */
      function* verifyReadiness() {
        const { source } = scripted({
          heads: [snapshotAt(3)],
        });

        const stream = yield* subscribe(source, "PROJECT-a:RUN-1:3");

        const frames = yield* Stream.runCollect(Stream.take(stream, 1));

        expectFrames(frames, [readyFrame]);
      },
    );
  },
);

/** Describe a resume position near the edge of the replay window. */
type WindowEdge = {
  /** Name the distance to the head in the test title. */
  readonly label: string;

  /** Resume from this event ID. */
  readonly lastId: string;

  /** Expect this frame first. */
  readonly first: ProgressFrame;
};

it.effect.each<WindowEdge>([
  {
    label: "32 changes",
    lastId: "PROJECT-a:RUN-1:8",
    first: progressFrame("PROJECT-a:RUN-1:9", 9),
  },
  {
    label: "33 changes",
    lastId: "PROJECT-a:RUN-1:7",
    first: snapshotFrame("PROJECT-a:RUN-1:40", 40),
  },
])(
  "chooses replay or a snapshot when resuming $label behind",
  /** Replay covers at most 32 missed changes; anything older is replaced by a snapshot. */
  function boundReplayWindow({ lastId, first }) {
    return Effect.gen(
      /** Take the first frame of a subscription resumed behind sequence forty. */
      function* verifyWindowEdge() {
        const { source } = scripted({
          heads: [snapshotAt(40)],
        });

        const stream = yield* subscribe(source, lastId);

        const frames = yield* Stream.runCollect(Stream.take(stream, 1));

        expectFrames(frames, [first]);
      },
    );
  },
);

it.effect(
  "replays a long gap in pages of eight and delivers it in sequence order",
  /** Each page starts where the previous one ended, and every frame keeps its own cursor. */
  function pageReplay() {
    return Effect.gen(
      /** Resume eleven changes behind and collect all of them. */
      function* verifyPagedReplay() {
        const { source, log } = scripted({
          heads: [snapshotAt(12)],
        });

        const stream = yield* subscribe(source, "PROJECT-a:RUN-1:1");

        const frames = yield* Stream.runCollect(Stream.take(stream, 11));

        expectCalls(pageRequests(log), ["page after 1 through 9", "page after 9 through 12"]);

        expectFrames(frames, [
          progressFrame("PROJECT-a:RUN-1:2", 2),
          progressFrame("PROJECT-a:RUN-1:3", 3),
          progressFrame("PROJECT-a:RUN-1:4", 4),
          progressFrame("PROJECT-a:RUN-1:5", 5),
          progressFrame("PROJECT-a:RUN-1:6", 6),
          progressFrame("PROJECT-a:RUN-1:7", 7),
          progressFrame("PROJECT-a:RUN-1:8", 8),
          progressFrame("PROJECT-a:RUN-1:9", 9),
          progressFrame("PROJECT-a:RUN-1:10", 10),
          progressFrame("PROJECT-a:RUN-1:11", 11),
          progressFrame("PROJECT-a:RUN-1:12", 12),
        ]);
      },
    );
  },
);

/** Describe a page that breaks exactly one rule of an ordered replay. */
type InvalidPage = {
  /** Name the defect in the test title. */
  readonly label: string;

  /** Answer the request for changes two and three with this page. */
  readonly page: readonly Change[];
};

it.effect.each<InvalidPage>([
  {
    label: "a change from another project",
    page: [
      changeAt(2, {
        projectId: "PROJECT-b",
      }),
      changeAt(3),
    ],
  },
  {
    label: "a change from another run",
    page: [
      changeAt(2),
      changeAt(3, {
        runId: "RUN-2",
      }),
    ],
  },
  {
    label: "a sequence gap",
    page: [changeAt(2), changeAt(4)],
  },
  {
    label: "an execution the head does not list",
    page: [
      changeAt(2, {
        executionId: "EXEC-3",
      }),
      changeAt(3),
    ],
  },
  {
    label: "too few changes",
    page: [changeAt(2)],
  },
])(
  "replaces a page with $label by a newly authorized snapshot",
  /** No part of an invalid page is published; the view is read and authorized again. */
  function rejectInvalidPage({ page }) {
    return Effect.gen(
      /** Resume two changes behind and take the first frame. */
      function* verifyInvalidPage() {
        const { source, log } = scripted({
          heads: [snapshotAt(3), snapshotAt(5)],
          page,
        });

        const stream = yield* subscribe(source, "PROJECT-a:RUN-1:1");

        const frames = yield* Stream.runCollect(Stream.take(stream, 1));

        expectFrames(frames, [snapshotFrame("PROJECT-a:RUN-1:5", 5)]);

        expectCalls(log, [
          "check",
          "head",
          "check view 3 for open",
          "check view 3",
          "page after 1 through 3",
          "check",
          "head",
          "check view 5 for open",
          "check view 5 for frame 5",
        ]);
      },
    );
  },
);

it.effect(
  "waits 250 ms, then authorizes each side of the head poll before replaying a commit",
  /** An idle reader reads nothing early and rechecks access around the lookup. */
  function pollIdleHead() {
    return Effect.gen(
      /** Inspect the calls just before and at the end of one poll interval. */
      function* verifyPollOrder() {
        const { source, log } = scripted({
          heads: [snapshotAt(3), snapshotAt(4)],
        });

        const stream = yield* subscribe(source);

        const reader = yield* Stream.runCollect(Stream.take(stream, 2)).pipe(Effect.forkChild);

        yield* TestClock.adjust("249 millis");

        expectCalls(log, [
          "check",
          "head",
          "check view 3 for open",
          "check view 3 for frame 3",
          "check view 3",
        ]);

        yield* TestClock.adjust("1 millis");

        yield* Fiber.join(reader);

        expectCalls(log, [
          "check",
          "head",
          "check view 3 for open",
          "check view 3 for frame 3",
          "check view 3",
          "check view 3",
          "head from 3",
          "check view 4",
          "page after 3 through 4",
          "check view 4 for frame 4",
        ]);
      },
    );
  },
);

it.effect(
  "keeps polling after a poll that finds no commit",
  /** The stream stays open and delivers a commit that only a later poll sees. */
  function pollUntilCommit() {
    return Effect.gen(
      /** Let one poll find nothing and the next one find a commit. */
      function* verifyRepeatedPoll() {
        const { source } = scripted({
          heads: [snapshotAt(3), snapshotAt(3), snapshotAt(4)],
        });

        const stream = yield* subscribe(source);

        const reader = yield* Stream.runCollect(Stream.take(stream, 2)).pipe(Effect.forkChild);

        yield* TestClock.adjust("250 millis");

        yield* TestClock.adjust("250 millis");

        const frames = yield* Fiber.join(reader);

        expectFrames(frames, [
          snapshotFrame("PROJECT-a:RUN-1:3", 3),
          progressFrame("PROJECT-a:RUN-1:4", 4),
        ]);
      },
    );
  },
);

it.effect(
  "replaces the view when a polled head is behind the reader",
  /** A rolled back journal is answered with its snapshot, never with a page. */
  function refreshAfterRollback() {
    return Effect.gen(
      /** Poll a head one sequence behind the delivered snapshot. */
      function* verifyRollback() {
        const { source, log } = scripted({
          heads: [snapshotAt(3), snapshotAt(2)],
        });

        const stream = yield* subscribe(source);

        const reader = yield* Stream.runCollect(Stream.take(stream, 2)).pipe(Effect.forkChild);

        yield* TestClock.adjust("250 millis");

        const frames = yield* Fiber.join(reader);

        expectFrames(frames, [
          snapshotFrame("PROJECT-a:RUN-1:3", 3),
          snapshotFrame("PROJECT-a:RUN-1:2", 2),
        ]);

        expectCalls(pageRequests(log), []);
      },
    );
  },
);

/** Describe the calls that surround the release of one kind of frame. */
type Release = {
  /** Name the released frames in the test title. */
  readonly label: string;

  /** Resume from this event ID, or subscribe afresh without one. */
  readonly lastId?: string;

  /** Release this many frames. */
  readonly count: number;

  /** Expect these calls and releases after the opening. */
  readonly calls: readonly string[];
};

it.effect.each<Release>([
  {
    label: "a snapshot",
    count: 1,
    calls: ["check view 3 for frame 3", "release snapshot 3"],
  },
  {
    label: "a readiness signal",
    lastId: "PROJECT-a:RUN-1:3",
    count: 1,
    calls: ["check view 3 for frame 3", "release ready"],
  },
  {
    label: "replayed changes",
    lastId: "PROJECT-a:RUN-1:1",
    count: 2,
    calls: [
      "check view 3",
      "page after 1 through 3",
      "check view 3 for frame 2",
      "release progress 2",
      "check view 3 for frame 3",
      "release progress 3",
    ],
  },
])(
  "checks access once, with the frame's sequence, right before releasing $label",
  /** No frame is prefetched past its check, and each check names what the frame carries. */
  function authorizeEachRelease({ lastId, count, calls }) {
    return Effect.gen(
      /** Log each release between the calls of the reader. */
      function* verifyReleaseOrder() {
        const { source, log } = scripted({
          heads: [snapshotAt(3)],
        });

        const stream = yield* subscribe(source, lastId);

        /** Record that the subscriber now holds this frame. */
        function recordRelease(frame: ProgressFrame) {
          return Effect.sync(
            /** Append the release to the shared log. */
            function appendRelease() {
              log.push(releaseEntry(frame));
            },
          );
        }

        yield* stream.pipe(Stream.tap(recordRelease), Stream.take(count), Stream.runDrain);

        expectCalls(log, ["check", "head", "check view 3 for open", ...calls]);
      },
    );
  },
);

/** Describe what reaches the subscriber before a release check is denied. */
type DeniedRelease = {
  /** Name the withheld frame in the test title. */
  readonly label: string;

  /** Resume from this event ID, or subscribe afresh without one. */
  readonly lastId?: string;

  /** Expect only these frames before the stream ends. */
  readonly released: readonly ProgressFrame[];
};

it.effect.each<DeniedRelease>([
  {
    label: "a snapshot",
    released: [],
  },
  {
    label: "a readiness signal",
    lastId: "PROJECT-a:RUN-1:3",
    released: [],
  },
  {
    label: "a later replayed change",
    lastId: "PROJECT-a:RUN-1:1",
    released: [progressFrame("PROJECT-a:RUN-1:2", 2)],
  },
])(
  "ends the stream without an error when access is denied to $label",
  /** A denied release withholds the frame and closes the stream silently. */
  function endOnDeniedRelease({ lastId, released }) {
    return Effect.gen(
      /** Collect the stream while the check for sequence three is denied. */
      function* verifyDeniedRelease() {
        const { source } = scripted({
          heads: [snapshotAt(3)],
          denied: "check view 3 for frame 3",
        });

        const stream = yield* subscribe(source, lastId);

        // Asking for one extra frame exposes a leak without waiting on an idle poll.
        const frames = yield* Stream.runCollect(Stream.take(stream, released.length + 1));

        expectFrames(frames, released);
      },
    );
  },
);
