import { expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { placeBelow, type ReadSessionPage, type UncheckedPage } from "./opencode-placement.ts";
import { stopWork, type WorkStopper } from "./opencode-stop.ts";
import type { RunningJob } from "./opencode-work.ts";
import { RuntimeFailure } from "./runtime.ts";

/** A change that the service applies once, after it accepted a request. */
type Change = {
  /** Name the request after which the change happens. */
  readonly after: string;

  /** Replace the running jobs. An absent key keeps them. */
  readonly jobs?: readonly RunningJob[];

  /** Replace the active sessions. An absent key keeps them. */
  readonly active?: readonly string[];

  /** Replace the sessions below the prompted one. An absent key keeps them. */
  readonly below?: ReadonlyMap<string, string>;

  /** Replace whether some session below has no place. An absent key keeps it. */
  readonly unplaced?: boolean;

  /** Replace whether the job list leaves an unreadable entry out. An absent key keeps it. */
  readonly unreadable?: boolean;
};

/** One request that fails. */
type Fault = {
  /** Name the request. */
  readonly at: string;

  /** Count which of the equal requests fails, starting with 1. */
  readonly occurrence: number;

  /** Supply the failure. */
  readonly failure: RuntimeFailure;

  /** Carry out the request and lose only its answer. An absent key leaves it without effect. */
  readonly applied?: true;
};

/** What the controlled service holds and how it reacts. */
type Script = {
  /** List the jobs that run at the start. */
  readonly jobs: readonly RunningJob[];

  /** List the sessions that are active at the start. */
  readonly active: readonly string[];

  /** Place each session below the prompted one under the session above it. */
  readonly below?: ReadonlyMap<string, string>;

  /** Say that some session below has no place. An absent key means that each one has a place. */
  readonly unplaced?: boolean;

  /** Say that the job list leaves out an entry that cannot be read. An absent key means none. */
  readonly unreadable?: boolean;

  /** List the changes. Equal requests take them in their order. */
  readonly changes?: readonly Change[];

  /** List the sessions whose interrupt answers that they were not working. */
  readonly idle?: readonly string[];

  /** Make single requests fail. */
  readonly faults?: readonly Fault[];
};

/** Stand in for the service. It records every request and applies the scripted changes. */
function controlledService({
  jobs: first,
  active: busy,
  below: places = new Map<string, string>(),
  unplaced: someUnplaced = false,
  unreadable: someUnreadable = false,
  changes = [],
  idle = [],
  faults = [],
}: Script) {
  let jobs = first;

  let active = busy;

  let below = places;

  let unplaced = someUnplaced;

  let unreadable = someUnreadable;

  const pending = [...changes];

  const calls: string[] = [];

  /** Find the first open change that follows this request. */
  function nextChange(request: string) {
    /** Tell whether a change follows the request. */
    function follows({ after }: Change) {
      return after === request;
    }

    return pending.find(follows);
  }

  /** Apply the next change of a request once. */
  function applyChange(request: string) {
    const change = nextChange(request);

    if (change === undefined) {
      return;
    }

    pending.splice(pending.indexOf(change), 1);

    jobs = change.jobs ?? jobs;

    active = change.active ?? active;

    below = change.below ?? below;

    unplaced = change.unplaced ?? unplaced;

    unreadable = change.unreadable ?? unreadable;
  }

  /** Count the equal requests so far. */
  function countOf(call: string) {
    /** Tell whether a request is the counted one. */
    function isSame(other: string) {
      return other === call;
    }

    return calls.filter(isSame).length;
  }

  /** Return the fault of this request, if the script has one for it. */
  function faultOf(call: string) {
    const occurrence = countOf(call);

    /** Tell whether a fault hits exactly this request. */
    function hits(fault: Fault) {
      return fault.at === call && fault.occurrence === occurrence;
    }

    return faults.find(hits);
  }

  /** Carry out the request if the fault says so, and fail it in either case. */
  function loseAnswer<Answer>({ applied, failure }: Fault, answer: () => Answer) {
    if (applied) {
      answer();
    }

    return Effect.fail(failure);
  }

  /** Record a request and then fail it or answer it. */
  function accept<Answer>(call: string, answer: () => Answer) {
    return Effect.suspend(
      /** Record at the time of the run, not when the effect is built. */
      function recordCall(): Effect.Effect<Answer, RuntimeFailure> {
        calls.push(call);

        const fault = faultOf(call);

        return fault === undefined ? Effect.succeed(answer()) : loseAnswer(fault, answer);
      },
    );
  }

  /** Return the readable jobs and tell whether the list names every running one. */
  function currentJobs() {
    return {
      jobs,
      complete: !unreadable,
    };
  }

  /** Return the active sessions. */
  function currentActive(): ReadonlySet<string> {
    return new Set(active);
  }

  /** Return the sessions below the prompted one and tell whether each one has its place. */
  function currentPlaces() {
    return {
      sessions: below,
      complete: !unplaced,
    };
  }

  /** List the running jobs. */
  function listJobs(session: string) {
    return accept(`jobs ${session}`, currentJobs);
  }

  /** List the sessions below a session. */
  function listPlaces(session: string) {
    return accept(`placed ${session}`, currentPlaces);
  }

  /** Cancel one job. */
  function cancelJob(job: string) {
    const request = `cancel ${job}`;

    /** Apply what follows the cancellation. */
    function cancel() {
      applyChange(request);
    }

    return accept(request, cancel);
  }

  /** Interrupt one session. */
  function interrupt(session: string) {
    const request = `interrupt ${session}`;

    /** Apply what follows the interrupt and tell whether the session was working. */
    function stopSession() {
      applyChange(request);

      return !idle.includes(session);
    }

    return accept(request, stopSession);
  }

  const stopper: WorkStopper = {
    jobs: listJobs,
    placed: listPlaces,
    active: accept("active", currentActive),
    cancelJob,
    interrupt,
  };

  return {
    stopper,
    calls,
    countOf,
  };
}

/** Place the given sessions directly below the prompted one. */
function childrenOfParent(...children: readonly string[]): ReadonlyMap<string, string> {
  /** Pair a child with the session above it. */
  function underParent(child: string): [string, string] {
    return [child, "ses_parent"];
  }

  return new Map(children.map(underParent));
}

const twoLevels: ReadonlyMap<string, string> = new Map([
  ["ses_a", "ses_parent"],
  ["ses_b", "ses_a"],
]);

/** Write the job of a child session. */
function childJob(child: string): RunningJob {
  return {
    id: child,
    session: "ses_parent",
    native: child,
    kind: "child",
  };
}

/** Write the job of a command which the given session started. */
function commandJob(shell: string, session = "ses_parent"): RunningJob {
  return {
    id: shell,
    session,
    native: shell,
    kind: "command",
  };
}

const unkindedJob: RunningJob = {
  id: "job_x",
  session: "ses_parent",
};

const silenceAfterParent: Change = {
  after: "interrupt ses_parent",
  jobs: [],
  active: [],
};

const reads = ["jobs ses_parent", "placed ses_parent", "active"];

const commandAndParent = [...reads, "cancel sh_a", "interrupt ses_parent"];

/** Answer with the value of the call, or with the reason of its failure. */
function answerOf(call: Effect.Effect<"requested", RuntimeFailure>) {
  /** Name the failure by its stable reason. */
  function reasonOf(failure: RuntimeFailure) {
    return failure.reason;
  }

  /** Keep the answer as it is. */
  function keepAnswer(answer: "requested") {
    return answer;
  }

  return Effect.match(call, {
    onFailure: reasonOf,
    onSuccess: keepAnswer,
  });
}

/** Stop the work of the prompted session, whose attempt record names the saved child sessions. */
function stopParent(stopper: WorkStopper, saved: readonly string[] = []) {
  return answerOf(stopWork(stopper, "ses_parent", saved));
}

/** Stop the work of a scripted service and let every pause pass. */
function stopScripted(script: Script, saved: readonly string[] = []) {
  return Effect.gen(
    /** Fork the call, because it waits for the test clock between its passes. */
    function* stopAndWait() {
      const service = controlledService(script);

      const fiber = yield* Effect.forkChild(stopParent(service.stopper, saved));

      yield* TestClock.adjust("1 minute");

      return {
        answer: yield* Fiber.join(fiber),
        calls: service.calls,
      };
    },
  );
}

/** The answers and the requests are exactly the written ones. */
function expectStop(observed: unknown, expected: unknown) {
  expect(observed).toStrictEqual(expected);
}

it.effect(
  "stop the command, then the children and the parent last in one pass",
  Effect.fn(
    /** The child that was remembered last is interrupted first. */
    function* stopInOrder() {
      const observed = yield* stopScripted({
        jobs: [childJob("ses_a"), childJob("ses_b"), commandJob("sh_a")],
        active: ["ses_parent", "ses_a", "ses_b"],
        below: childrenOfParent("ses_a", "ses_b"),
        changes: [silenceAfterParent],
      });

      expectStop(observed, {
        answer: "requested",
        calls: [
          ...reads,
          "cancel sh_a",
          "interrupt ses_b",
          "interrupt ses_a",
          "interrupt ses_parent",
          ...reads,
        ],
      });
    },
  ),
);

it.effect(
  "interrupt the parent again after a result woke it",
  Effect.fn(
    /** The parent stays active after its first interrupt and rests after its second one. */
    function* stopAwakenedParent() {
      const observed = yield* stopScripted({
        jobs: [commandJob("sh_a")],
        active: ["ses_parent"],
        changes: [
          {
            after: "cancel sh_a",
            jobs: [],
          },
          {
            after: "interrupt ses_parent",
            active: ["ses_parent"],
          },
          {
            after: "interrupt ses_parent",
            active: [],
          },
        ],
      });

      expectStop(observed, {
        answer: "requested",
        calls: [...commandAndParent, ...reads, "interrupt ses_parent", ...reads],
      });
    },
  ),
);

it.effect(
  "leave an active session alone which is no descendant",
  Effect.fn(
    /** The other session stays active and does not keep the call going. */
    function* ignoreOtherSession() {
      const observed = yield* stopScripted({
        jobs: [],
        active: ["ses_parent", "ses_a", "ses_other"],
        below: childrenOfParent("ses_a"),
        changes: [
          {
            after: "interrupt ses_parent",
            active: ["ses_other"],
          },
        ],
      });

      expectStop(observed, {
        answer: "requested",
        calls: [...reads, "interrupt ses_a", "interrupt ses_parent", ...reads],
      });
    },
  ),
);

it.effect(
  "fail with an unknown outcome when nothing runs from the beginning",
  Effect.fn(
    /** No request changes anything, so nothing was stopped by this call. */
    function* refuseIdleWork() {
      const observed = yield* stopScripted({
        jobs: [],
        active: [],
        below: childrenOfParent("ses_a"),
      });

      expectStop(observed, {
        answer: "UnknownOutcome",
        calls: reads,
      });
    },
  ),
);

it.effect(
  "fail with an unknown outcome when the only interrupt finds an idle parent",
  Effect.fn(
    /** The control differs only in the answer of the interrupt. */
    function* refuseIdleInterrupt() {
      const working: Script = {
        jobs: [],
        active: ["ses_parent"],
        changes: [silenceAfterParent],
      };

      const refused = yield* stopScripted({
        ...working,
        idle: ["ses_parent"],
      });

      const accepted = yield* stopScripted(working);

      const calls = [...reads, "interrupt ses_parent", ...reads];

      expectStop(
        {
          refused,
          accepted,
        },
        {
          refused: {
            answer: "UnknownOutcome",
            calls,
          },
          accepted: {
            answer: "requested",
            calls,
          },
        },
      );
    },
  ),
);

it.effect(
  "interrupt the parent after a child that was not working",
  Effect.fn(
    /** A child that ended first is no error. */
    function* continueAfterIdleChild() {
      const observed = yield* stopScripted({
        jobs: [],
        active: ["ses_parent", "ses_a"],
        below: childrenOfParent("ses_a"),
        changes: [silenceAfterParent],
        idle: ["ses_a"],
      });

      expectStop(observed, {
        answer: "requested",
        calls: [...reads, "interrupt ses_a", "interrupt ses_parent", ...reads],
      });
    },
  ),
);

it.effect(
  "interrupt the descendants of every level, the deeper one first",
  Effect.fn(
    /** No job names either session, so only their places below the parent reveal them. */
    function* stopTwoLevels() {
      const observed = yield* stopScripted({
        jobs: [],
        active: ["ses_parent", "ses_a", "ses_b"],
        below: twoLevels,
        changes: [silenceAfterParent],
      });

      expectStop(observed, {
        answer: "requested",
        calls: [...reads, "interrupt ses_b", "interrupt ses_a", "interrupt ses_parent", ...reads],
      });
    },
  ),
);

it.effect(
  "follow the order of the places below the parent, not that of the jobs",
  Effect.fn(
    /** A job that names the deeper child first must not move it before the one above it. */
    function* orderByPlaces() {
      const observed = yield* stopScripted({
        jobs: [childJob("ses_b")],
        active: ["ses_parent", "ses_a", "ses_b"],
        below: twoLevels,
        changes: [silenceAfterParent],
      });

      expectStop(observed, {
        answer: "requested",
        calls: [...reads, "interrupt ses_b", "interrupt ses_a", "interrupt ses_parent", ...reads],
      });
    },
  ),
);

it.effect(
  "keep the descendants of an earlier pass and add those of a later one",
  Effect.fn(
    /** The second pass lists only the new child, while the first one is still active. */
    function* rememberOverPasses() {
      const observed = yield* stopScripted({
        jobs: [],
        active: ["ses_parent", "ses_a"],
        below: childrenOfParent("ses_a"),
        changes: [
          {
            after: "interrupt ses_parent",
            below: childrenOfParent("ses_b"),
            active: ["ses_a", "ses_b"],
          },
          silenceAfterParent,
        ],
      });

      expectStop(observed, {
        answer: "requested",
        calls: [
          ...reads,
          "interrupt ses_a",
          "interrupt ses_parent",
          ...reads,
          "interrupt ses_b",
          "interrupt ses_a",
          "interrupt ses_parent",
          ...reads,
        ],
      });
    },
  ),
);

it.effect(
  "give up after five passes with a pause between two of them",
  Effect.fn(
    /** The clock moves to just before and then to the end of each pause of 250 ms. */
    function* boundPasses() {
      const service = controlledService({
        jobs: [commandJob("sh_a")],
        active: ["ses_parent"],
      });

      const fiber = yield* Effect.forkChild(stopParent(service.stopper));

      const interrupts: number[] = [];

      for (const wait of [0, 249, 1, 249, 1, 249, 1, 249, 1]) {
        yield* TestClock.adjust(wait);

        interrupts.push(service.countOf("interrupt ses_parent"));
      }

      // The call has to be over now, because no pause follows the last pass.
      const ended = fiber.pollUnsafe() !== undefined;

      yield* TestClock.adjust("1 minute");

      expectStop(
        {
          interrupts,
          ended,
          answer: yield* Fiber.join(fiber),
          calls: service.calls,
        },
        {
          interrupts: [1, 1, 2, 2, 3, 3, 4, 4, 5],
          ended: true,
          answer: "UnknownOutcome",
          calls: [
            ...commandAndParent,
            ...commandAndParent,
            ...commandAndParent,
            ...commandAndParent,
            ...commandAndParent,
          ],
        },
      );
    },
  ),
);

/** Write the fault of one request. */
function faultAt(
  at: string,
  occurrence: number,
  reason: RuntimeFailure["reason"] = "UnknownOutcome",
): Fault {
  return {
    at,
    occurrence,
    failure: new RuntimeFailure({
      reason,
    }),
  };
}

/** Script work on two levels which only the second interrupt of the parent ends. */
function lastingScript(faults: readonly Fault[]): Script {
  return {
    jobs: [commandJob("sh_a")],
    active: ["ses_parent", "ses_a"],
    below: twoLevels,
    changes: [
      {
        after: "interrupt ses_parent",
      },
      silenceAfterParent,
    ],
    faults,
  };
}

const full = [...reads, "cancel sh_a", "interrupt ses_a", "interrupt ses_parent"];

const undisturbed = [...full, ...full, ...reads];

const withoutCancel = [...reads, "interrupt ses_a", "interrupt ses_parent"];

const everyDescendant = [...reads, "interrupt ses_b", "interrupt ses_a", "interrupt ses_parent"];

const commandAndEveryDescendant = [
  ...reads,
  "cancel sh_a",
  "interrupt ses_b",
  "interrupt ses_a",
  "interrupt ses_parent",
];

const parentOnly = [...reads, "interrupt ses_parent"];

it.effect(
  "stop lasting work in two full passes when every request is answered",
  Effect.fn(
    /** This is the control for the lost and the denied requests below. */
    function* stopLastingWork() {
      const observed = yield* stopScripted(lastingScript([]));

      expectStop(observed, {
        answer: "requested",
        calls: undisturbed,
      });
    },
  ),
);

const upToCancel = [...reads, "cancel sh_a"];

const upToChild = [...upToCancel, "interrupt ses_a"];

/** One denied request and all requests up to it. */
type DenialRow = {
  /** Name the denied request. */
  readonly at: string;

  /** Count which of the equal requests is denied, which is also the number of its pass. */
  readonly occurrence: number;

  /** Write all requests, ending with the denied one. */
  readonly calls: readonly string[];
};

it.effect.each<DenialRow>([
  {
    at: "jobs ses_parent",
    occurrence: 1,
    calls: ["jobs ses_parent"],
  },
  {
    at: "placed ses_parent",
    occurrence: 1,
    calls: ["jobs ses_parent", "placed ses_parent"],
  },
  {
    at: "active",
    occurrence: 1,
    calls: reads,
  },
  {
    at: "cancel sh_a",
    occurrence: 1,
    calls: upToCancel,
  },
  {
    at: "interrupt ses_a",
    occurrence: 1,
    calls: upToChild,
  },
  {
    at: "interrupt ses_parent",
    occurrence: 1,
    calls: full,
  },
  {
    at: "jobs ses_parent",
    occurrence: 2,
    calls: [...full, "jobs ses_parent"],
  },
  {
    at: "placed ses_parent",
    occurrence: 2,
    calls: [...full, "jobs ses_parent", "placed ses_parent"],
  },
  {
    at: "active",
    occurrence: 2,
    calls: [...full, ...reads],
  },
  {
    at: "cancel sh_a",
    occurrence: 2,
    calls: [...full, ...upToCancel],
  },
  {
    at: "interrupt ses_a",
    occurrence: 2,
    calls: [...full, ...upToChild],
  },
  {
    at: "interrupt ses_parent",
    occurrence: 2,
    calls: [...full, ...full],
  },
])(
  "end at the denied $at of pass $occurrence",
  Effect.fn(
    /** A denial stays as it is, and no further request follows. */
    function* endAtDenial({ at, occurrence, calls }: DenialRow) {
      const observed = yield* stopScripted(lastingScript([faultAt(at, occurrence, "Denied")]));

      expectStop(observed, {
        answer: "Denied",
        calls,
      });
    },
  ),
);

/** One lost answer and all requests of the call which loses it. */
type LostRow = {
  /** Name the request whose answer is lost. */
  readonly at: string;

  /** Count which of the equal requests fails, which is also the number of its pass. */
  readonly occurrence: number;

  /** Supply the reason of the failure. */
  readonly reason: RuntimeFailure["reason"];

  /** Write all requests of the whole call. */
  readonly calls: readonly string[];
};

it.effect.each<LostRow>([
  {
    at: "jobs ses_parent",
    occurrence: 1,
    reason: "UnknownOutcome",
    calls: [...withoutCancel, ...full, ...reads],
  },
  {
    at: "jobs ses_parent",
    occurrence: 2,
    reason: "UnknownOutcome",
    calls: [...full, ...withoutCancel, ...reads],
  },
  {
    at: "placed ses_parent",
    occurrence: 1,
    reason: "UnknownOutcome",
    calls: [...commandAndParent, ...full, ...reads],
  },
  {
    at: "placed ses_parent",
    occurrence: 2,
    reason: "UnknownOutcome",
    calls: undisturbed,
  },
  {
    at: "active",
    occurrence: 1,
    reason: "UnknownOutcome",
    calls: [...commandAndEveryDescendant, ...full, ...reads],
  },
  {
    at: "active",
    occurrence: 1,
    reason: "Unavailable",
    calls: [...commandAndEveryDescendant, ...full, ...reads],
  },
  {
    at: "active",
    occurrence: 2,
    reason: "UnknownOutcome",
    calls: [...full, ...commandAndEveryDescendant, ...reads],
  },
  {
    at: "cancel sh_a",
    occurrence: 1,
    reason: "UnknownOutcome",
    calls: [...full, ...withoutCancel, ...reads],
  },
  {
    at: "cancel sh_a",
    occurrence: 2,
    reason: "UnknownOutcome",
    calls: undisturbed,
  },
  {
    at: "interrupt ses_a",
    occurrence: 1,
    reason: "UnknownOutcome",
    calls: [...full, ...commandAndParent, ...reads],
  },
  {
    at: "interrupt ses_a",
    occurrence: 2,
    reason: "UnknownOutcome",
    calls: undisturbed,
  },
  {
    at: "jobs ses_parent",
    occurrence: 3,
    reason: "UnknownOutcome",
    calls: [...full, ...full, ...parentOnly, ...reads],
  },
  {
    at: "placed ses_parent",
    occurrence: 3,
    reason: "UnknownOutcome",
    calls: [...full, ...full, ...parentOnly, ...reads],
  },
  {
    at: "active",
    occurrence: 3,
    reason: "UnknownOutcome",
    calls: [...full, ...full, ...everyDescendant, ...reads],
  },
])(
  "go on after $reason for $at of pass $occurrence",
  Effect.fn(
    /** A lost request is not sent again, the others go on, and a later quiet pass ends the call. */
    function* continueAfterLoss({ at, occurrence, reason, calls }: LostRow) {
      const observed = yield* stopScripted(lastingScript([faultAt(at, occurrence, reason)]));

      expectStop(observed, {
        answer: "requested",
        calls,
      });
    },
  ),
);

/** A parent that works until it is interrupted, with no job beside it. */
const workingParent: Script = {
  jobs: [],
  active: ["ses_parent"],
  changes: [silenceAfterParent],
};

/** The same parent with a command of its own. */
const parentWithCommand: Script = {
  ...workingParent,
  jobs: [commandJob("sh_a")],
};

/** A cancellation which the service carries out without its answer arriving. */
const lostCancellation: Script = {
  ...parentWithCommand,
  changes: [
    {
      after: "cancel sh_a",
      jobs: [],
    },
    silenceAfterParent,
  ],
  faults: [
    {
      ...faultAt("cancel sh_a", 1),
      applied: true,
    },
  ],
};

const silentReads = [
  faultAt("jobs ses_parent", 1),
  faultAt("placed ses_parent", 1),
  faultAt("active", 1),
];

/** The working parent whose first interrupt never reaches it and gets no answer. */
const lostInterrupt: Script = {
  ...workingParent,
  faults: [faultAt("interrupt ses_parent", 1)],
};

const fourReads = [...reads, ...reads, ...reads, ...reads];

/** One script with failing requests, the answer of the call and all its requests. */
type AnswerRow = {
  /** Name what fails, as the title of the test. */
  readonly situation: string;

  /** Script the service and its failures. */
  readonly script: Script;

  /** Name the value of the call or the reason of its failure. */
  readonly answer: "requested" | RuntimeFailure["reason"];

  /** Write all requests of the whole call. */
  readonly calls: readonly string[];
};

it.effect.each<AnswerRow>([
  {
    situation: "a lost answer of the only interrupt accepts nothing",
    script: {
      ...workingParent,
      faults: [
        {
          ...faultAt("interrupt ses_parent", 1),
          applied: true,
        },
      ],
    },
    answer: "UnknownOutcome",
    calls: [...parentOnly, ...reads],
  },
  {
    situation: "an answered cancellation counts although the interrupt loses its answer",
    script: {
      ...parentWithCommand,
      faults: [
        {
          ...faultAt("interrupt ses_parent", 1),
          applied: true,
        },
      ],
    },
    answer: "requested",
    calls: [...commandAndParent, ...reads],
  },
  {
    situation: "an accepted interrupt counts although the cancellation loses its answer",
    script: lostCancellation,
    answer: "requested",
    calls: [...commandAndParent, ...reads],
  },
  {
    situation: "a lost answer of a cancellation accepts nothing",
    script: {
      ...lostCancellation,
      idle: ["ses_parent"],
    },
    answer: "UnknownOutcome",
    calls: [...commandAndParent, ...reads],
  },
  {
    situation: "a first pass without any answer ends the call",
    script: {
      ...workingParent,
      faults: [...silentReads, faultAt("interrupt ses_parent", 1)],
    },
    answer: "UnknownOutcome",
    calls: parentOnly,
  },
  {
    situation: "an interrupt answered with false keeps a pass without reads from being silent",
    script: {
      ...workingParent,
      idle: ["ses_parent"],
      faults: silentReads,
    },
    answer: "UnknownOutcome",
    calls: [...parentOnly, ...reads],
  },
  {
    situation: "one answered interrupt in a pass without reads keeps the call going",
    script: {
      ...workingParent,
      faults: silentReads,
    },
    answer: "requested",
    calls: [...parentOnly, ...reads],
  },
  {
    situation: "a second pass without any answer ends an accepted call",
    script: lastingScript([
      faultAt("jobs ses_parent", 2),
      faultAt("placed ses_parent", 2),
      faultAt("active", 2),
      faultAt("interrupt ses_b", 1),
      faultAt("interrupt ses_a", 2),
      faultAt("interrupt ses_parent", 2),
    ]),
    answer: "UnknownOutcome",
    calls: [...full, ...everyDescendant],
  },
  {
    situation: "a denial after a lost answer ends the call",
    script: lastingScript([faultAt("active", 1), faultAt("interrupt ses_a", 1, "Denied")]),
    answer: "Denied",
    calls: [...upToCancel, "interrupt ses_b", "interrupt ses_a"],
  },
  {
    situation: "lasting work stays unconfirmed after a lost interrupt of the parent",
    script: lastingScript([faultAt("interrupt ses_parent", 1)]),
    answer: "UnknownOutcome",
    calls: [...full, ...upToChild, ...upToChild, ...upToChild, ...upToChild],
  },
  {
    situation: "a lost interrupt without effect is not sent again",
    script: lostInterrupt,
    answer: "UnknownOutcome",
    calls: [...parentOnly, ...fourReads],
  },
  {
    situation: "an answered interrupt is sent again beside a lost cancellation",
    script: {
      ...parentWithCommand,
      changes: [
        {
          after: "interrupt ses_parent",
        },
        silenceAfterParent,
      ],
      faults: [faultAt("cancel sh_a", 1)],
    },
    answer: "requested",
    calls: [...commandAndParent, ...parentOnly, ...reads],
  },
  {
    situation: "a pass with nothing to send and no answered read ends the call",
    script: {
      ...workingParent,
      faults: [
        faultAt("interrupt ses_parent", 1),
        faultAt("jobs ses_parent", 2),
        faultAt("placed ses_parent", 2),
        faultAt("active", 2),
      ],
    },
    answer: "UnknownOutcome",
    calls: [...parentOnly, ...reads],
  },
])(
  "report that $situation",
  Effect.fn(
    /** The answer and the requests follow from what the service confirmed. */
    function* answerAfterFailures({ script, answer, calls }: AnswerRow) {
      const observed = yield* stopScripted(script);

      expectStop(observed, {
        answer,
        calls,
      });
    },
  ),
);

/** Make one call on a service and let every pause pass. */
function stopOnce(stopper: WorkStopper) {
  return Effect.gen(
    /** Fork the call, because it waits for the test clock between its passes. */
    function* stopAndWait() {
      const fiber = yield* Effect.forkChild(stopParent(stopper));

      yield* TestClock.adjust("1 minute");

      return yield* Fiber.join(fiber);
    },
  );
}

/** Stop the work of a scripted service in two calls, one after the other. */
function stopScriptedTwice(script: Script) {
  return Effect.gen(
    /** Keep the service, so that only the memory of the first call is gone. */
    function* stopAndStopAgain() {
      const service = controlledService(script);

      return {
        first: yield* stopOnce(service.stopper),
        second: yield* stopOnce(service.stopper),
        calls: service.calls,
      };
    },
  );
}

it.effect(
  "send the lost interrupt again in a second call",
  Effect.fn(
    /** The operator may request the cancellation again, and then nothing is held back. */
    function* repeatInSecondCall() {
      const observed = yield* stopScriptedTwice(lostInterrupt);

      expectStop(observed, {
        first: "UnknownOutcome",
        second: "requested",
        calls: [...parentOnly, ...fourReads, ...parentOnly, ...reads],
      });
    },
  ),
);

/** Work of a session which OpenCode has not placed, beside a placed child and an own job. */
const unplacedWork: Script = {
  jobs: [childJob("ses_a"), commandJob("sh_c", "ses_c"), unkindedJob],
  active: ["ses_parent", "ses_a", "ses_c"],
  below: childrenOfParent("ses_a"),
  changes: [
    {
      after: "interrupt ses_parent",
      jobs: [commandJob("sh_c", "ses_c")],
      active: ["ses_c"],
    },
  ],
};

/** The same work with the other session placed below the child. */
const placedWork: Script = {
  ...unplacedWork,
  below: new Map([
    ["ses_a", "ses_parent"],
    ["ses_c", "ses_a"],
  ]),
  changes: [silenceAfterParent],
};

/** A child job whose session OpenCode never places. */
const loneChildJob: Script = {
  jobs: [childJob("ses_x")],
  active: ["ses_parent", "ses_x"],
  changes: [
    {
      after: "interrupt ses_parent",
      active: ["ses_x"],
    },
  ],
};

/** A session that gets its place after the first pass. */
const laterPlace: Script = {
  jobs: [commandJob("sh_c", "ses_c")],
  active: ["ses_parent", "ses_c"],
  changes: [
    {
      after: "interrupt ses_parent",
      below: childrenOfParent("ses_c"),
    },
    silenceAfterParent,
  ],
};

/** Script a command of the parent and one of its child, with one lost read of the places. */
function lostPlacesScript(occurrence: number): Script {
  return {
    jobs: [commandJob("sh_a"), commandJob("sh_b", "ses_a")],
    active: ["ses_parent", "ses_a"],
    below: twoLevels,
    changes: [
      {
        after: "interrupt ses_parent",
      },
      silenceAfterParent,
    ],
    faults: [faultAt("placed ses_parent", occurrence)],
  };
}

const bothCommands = [
  ...reads,
  "cancel sh_a",
  "cancel sh_b",
  "interrupt ses_a",
  "interrupt ses_parent",
];

it.effect.each<AnswerRow>([
  {
    situation: "a job and a session without a place get no request",
    script: unplacedWork,
    answer: "UnknownOutcome",
    calls: [
      ...reads,
      "cancel job_x",
      "interrupt ses_a",
      "interrupt ses_parent",
      ...parentOnly,
      ...parentOnly,
      ...parentOnly,
      ...parentOnly,
    ],
  },
  {
    situation: "the same work is stopped once its session is placed",
    script: placedWork,
    answer: "requested",
    calls: [
      ...reads,
      "cancel sh_c",
      "cancel job_x",
      "interrupt ses_c",
      "interrupt ses_a",
      "interrupt ses_parent",
      ...reads,
    ],
  },
  {
    situation: "a child job alone reveals no session",
    script: loneChildJob,
    answer: "UnknownOutcome",
    calls: [...parentOnly, ...parentOnly, ...parentOnly, ...parentOnly, ...parentOnly],
  },
  {
    situation: "a place that appears later is used from then on",
    script: laterPlace,
    answer: "requested",
    calls: [
      ...parentOnly,
      ...reads,
      "cancel sh_c",
      "interrupt ses_c",
      "interrupt ses_parent",
      ...reads,
    ],
  },
  {
    situation: "a first lost read of the places leaves only the parent and its own job",
    script: lostPlacesScript(1),
    answer: "requested",
    calls: [...commandAndParent, ...bothCommands, ...reads],
  },
  {
    situation: "a later lost read of the places keeps the earlier places",
    script: lostPlacesScript(2),
    answer: "requested",
    calls: [...bothCommands, ...bothCommands, ...reads],
  },
])(
  "stop only placed work: $situation",
  Effect.fn(
    /** Only the prompted session and the sessions placed below it receive requests. */
    function* stopPlacedWork({ script, answer, calls }: AnswerRow) {
      const observed = yield* stopScripted(script);

      expectStop(observed, {
        answer,
        calls,
      });
    },
  ),
);

/** A parent with a working child that both rest after the interrupt of the parent. */
const workingChild: Script = {
  jobs: [],
  active: ["ses_parent", "ses_a"],
  below: childrenOfParent("ses_a"),
  changes: [silenceAfterParent],
};

it.effect(
  "stay unconfirmed while a session below has no place",
  Effect.fn(
    /** The placed sessions still get their interrupts. The control has a place for each one. */
    function* refuseIncompletePlaces() {
      const incomplete = yield* stopScripted({
        ...workingChild,
        unplaced: true,
      });

      const complete = yield* stopScripted(workingChild);

      const firstPass = [...reads, "interrupt ses_a", "interrupt ses_parent"];

      expectStop(
        {
          incomplete,
          complete,
        },
        {
          incomplete: {
            answer: "UnknownOutcome",
            calls: [...firstPass, ...parentOnly, ...parentOnly, ...parentOnly, ...parentOnly],
          },
          complete: {
            answer: "requested",
            calls: [...firstPass, ...reads],
          },
        },
      );
    },
  ),
);

/** The parent and its child each run a command, and the job list leaves one more entry out. */
const unreadableJobs: Script = {
  ...workingChild,
  jobs: [commandJob("sh_a"), commandJob("sh_b", "ses_a")],
  unreadable: true,
};

it.effect.each<AnswerRow>([
  {
    situation: "stays incomplete never confirms the stop",
    script: unreadableJobs,
    answer: "UnknownOutcome",
    calls: [...bothCommands, ...parentOnly, ...parentOnly, ...parentOnly, ...parentOnly],
  },
  {
    situation: "becomes complete lets a later pass confirm the stop",
    script: {
      ...unreadableJobs,
      changes: [
        silenceAfterParent,
        {
          after: "interrupt ses_parent",
          unreadable: false,
        },
      ],
    },
    answer: "requested",
    calls: [...bothCommands, ...parentOnly, ...reads],
  },
])(
  "cancel the readable jobs, and a job list that $situation",
  Effect.fn(
    /** Everything rests after the first pass, so only the unread entry can hold the stop back. */
    function* holdAtUnreadableJob({ script, answer, calls }: AnswerRow) {
      const observed = yield* stopScripted(script);

      expectStop(observed, {
        answer,
        calls,
      });
    },
  ),
);

it.effect(
  "confirm the stop once a later walk places every session",
  Effect.fn(
    /** Only the walk of the first pass leaves a session without a place. */
    function* forgetEarlierIncompleteWalk() {
      const observed = yield* stopScripted({
        ...workingChild,
        unplaced: true,
        changes: [
          {
            after: "interrupt ses_a",
            unplaced: false,
          },
          silenceAfterParent,
        ],
      });

      expectStop(observed, {
        answer: "requested",
        calls: [...reads, "interrupt ses_a", "interrupt ses_parent", ...reads],
      });
    },
  ),
);

/** Lose the answer of the walk below the prompted session in each pass of a call. */
const everyWalkLost: readonly Fault[] = [
  faultAt("placed ses_parent", 1),
  faultAt("placed ses_parent", 2),
  faultAt("placed ses_parent", 3),
  faultAt("placed ses_parent", 4),
  faultAt("placed ses_parent", 5),
];

it.effect(
  "stop a saved child and its job although every walk is lost",
  Effect.fn(
    /** The attempt record places the child. No walk is complete, so nothing is confirmed. */
    function* stopSavedChild() {
      const observed = yield* stopScripted(
        {
          jobs: [commandJob("sh_b", "ses_child")],
          active: ["ses_parent", "ses_child"],
          changes: [silenceAfterParent],
          faults: everyWalkLost,
        },
        ["ses_child"],
      );

      expectStop(observed, {
        answer: "UnknownOutcome",
        calls: [
          ...reads,
          "cancel sh_b",
          "interrupt ses_child",
          "interrupt ses_parent",
          ...parentOnly,
          ...parentOnly,
          ...parentOnly,
          ...parentOnly,
        ],
      });
    },
  ),
);

it.effect(
  "confirm the stop of a saved child once a later walk is complete and quiet",
  Effect.fn(
    /** The record also names the prompted session, which keeps its one interrupt at the end. */
    function* confirmSavedChild() {
      const observed = yield* stopScripted(
        {
          jobs: [],
          active: ["ses_parent", "ses_child"],
          below: childrenOfParent("ses_child"),
          changes: [silenceAfterParent],
          faults: [faultAt("placed ses_parent", 1)],
        },
        ["ses_parent", "ses_child"],
      );

      expectStop(observed, {
        answer: "requested",
        calls: [...reads, "interrupt ses_child", "interrupt ses_parent", ...reads],
      });
    },
  ),
);

it.effect(
  "interrupt a saved child after the children that only the walk placed",
  Effect.fn(
    /** Saved children come first among the descendants, and the last of them is asked first. */
    function* orderSavedChild() {
      const observed = yield* stopScripted(
        {
          jobs: [],
          active: ["ses_parent", "ses_child", "ses_a"],
          below: childrenOfParent("ses_a"),
          changes: [silenceAfterParent],
        },
        ["ses_child"],
      );

      expectStop(observed, {
        answer: "requested",
        calls: [
          ...reads,
          "interrupt ses_a",
          "interrupt ses_child",
          "interrupt ses_parent",
          ...reads,
        ],
      });
    },
  ),
);

/** Stop the work of a scripted service with another way to place the sessions below. */
function stopWithPlaced(
  service: ReturnType<typeof controlledService>,
  placed: WorkStopper["placed"],
) {
  return Effect.gen(
    /** Let more time pass than any deadline of the call. */
    function* stopAndWait() {
      const stopper: WorkStopper = {
        ...service.stopper,
        placed,
      };

      const fiber = yield* Effect.forkChild(stopParent(stopper));

      yield* TestClock.adjust("10 minutes");

      return {
        answer: yield* Fiber.join(fiber),
        calls: service.calls,
      };
    },
  );
}

/** Stop the work of a service whose read of the places takes the given milliseconds. */
function stopSlowly(script: Script, delay: number) {
  const service = controlledService(script);

  /** Answer with the places only after the delay. */
  function listLate(session: string) {
    return Effect.delay(service.stopper.placed(session), delay);
  }

  return stopWithPlaced(service, listLate);
}

/** Write one page of the present list of the parent, which names one child on each page. */
function parentPage(cursor: string | undefined): UncheckedPage {
  const isFirst = cursor === undefined;

  return {
    entries: [
      {
        id: isFirst ? "ses_a" : "ses_b",
        parentID: "ses_parent",
      },
    ],
    next: isFirst ? "1" : undefined,
  };
}

/** Write a page that names no session and has no next one. */
function emptyPage(): UncheckedPage {
  return {
    entries: [],
    next: undefined,
  };
}

/** Stop the work with the real search for sessions, whose pages take the given milliseconds. */
function stopThroughPages(script: Script, pageTime: number) {
  const service = controlledService(script);

  /** Name two children in the present list of the parent and nothing in any other list. */
  const readPage: ReadSessionPage = function readSlowPage({ parentID, archived }, cursor) {
    const isPresentParent = parentID === "ses_parent" && archived === undefined;

    const page = isPresentParent ? parentPage(cursor) : emptyPage();

    return Effect.delay(Effect.succeed(page), pageTime);
  };

  /** Place the sessions page by page, as the product does. */
  function placeThroughPages(session: string) {
    return placeBelow(session, readPage);
  }

  return stopWithPlaced(service, placeThroughPages);
}

it.effect(
  "interrupt every placed session when a whole walk would outlast the deadline",
  Effect.fn(
    /**
     * Each walk of pages of 20 seconds is cut after 40 seconds. The third pass begins before the
     * two minutes are over and runs to its end. The control has pages without delay.
     */
    function* stopBeforeDeadline() {
      const working: Script = {
        jobs: [],
        active: ["ses_parent", "ses_a", "ses_b"],
        changes: [silenceAfterParent],
      };

      const slow = yield* stopThroughPages(working, 20_000);

      const fast = yield* stopThroughPages(working, 0);

      const firstPass = [
        "jobs ses_parent",
        "active",
        "interrupt ses_b",
        "interrupt ses_a",
        "interrupt ses_parent",
      ];

      expectStop(
        {
          slow,
          fast,
        },
        {
          slow: {
            answer: "UnknownOutcome",
            calls: [
              ...firstPass,
              "jobs ses_parent",
              "active",
              "interrupt ses_parent",
              "jobs ses_parent",
              "active",
              "interrupt ses_parent",
            ],
          },
          fast: {
            answer: "requested",
            calls: [...firstPass, "jobs ses_parent", "active"],
          },
        },
      );
    },
  ),
);

it.effect(
  "end a call over its deadline as an unknown outcome",
  Effect.fn(
    /**
     * Places that take three minutes leave room for the first pass only, and places that take a
     * second leave room for another one.
     */
    function* boundSlowList() {
      const slow = yield* stopSlowly(workingParent, 180_000);

      const fast = yield* stopSlowly(workingParent, 1_000);

      expectStop(
        {
          slow,
          fast,
        },
        {
          slow: {
            answer: "UnknownOutcome",
            calls: parentOnly,
          },
          fast: {
            answer: "requested",
            calls: [...parentOnly, ...reads],
          },
        },
      );
    },
  ),
);

it.effect(
  "count one deadline over all passes of a call",
  Effect.fn(
    /** Places that take 50 seconds let three passes begin, and the third one runs to its end. */
    function* boundAllPasses() {
      const lasting = yield* stopSlowly(
        {
          jobs: [],
          active: ["ses_parent"],
        },
        50_000,
      );

      const resting = yield* stopSlowly(workingParent, 50_000);

      expectStop(
        {
          lasting,
          resting,
        },
        {
          lasting: {
            answer: "UnknownOutcome",
            calls: [...parentOnly, ...parentOnly, ...parentOnly],
          },
          resting: {
            answer: "requested",
            calls: [...parentOnly, ...reads],
          },
        },
      );
    },
  ),
);

/** The adapter gives one request this long before its answer is lost, in milliseconds. */
const requestTimeout = 15_000;

/** Tell how long a request to stop something takes, in milliseconds. */
type TimeOf = (request: string) => number;

/** Let every request to stop end after its time, and log when it begins and when it ends. */
function pacedService(script: Script, timeOf: TimeOf) {
  const service = controlledService(script);

  const events: string[] = [];

  /** Ask the service at once and hand on its answer after the time of the request. */
  function pace<Answer>(request: string, answer: Effect.Effect<Answer, RuntimeFailure>) {
    return Effect.gen(
      /** A request that is given up never logs its end. */
      function* answerLate() {
        events.push(`begin ${request}`);

        const reply = yield* Effect.exit(answer);

        const time = timeOf(request);

        // An answer without a time arrives without a step of the test clock.
        if (time > 0) {
          yield* Effect.sleep(time);
        }

        events.push(`end ${request}`);

        return yield* reply;
      },
    );
  }

  /** Cancel one job at its pace. */
  function cancelJob(job: string) {
    return pace(cancelOf(job), service.stopper.cancelJob(job));
  }

  /** Interrupt one session at its pace. */
  function interrupt(session: string) {
    return pace(interruptOf(session), service.stopper.interrupt(session));
  }

  const stopper: WorkStopper = {
    ...service.stopper,
    // The read takes a second, so that no request ends at the very end of the two minutes.
    active: Effect.delay(service.stopper.active, 1_000),
    cancelJob,
    interrupt,
  };

  return {
    ...service,
    stopper,
    events,
  };
}

/** Give the listed requests the first time and every other one the second. */
function timeFor(listed: readonly string[], listedTime: number, otherTime = 0): TimeOf {
  /** Look the request up in the list. */
  function timeOf(request: string) {
    return listed.includes(request) ? listedTime : otherTime;
  }

  return timeOf;
}

/** Write the request that interrupts a session. */
function interruptOf(session: string) {
  return `interrupt ${session}`;
}

/** Count the interrupts that each session got, in the given order. */
function interruptCounts(
  service: ReturnType<typeof controlledService>,
  sessions: readonly string[],
): readonly number[] {
  return interruptsOf(sessions).map(service.countOf);
}

/** Write the requests that interrupt the sessions, in their order. */
function interruptsOf(sessions: readonly string[]): readonly string[] {
  return sessions.map(interruptOf);
}

/** Write the requests that cancel the jobs, in their order. */
function cancellationsOf(jobs: readonly string[]): readonly string[] {
  return jobs.map(cancelOf);
}

/** Give every request to stop the same time. */
function everyRequestTakes(time: number): TimeOf {
  return timeFor([], 0, time);
}

/** Write the request that cancels a job. */
function cancelOf(job: string) {
  return `cancel ${job}`;
}

/** Write numbered IDs, from the first to the last. */
function numbered(prefix: string, count: number): readonly string[] {
  /** Write the ID at one position. */
  function idAt(_: unknown, index: number) {
    return `${prefix}_${index + 1}`;
  }

  return Array.from(
    {
      length: count,
    },
    idAt,
  );
}

/** Lose the answer of the first request of each name. */
function lostAnswers(requests: readonly string[]): readonly Fault[] {
  /** Write the loss of one request. */
  function lossOf(request: string) {
    return faultAt(request, 1);
  }

  return requests.map(lossOf);
}

/** Write a command which the prompted session started. */
function parentCommand(shell: string) {
  return commandJob(shell);
}

/** Write the count of a number of requests that were each sent once. */
function onceEach(count: number): readonly number[] {
  /** Count one request. */
  function once() {
    return 1;
  }

  return Array.from(
    {
      length: count,
    },
    once,
  );
}

/** Work whose first requests lose their answer, and the sessions that must be interrupted. */
type HeldRow = {
  /** Name what loses its answer, as the end of the title. */
  readonly situation: string;

  /** List the running jobs. */
  readonly jobs: readonly RunningJob[];

  /** List the working descendants in the order of their interrupts. */
  readonly sessions: readonly string[];

  /** List the requests that lose their answer after the time of a request. */
  readonly lost: readonly string[];
};

it.effect.each<HeldRow>([
  {
    situation: "eight interrupts before the ninth lose their answer",
    jobs: [],
    sessions: numbered("ses_w", 9),
    lost: interruptsOf(numbered("ses_w", 8)),
  },
  {
    situation: "eight job cancellations lose their answer",
    jobs: numbered("sh", 8).map(parentCommand),
    sessions: ["ses_a", "ses_b"],
    lost: cancellationsOf(numbered("sh", 8)),
  },
])(
  "interrupt every working session and the prompted one although $situation",
  Effect.fn(
    /** Requests that are not answered must not use up the call. */
    function* reachPastLosses({ jobs, sessions, lost }: HeldRow) {
      const service = pacedService(
        {
          jobs,
          active: ["ses_parent", ...sessions],
          below: childrenOfParent(...sessions.toReversed()),
          changes: [silenceAfterParent],
          faults: lostAnswers(lost),
        },
        timeFor(lost, requestTimeout),
      );

      const { answer } = yield* stopWithPlaced(service, service.stopper.placed);

      const interrupts = interruptCounts(service, [...sessions, "ses_parent"]);

      expectStop(
        {
          answer,
          interrupts,
        },
        {
          answer: "requested",
          interrupts: onceEach(sessions.length + 1),
        },
      );
    },
  ),
);

it.effect(
  "interrupt 257 descendants and the prompted session in the first pass",
  Effect.fn(
    /** One request after the other would need more than the two minutes of a call. */
    function* reachManyDescendants() {
      const sessions = numbered("ses", 257);

      const service = pacedService(
        {
          jobs: [],
          active: ["ses_parent", ...sessions],
          below: childrenOfParent(...sessions),
          changes: [silenceAfterParent],
        },
        everyRequestTakes(500),
      );

      const { answer } = yield* stopWithPlaced(service, service.stopper.placed);

      const interrupts = interruptCounts(service, [...sessions, "ses_parent"]);

      // The second read of the jobs finds everything at rest, so there was one pass.
      const looks = service.countOf("jobs ses_parent");

      expectStop(
        {
          answer,
          interrupts,
          looks,
        },
        {
          answer: "requested",
          interrupts: onceEach(258),
          looks: 2,
        },
      );
    },
  ),
);

it.effect(
  "reach the descendant behind forty hanging ones without asking one of them again",
  Effect.fn(
    /** Everything rests only once the last descendant in the order got its interrupt. */
    function* reachBehindHanging() {
      const hanging = numbered("ses_h", 40);

      const sessions = [...hanging, "ses_last"];

      const lost = interruptsOf(hanging);

      const service = pacedService(
        {
          jobs: [],
          active: ["ses_parent", ...sessions],
          below: childrenOfParent(...sessions.toReversed()),
          changes: [
            {
              after: "interrupt ses_last",
              active: [],
            },
          ],
          faults: lostAnswers(lost),
        },
        timeFor(lost, requestTimeout),
      );

      const { answer } = yield* stopWithPlaced(service, service.stopper.placed);

      const interrupts = interruptCounts(service, sessions);

      // The time of a phase ends with its first sixteen losses, so this takes three passes. The
      // fourth read of the jobs finds everything at rest.
      const looks = service.countOf("jobs ses_parent");

      expectStop(
        {
          answer,
          interrupts,
          looks,
        },
        {
          answer: "requested",
          interrupts: onceEach(41),
          looks: 4,
        },
      );
    },
  ),
);

it.effect(
  "end after a pass without any answer although one descendant was not asked",
  Effect.fn(
    /** Sixteen interrupts take the time of their phase, so the last descendant is never asked. */
    function* endAtSilentPass() {
      const sessions = numbered("ses", 17);

      const interrupts = interruptsOf(sessions);

      /** Lose the answer of the second request of one name, which the second pass sends. */
      function loseSecond(request: string) {
        return faultAt(request, 2);
      }

      const service = pacedService(
        {
          jobs: [],
          active: ["ses_parent", ...sessions],
          below: childrenOfParent(...sessions.toReversed()),
          faults: [...reads, ...interrupts, "interrupt ses_parent"].map(loseSecond),
        },
        timeFor(interrupts, requestTimeout),
      );

      const { answer } = yield* stopWithPlaced(service, service.stopper.placed);

      expectStop(
        {
          answer,
          looks: service.countOf("jobs ses_parent"),
          last: interruptCounts(service, ["ses_17"]),
        },
        {
          answer: "UnknownOutcome",
          looks: 2,
          last: [0],
        },
      );
    },
  ),
);

it.effect(
  "cancel the job behind sixteen hanging cancellations once, in a later pass",
  Effect.fn(
    /** The first sixteen take the time of their phase. Only the seventeenth ends the work. */
    function* reachLastJob() {
      const hanging = numbered("sh", 16);

      const lost = cancellationsOf(hanging);

      const service = pacedService(
        {
          jobs: numbered("sh", 17).map(parentCommand),
          active: ["ses_parent"],
          changes: [
            {
              after: "cancel sh_17",
              jobs: [],
              active: [],
            },
          ],
          faults: lostAnswers(lost),
        },
        timeFor(lost, requestTimeout),
      );

      const observed = yield* stopWithPlaced(service, service.stopper.placed);

      expectStop(observed, {
        answer: "requested",
        calls: [
          ...reads,
          ...lost,
          "interrupt ses_parent",
          ...reads,
          "cancel sh_17",
          "interrupt ses_parent",
          ...reads,
        ],
      });
    },
  ),
);

/** Find the most requests of one kind that were under way at once. */
function peakOf(events: readonly string[], kind: "cancel" | "interrupt") {
  let open = 0;

  let peak = 0;

  for (const event of events) {
    const begins = event.startsWith(`begin ${kind}`);

    const ends = event.startsWith(`end ${kind}`);

    open += Number(begins) - Number(ends);

    peak = Math.max(peak, open);
  }

  return peak;
}

it.effect(
  "keep sixteen requests of each of the first two phases under way at once",
  Effect.fn(
    /** Forty jobs and forty descendants are more than one phase may ask at once. */
    function* boundRequestsUnderWay() {
      const shells = numbered("sh", 40);

      const sessions = numbered("ses", 40);

      const service = pacedService(
        {
          jobs: shells.map(parentCommand),
          active: ["ses_parent", ...sessions],
          below: childrenOfParent(...sessions),
          changes: [silenceAfterParent],
        },
        everyRequestTakes(500),
      );

      yield* stopWithPlaced(service, service.stopper.placed);

      // The product names this limit stopConcurrency.
      expectStop(
        {
          cancellations: peakOf(service.events, "cancel"),
          interrupts: peakOf(service.events, "interrupt"),
        },
        {
          cancellations: 16,
          interrupts: 16,
        },
      );
    },
  ),
);

it.effect(
  "begin each phase only after every request of the one before it has ended",
  Effect.fn(
    /** The first request of each of the first two phases ends last. */
    function* orderPhases() {
      const service = pacedService(
        {
          jobs: [commandJob("sh_a"), commandJob("sh_b")],
          active: ["ses_parent", "ses_a", "ses_b"],
          below: childrenOfParent("ses_a", "ses_b"),
          changes: [silenceAfterParent],
        },
        timeFor(["cancel sh_a", "interrupt ses_b"], 2_000, 1_000),
      );

      yield* stopWithPlaced(service, service.stopper.placed);

      expectStop(service.events, [
        "begin cancel sh_a",
        "begin cancel sh_b",
        "end cancel sh_b",
        "end cancel sh_a",
        "begin interrupt ses_b",
        "begin interrupt ses_a",
        "end interrupt ses_a",
        "end interrupt ses_b",
        "begin interrupt ses_parent",
        "end interrupt ses_parent",
      ]);
    },
  ),
);

it.effect(
  "send every request of a pass that began in time and begin no further pass",
  Effect.fn(
    /**
     * The places take 111 seconds, so the two minutes pass while the requests are under way.
     * Another pass would find everything at rest and confirm the stop.
     */
    function* finishBegunPass() {
      const service = pacedService(
        {
          jobs: [commandJob("sh_a")],
          active: ["ses_parent", "ses_a"],
          below: childrenOfParent("ses_a"),
          changes: [silenceAfterParent],
        },
        everyRequestTakes(10_000),
      );

      /** Answer with the places only shortly before the two minutes are over. */
      function placeLate(session: string) {
        return Effect.delay(service.stopper.placed(session), 111_000);
      }

      const observed = yield* stopWithPlaced(service, placeLate);

      expectStop(observed, {
        answer: "UnknownOutcome",
        calls: [...reads, "cancel sh_a", "interrupt ses_a", "interrupt ses_parent"],
      });
    },
  ),
);

/** One denied request of a phase beside requests which are still under way. */
type PhaseDenialRow = {
  /** Name the phase of the denied request. */
  readonly phase: string;

  /** List the running jobs. */
  readonly jobs: readonly RunningJob[];

  /** List the working descendants in the order of their interrupts. */
  readonly sessions: readonly string[];

  /** List the requests which would lose their answer after the time of a request. */
  readonly pending: readonly string[];

  /** Name the denied request, which is the last one of its phase. */
  readonly denied: string;
};

/** Tell whether an event is the end of a request. */
function isEnd(event: string) {
  return event.startsWith("end ");
}

it.effect.each<PhaseDenialRow>([
  {
    phase: "job cancellations",
    jobs: numbered("sh", 9).map(parentCommand),
    sessions: ["ses_a"],
    pending: cancellationsOf(numbered("sh", 8)),
    denied: "cancel sh_9",
  },
  {
    phase: "interrupts of the descendants",
    jobs: [],
    sessions: numbered("ses_w", 9),
    pending: interruptsOf(numbered("ses_w", 8)),
    denied: "interrupt ses_w_9",
  },
])(
  "end at once at a denial among the $phase",
  Effect.fn(
    /** The requests under way are given up, and the prompted session gets nothing. */
    function* endPhaseAtDenial({ jobs, sessions, pending, denied }: PhaseDenialRow) {
      const service = pacedService(
        {
          jobs,
          active: ["ses_parent", ...sessions],
          below: childrenOfParent(...sessions.toReversed()),
          faults: [...lostAnswers(pending), faultAt(denied, 1, "Denied")],
        },
        timeFor(pending, requestTimeout),
      );

      const fiber = yield* Effect.forkChild(stopParent(service.stopper));

      // Only the one second of the activity read passes before the requests go out.
      yield* TestClock.adjust("1 second");

      const endedAtOnce = fiber.pollUnsafe() !== undefined;

      yield* TestClock.adjust("10 minutes");

      expectStop(
        {
          endedAtOnce,
          answer: yield* Fiber.join(fiber),
          prompted: service.countOf("interrupt ses_parent"),
          ended: service.events.filter(isEnd),
        },
        {
          endedAtOnce: true,
          answer: "Denied",
          prompted: 0,
          ended: [`end ${denied}`],
        },
      );
    },
  ),
);
