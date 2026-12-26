import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import type { BrowserCheck, Element, Locator } from "../core/browser.ts";
import {
  browserCases,
  controlledBrowser,
  demo,
  demoSite,
  type BrowserCase,
  type BrowserFaults,
  type BrowserOptions,
  type ControlledBrowser,
  type PageEvent,
} from "./browser-fixture.ts";
import { openGate, type Gate } from "./browser-gate.ts";
import {
  BrowserFailure,
  runCheck,
  type BrowserAdapter,
  type CheckOperation,
  type CheckOutcome,
  type HostIdentity,
  type PageCapture,
  type PageState,
  type PageTarget,
} from "./browser.ts";

/** Give the checks that wait for a marker more than the 15 seconds that they may wait. */
const patient = {
  timeout: 30_000,
};

/** Identify the controlled browser as it is at its start. */
const controlledHost: HostIdentity = {
  adapter: "controlled",
  build: "controlled-1",
  instance: "instance-1",
  profile: "profile-checks",
};

/** Name the page of the check, which opens after the unrelated page and the decoy. */
const ownPage = "page-3";

/** Enter this text into the field. */
const note = "hello";

const opened: PageEvent = {
  page: ownPage,
  action: "open",
};

const pressed: PageEvent = {
  page: ownPage,
  action: "click",
  element: demo.button.name,
};

const filled: PageEvent = {
  page: ownPage,
  action: "fill",
  element: demo.field.name,
  value: note,
};

const pictured: PageEvent = {
  page: ownPage,
  action: "capture",
};

const closed: PageEvent = {
  page: ownPage,
  action: "close",
};

/** Press once, then enter a text. */
const demoSteps: BrowserCheck["steps"] = [
  {
    action: "click",
    target: demo.button,
  },
  {
    action: "fill",
    target: demo.field,
    value: note,
  },
];

/** Expect both effects of the two steps, without a picture. */
const demoCheck: BrowserCheck = {
  path: "/",
  marker: demo.marker,
  steps: demoSteps,
  assertions: [
    {
      id: "pressed-once",
      kind: "text",
      target: demo.presses,
      equals: "1",
    },
    {
      id: "note-repeated",
      kind: "text",
      target: demo.echo,
      equals: note,
    },
  ],
  capture: false,
};

/** Ask the same check for a picture. */
const pictureCheck: BrowserCheck = {
  ...demoCheck,
  capture: true,
};

const passedVerdicts: CheckOutcome["assertions"] = [
  {
    id: "pressed-once",
    status: "passed",
  },
  {
    id: "note-repeated",
    status: "passed",
  },
];

/** Expect this from the demo check in a sound browser. */
const passedOutcome: CheckOutcome = {
  status: "passed",
  assertions: passedVerdicts,
  gate: {
    refused: 0,
  },
  host: controlledHost,
  capture: null,
  cleanup: "closed",
};

/** Expect a check that ended before anything was judged. */
function openOutcome(
  reason: NonNullable<CheckOutcome["reason"]>,
  cleanup: CheckOutcome["cleanup"] = "closed",
): CheckOutcome {
  return {
    status: "inconclusive",
    reason,
    assertions: [],
    gate: {
      refused: 0,
    },
    host: controlledHost,
    capture: null,
    cleanup,
  };
}

/** Open the demo site, a gate before it and a controlled browser. */
const scene = Effect.fn(
  /** All of them close with the scope of the test. */
  function* openScene(options: BrowserOptions = {}) {
    const site = yield* demoSite();

    const gate = yield* openGate(site.origin);

    const browser = yield* controlledBrowser(options);

    return {
      gate,
      browser,
    };
  },
);

/** Name the operation that every check of this file belongs to. */
const operationId = "OP-browser-1";

/** Keep nothing of the opened page. */
function saveNothing() {
  return Effect.void;
}

const unsaved: CheckOperation = {
  operationId,
  opened: saveNothing,
};

/** Copy the open pages that belong to somebody else. */
function strangers({ pages, decoy, unrelated }: ControlledBrowser) {
  /** The page is not one of the check. */
  function isForeign(id: string) {
    return id === decoy || id === unrelated;
  }

  return pages().filter(isForeign);
}

/** Expect both pages of somebody else to be open still. */
function untouched({ unrelated, decoy }: ControlledBrowser) {
  return [unrelated, decoy];
}

/** Copy the closed pages that no check opened. */
function foreignCloses({ events }: ControlledBrowser) {
  /** A page other than the own one was closed. */
  function isForeignClose({ page, action }: PageEvent) {
    return action === "close" && page !== ownPage;
  }

  return events().filter(isForeignClose);
}

/** Count the calls of one operation. */
function countCalls(browser: ControlledBrowser, name: string) {
  /** The call is one of this operation. */
  function isNamed(call: string) {
    return call === name;
  }

  return browser.calls().filter(isNamed).length;
}

describe(
  "the shared cases",
  /** Check that the runner decides the common table with the controlled adapter. */
  function describeCases() {
    it.live.each(browserCases)(
      "decides $name",
      /** The outcome is the expected one, and no page of somebody else is closed. */
      function decidesCase(row: BrowserCase) {
        return Effect.scoped(
          Effect.gen(
            /** Switch the faults on, then run the check. */
            function* runCase() {
              const { gate, browser } = yield* scene();

              row.prepare(browser.faults);

              const outcome = yield* runCheck(browser.adapter, gate, row.check, unsaved);

              expect(outcome).toStrictEqual({
                ...row.expected,
                host: controlledHost,
              });

              expect(strangers(browser)).toStrictEqual(untouched(browser));

              expect(foreignCloses(browser)).toStrictEqual([]);
            },
          ),
        );
      },
      patient,
    );
  },
);

describe(
  "the order",
  /** Check that the page is saved before anything acts on it. */
  function describeOrder() {
    it.live(
      "saves the target after the open and before the first action",
      /** The runner waits for the save and asks the host nothing in the meantime. */
      function savesTarget() {
        return Effect.scoped(
          Effect.gen(
            /** Save slowly and note what the browser was asked until the save ended. */
            function* saveSlowly() {
              const { gate, browser } = yield* scene();

              const saved: unknown[] = [];

              /** Note the target and the calls at the end of the save. */
              function keep(target: PageTarget) {
                /** Read the calls when the Effect runs. */
                function record() {
                  saved.push({
                    target,
                    calls: browser.calls(),
                  });
                }

                return Effect.sleep("50 millis").pipe(Effect.andThen(Effect.sync(record)));
              }

              yield* runCheck(browser.adapter, gate, demoCheck, {
                operationId,
                opened: keep,
              });

              expect(saved).toStrictEqual([
                {
                  target: {
                    identity: controlledHost,
                    page: ownPage,
                    address: `${gate.shell}/`,
                  },
                  calls: ["identify", "open"],
                },
              ]);
            },
          ),
        );
      },
    );

    it.live(
      "opens the page under the ID of its operation",
      /** After a crash only this ID leads back to the page. */
      function marksPage() {
        return Effect.scoped(
          Effect.gen(
            /** Look for the page by its operation while the check runs. */
            function* findOwnPage() {
              const { gate, browser } = yield* scene();

              const pages: unknown[] = [];

              /** Compare the opened page with the one that belongs to the operation. */
              function compare(target: PageTarget) {
                /** Note both pages. */
                function note(found: PageTarget | null) {
                  pages.push({
                    target,
                    found,
                  });
                }

                return browser.adapter
                  .find({
                    operationId,
                    address: target.address,
                  })
                  .pipe(Effect.map(note), Effect.orDie);
              }

              yield* runCheck(browser.adapter, gate, demoCheck, {
                operationId,
                opened: compare,
              });

              const target: PageTarget = {
                identity: controlledHost,
                page: ownPage,
                address: `${gate.shell}/`,
              };

              expect(pages).toStrictEqual([
                {
                  target,
                  found: target,
                },
              ]);
            },
          ),
        );
      },
    );

    it.live(
      "acts on nothing and closes the page when the save fails",
      /** The defect of the save reaches the caller. */
      function stopsAfterFailedSave() {
        return Effect.scoped(
          Effect.gen(
            /** Fail the save. */
            function* failSave() {
              const { gate, browser } = yield* scene();

              const defect = Error("The target was not saved");

              /** Break instead of saving. */
              function breakSave() {
                return Effect.die(defect);
              }

              const caught = yield* runCheck(browser.adapter, gate, demoCheck, {
                operationId,
                opened: breakSave,
              }).pipe(Effect.catchDefect(Effect.succeed));

              expect(caught).toBe(defect);

              expect(browser.events()).toStrictEqual([opened, closed]);

              expect(countCalls(browser, "act")).toBe(0);

              expect(browser.pages()).toStrictEqual(untouched(browser));
            },
          ),
        );
      },
    );
  },
);

describe(
  "the isolation",
  /** Check that nothing happens in a profile that may be shared. */
  function describeIsolation() {
    it.live(
      "opens nothing without an isolated profile",
      /** The browser is only asked who it is. */
      function refusesSharedHost() {
        return Effect.scoped(
          Effect.gen(
            /** Run with a host that cannot isolate. */
            function* runWithoutIsolation() {
              const { gate, browser } = yield* scene({
                capabilities: ["capture", "interact"],
              });

              const outcome = yield* runCheck(browser.adapter, gate, demoCheck, unsaved);

              expect(outcome).toStrictEqual(openOutcome("isolation"));

              expect(browser.calls()).toStrictEqual(["identify"]);

              expect(browser.events()).toStrictEqual([]);
            },
          ),
        );
      },
    );

    it.live(
      "ends before any action when the first request carries a foreign cookie",
      /** The page is opened and closed, and nothing else happens to it. */
      function stopsOnForeignCookie() {
        return Effect.scoped(
          Effect.gen(
            /** Share the profile before the page opens. */
            function* runWithCookie() {
              const { gate, browser } = yield* scene();

              browser.faults.foreignCookie({
                call: "open",
                nth: 1,
                when: "before",
              });

              const outcome = yield* runCheck(browser.adapter, gate, demoCheck, unsaved);

              expect(outcome).toStrictEqual(openOutcome("profile"));

              expect(browser.events()).toStrictEqual([opened, closed]);

              expect(countCalls(browser, "act")).toBe(0);
            },
          ),
        );
      },
    );

    it.live(
      "reports no host when the browser does not identify itself",
      /** A detached host is unavailable and nothing is opened. */
      function reportsMissingHost() {
        return Effect.scoped(
          Effect.gen(
            /** Detach before the first call. */
            function* runDetached() {
              const { gate, browser } = yield* scene();

              browser.faults.detach({
                call: "identify",
                nth: 1,
                when: "before",
              });

              const outcome = yield* runCheck(browser.adapter, gate, demoCheck, unsaved);

              expect(outcome).toStrictEqual({
                ...openOutcome("unavailable"),
                host: null,
              });

              expect(browser.events()).toStrictEqual([]);
            },
          ),
        );
      },
    );
  },
);

/** One difference between the saved page and the page that the host reports. */
type Difference = {
  /** Name what differs. */
  readonly input: string;

  /** Supply the reason that the check must end with. */
  readonly reason:
    /** The host, the profile or the page is another one. */
    | "stale"
    /** The top document left its place. */
    | "moved";

  /** Turn the true state into the differing one. */
  readonly change: (state: PageState, decoy: string) => PageState;
};

/** Report another browser for the same page. */
function withIdentity(state: PageState, changes: Partial<HostIdentity>): PageState {
  return {
    ...state,
    target: {
      ...state.target,
      identity: {
        ...state.target.identity,
        ...changes,
      },
    },
  };
}

/** Report another page or address. */
function withTarget(state: PageState, changes: Partial<PageTarget>): PageState {
  return {
    ...state,
    target: {
      ...state.target,
      ...changes,
    },
  };
}

const differences: readonly Difference[] = [
  {
    input: "host",
    reason: "stale",
    change:
      /** Report another adapter. */
      function changeAdapter(state) {
        return withIdentity(state, {
          adapter: "another",
        });
      },
  },
  {
    input: "build",
    reason: "stale",
    change:
      /** Report another build. */
      function changeBuild(state) {
        return withIdentity(state, {
          build: "controlled-2",
        });
      },
  },
  {
    input: "instance",
    reason: "stale",
    change:
      /** Report another process. */
      function changeInstance(state) {
        return withIdentity(state, {
          instance: "instance-2",
        });
      },
  },
  {
    input: "profile",
    reason: "stale",
    change:
      /** Report another profile. */
      function changeProfile(state) {
        return withIdentity(state, {
          profile: "profile-personal",
        });
      },
  },
  {
    input: "page",
    reason: "stale",
    change:
      /** Name the decoy, so that an action on the reported page would be seen there. */
      function changePage(state, decoy) {
        return withTarget(state, {
          page: decoy,
        });
      },
  },
  {
    input: "address",
    reason: "moved",
    change:
      /** Report another address. */
      function changeAddress(state) {
        return withTarget(state, {
          address: "about:blank",
        });
      },
  },
  {
    input: "generation",
    reason: "moved",
    change:
      /** Report another load of the top document. */
      function changeGeneration(state) {
        return {
          ...state,
          generation: "generation-2",
        };
      },
  },
];

/** Let `state` report the difference once the browser has been asked for this operation. */
function differingAfter(
  browser: ControlledBrowser,
  trigger: "read" | "act",
  { change }: Difference,
): BrowserAdapter {
  /** Change the true state as soon as the trigger was called. */
  function report(state: PageState) {
    const isDue = countCalls(browser, trigger) > 0;

    return isDue ? change(state, browser.decoy) : state;
  }

  return {
    ...browser.adapter,
    state:
      /** Ask the browser first, then report. */
      function readState(target) {
        return browser.adapter.state(target).pipe(Effect.map(report));
      },
  };
}

describe(
  "the identity of the page",
  /** Check the comparison before and after every action. */
  function describeIdentity() {
    it.live.each(differences)(
      "performs no action when the $input differs before the first one",
      /** The page differs from its first reading on. */
      function stopsBeforeAction(difference: Difference) {
        return Effect.scoped(
          Effect.gen(
            /** Change the report before the first action. */
            function* runDiffering() {
              const { gate, browser } = yield* scene();

              const adapter = differingAfter(browser, "read", difference);

              const outcome = yield* runCheck(adapter, gate, demoCheck, unsaved);

              expect(outcome).toStrictEqual(openOutcome(difference.reason));

              expect(browser.events()).toStrictEqual([opened, closed]);

              expect(browser.pages()).toStrictEqual(untouched(browser));
            },
          ),
        );
      },
    );

    it.live.each(differences)(
      "performs no later step when the $input differs between two actions",
      /** The first action happens and the second never does. */
      function stopsBetweenActions(difference: Difference) {
        return Effect.scoped(
          Effect.gen(
            /** Change the report after the first action. */
            function* runDiffering() {
              const { gate, browser } = yield* scene();

              const adapter = differingAfter(browser, "act", difference);

              const outcome = yield* runCheck(adapter, gate, demoCheck, unsaved);

              expect(outcome).toStrictEqual(openOutcome(difference.reason));

              expect(browser.events()).toStrictEqual([opened, pressed, closed]);

              expect(browser.pages()).toStrictEqual(untouched(browser));
            },
          ),
        );
      },
    );

    it.live.each([
      {
        input: "a restarted host",
        fault: "switchIdentity",
        // The saved page cannot be closed in another process of the host.
        expected: openOutcome("stale", "left"),
        events: [opened, pressed],
      },
      {
        input: "a reloaded top document",
        fault: "moveTop",
        expected: openOutcome("moved"),
        events: [opened, pressed, closed],
      },
      {
        input: "another worktree on screen",
        fault: "switchWorktree",
        expected: passedOutcome,
        events: [opened, pressed, filled, closed],
      },
      {
        input: "a lost focus without a picture",
        fault: "unfocus",
        expected: passedOutcome,
        events: [opened, pressed, filled, closed],
      },
    ] as const)(
      "decides $input between two actions",
      /** The faults of the browser itself reach the same rules. */
      function decidesFault({ fault, expected, events }) {
        return Effect.scoped(
          Effect.gen(
            /** Switch one fault on after the first action. */
            function* runWithFault() {
              const { gate, browser } = yield* scene();

              browser.faults[fault]({
                call: "act",
                nth: 1,
                when: "after",
              });

              const outcome = yield* runCheck(browser.adapter, gate, demoCheck, unsaved);

              expect(outcome).toStrictEqual(expected);

              expect(browser.events()).toStrictEqual(events);
            },
          ),
        );
      },
    );
  },
);

describe(
  "the lost answers",
  /** Check that an effect whose answer is lost is never repeated. */
  function describeLostAnswers() {
    it.live.each([
      {
        input: "the open",
        call: "open",
        nth: 1,
        events: [opened, closed],
      },
      {
        input: "the first action",
        call: "act",
        nth: 1,
        events: [opened, pressed, closed],
      },
      {
        input: "the second action",
        call: "act",
        nth: 2,
        events: [opened, pressed, filled, closed],
      },
    ] as const)(
      "ends as uncertain after the lost answer to $input",
      /** The effect happened exactly once, and the own page is closed. */
      function endsUncertain({ call, nth, events }) {
        return Effect.scoped(
          Effect.gen(
            /** Lose one answer. */
            function* loseOne() {
              const { gate, browser } = yield* scene();

              browser.faults.loseAnswer({
                call,
                nth,
              });

              const outcome = yield* runCheck(browser.adapter, gate, demoCheck, unsaved);

              expect(outcome).toStrictEqual(openOutcome("uncertain"));

              expect(browser.events()).toStrictEqual(events);

              expect(countCalls(browser, call)).toBe(nth);

              expect(browser.pages()).toStrictEqual(untouched(browser));
            },
          ),
        );
      },
    );

    it.live.each([
      {
        call: "state",
        nth: 1,
      },
      {
        call: "state",
        nth: 2,
      },
      {
        call: "read",
        nth: 1,
      },
      {
        call: "read",
        nth: 2,
      },
      {
        call: "read",
        nth: 3,
      },
    ] as const)(
      "asks again after $call number $nth failed",
      /** A reading changes nothing, so one failure does not decide the check. */
      function repeatsReading({ call, nth }) {
        return Effect.scoped(
          Effect.gen(
            /** Fail one reading. */
            function* failOnce() {
              const { gate, browser } = yield* scene();

              browser.faults.loseAnswer({
                call,
                nth,
              });

              const outcome = yield* runCheck(browser.adapter, gate, demoCheck, unsaved);

              expect(outcome).toStrictEqual(passedOutcome);

              expect(browser.events()).toStrictEqual([opened, pressed, filled, closed]);
            },
          ),
        );
      },
    );
  },
);

/** Let every reading show the named element twice. */
function doubling(adapter: BrowserAdapter, doubled: Locator | null): BrowserAdapter {
  /** The element is the one to show twice. */
  function isDoubled({ role, name }: Element) {
    return role === doubled?.role && name === doubled.name;
  }

  /** Add the copy behind the other elements. */
  function double(elements: readonly Element[]) {
    return [...elements, ...elements.filter(isDoubled)];
  }

  return {
    ...adapter,
    read:
      /** Read the page first, then add the copy. */
      function readDoubled(target) {
        return adapter.read(target).pipe(Effect.map(double));
      },
  };
}

/** Name an element that the demo site does not have. */
const absent: Locator = {
  role: "button",
  name: "Missing",
};

const absentClick: BrowserCheck["steps"][number] = {
  action: "click",
  target: absent,
};

describe(
  "the elements",
  /** Check that an action needs exactly one element. */
  function describeElements() {
    it.live.each([
      {
        input: "no element for the first step",
        steps: [absentClick, ...demoSteps],
        doubled: null,
        events: [opened, closed],
      },
      {
        input: "no element for the second step",
        steps: [...demoSteps.slice(0, 1), absentClick, ...demoSteps.slice(1)],
        doubled: null,
        events: [opened, pressed, closed],
      },
      {
        input: "two elements for the first step",
        steps: demoSteps,
        doubled: demo.button,
        events: [opened, closed],
      },
    ])(
      "stops at $input",
      /** Neither that step nor a later one runs. */
      function stopsAtElement({ steps, doubled, events }) {
        return Effect.scoped(
          Effect.gen(
            /** Run the steps of the row. */
            function* runSteps() {
              const { gate, browser } = yield* scene();

              const check: BrowserCheck = {
                ...demoCheck,
                steps,
              };

              const outcome = yield* runCheck(
                doubling(browser.adapter, doubled),
                gate,
                check,
                unsaved,
              );

              expect(outcome).toStrictEqual(openOutcome("stale"));

              expect(browser.events()).toStrictEqual(events);
            },
          ),
        );
      },
    );

    it.live.each(["stale", "refused", "lost"] as const)(
      "reports %s from an action and asks for no other one",
      /** An element can disappear between the reading and the action. */
      function reportsActionFailure(reason) {
        return Effect.scoped(
          Effect.gen(
            /** Let the host refuse the action without an effect. */
            function* failAction() {
              const { gate, browser } = yield* scene();

              let asked = 0;

              /** Count the request and do nothing. */
              function refuse() {
                asked += 1;

                return Effect.fail(
                  new BrowserFailure({
                    reason,
                  }),
                );
              }

              const adapter: BrowserAdapter = {
                ...browser.adapter,
                act: refuse,
              };

              const outcome = yield* runCheck(adapter, gate, demoCheck, unsaved);

              expect(outcome).toStrictEqual(openOutcome(reason));

              expect(asked).toBe(1);

              expect(browser.events()).toStrictEqual([opened, closed]);
            },
          ),
        );
      },
    );
  },
);

/** Keep every picture that the browser claimed. */
function recording(adapter: BrowserAdapter, claims: PageCapture[]): BrowserAdapter {
  /** Note one claim. */
  function keep(claim: PageCapture) {
    /** Add it when the Effect runs. */
    function add() {
      claims.push(claim);
    }

    return Effect.sync(add);
  }

  return {
    ...adapter,
    capture:
      /** Take the picture and remember the claim. */
      function captureAndKeep(target) {
        return adapter.capture(target).pipe(Effect.tap(keep));
      },
  };
}

/** Run a check that asks for a picture, after the faults of the case are switched on. */
const takePicture = Effect.fn(
  /** Give the outcome with every claim of the browser. */
  function* runPictureCheck(
    check: BrowserCheck,
    options: BrowserOptions,
    prepare: (faults: BrowserFaults) => void,
  ) {
    const { gate, browser } = yield* scene(options);

    prepare(browser.faults);

    const claims: PageCapture[] = [];

    const outcome = yield* runCheck(recording(browser.adapter, claims), gate, check, unsaved);

    return {
      outcome,
      claims,
      events: browser.events(),
    };
  },
);

/** Leave the browser as it is. */
function keepBrowser() {}

/** Take the focus before the page is first read. */
function unfocusEarly({ unfocus }: BrowserFaults) {
  unfocus({
    call: "read",
    nth: 1,
    when: "before",
  });
}

/** Take the focus while the picture is taken. */
function unfocusLate({ unfocus }: BrowserFaults) {
  unfocus({
    call: "capture",
    nth: 1,
    when: "after",
  });
}

/** Show the decoy before the page is first read. */
function activateEarly({ switchActive }: BrowserFaults) {
  switchActive({
    call: "read",
    nth: 1,
    when: "before",
  });
}

/** Make the pictures too large. */
function enlarge({ oversizeCapture }: BrowserFaults) {
  oversizeCapture({
    call: "open",
    nth: 1,
    when: "after",
  });
}

/** Claim a file outside of the capture root. */
function misplace({ foreignFile }: BrowserFaults) {
  foreignFile({
    call: "open",
    nth: 1,
    when: "after",
  });
}

/** Expect a passed page whose picture could not be taken. The verdicts stay. */
const unfocusedOutcome: CheckOutcome = {
  ...passedOutcome,
  status: "inconclusive",
  reason: "unfocused",
};

describe(
  "the capture",
  /** Check when a picture is taken and what is returned for it. */
  function describeCapture() {
    it.live.each([
      {
        input: "a focused page",
        options: {},
        prepare: keepBrowser,
      },
      {
        input: "a page capture on a host that cannot tell the focus",
        options: {
          captureNeeds: "page",
          tellsFocus: false,
        },
        prepare: keepBrowser,
      },
      {
        input: "a page capture without the focus",
        options: {
          captureNeeds: "page",
        },
        prepare: unfocusEarly,
      },
      {
        input: "a page capture with the decoy active",
        options: {
          captureNeeds: "page",
        },
        prepare: activateEarly,
      },
    ] as const)(
      "returns the claim of $input",
      /** The one claim of the browser is returned as it is. */
      function returnsClaim({ options, prepare }) {
        return Effect.scoped(
          Effect.gen(
            /** Take the picture. */
            function* runCapture() {
              const { outcome, claims, events } = yield* takePicture(
                pictureCheck,
                options,
                prepare,
              );

              expect(outcome).toStrictEqual({
                ...passedOutcome,
                capture: claims[0],
              });

              expect(claims).toHaveLength(1);

              expect(claims[0]?.claim.path).toBe(`${ownPage}.png`);

              expect(events).toStrictEqual([opened, pressed, filled, pictured, closed]);
            },
          ),
        );
      },
    );

    it.live.each([
      {
        input: "a host that cannot tell",
        options: {
          tellsFocus: false,
        },
        prepare: keepBrowser,
        events: [opened, pressed, filled, closed],
      },
      {
        input: "a browser without the focus",
        options: {},
        prepare: unfocusEarly,
        events: [opened, pressed, filled, closed],
      },
      {
        input: "an active decoy",
        options: {},
        prepare: activateEarly,
        events: [opened, pressed, filled, closed],
      },
      {
        input: "a focus lost during the capture",
        options: {},
        prepare: unfocusLate,
        events: [opened, pressed, filled, pictured, closed],
      },
    ])(
      "returns no picture for $input",
      /** The check stays open for the lack of focus. */
      function refusesUnfocused({ options, prepare, events: expected }) {
        return Effect.scoped(
          Effect.gen(
            /** Ask for the picture. */
            function* runCapture() {
              const { outcome, events } = yield* takePicture(pictureCheck, options, prepare);

              expect(outcome).toStrictEqual(unfocusedOutcome);

              expect(events).toStrictEqual(expected);
            },
          ),
        );
      },
    );

    it.live(
      "keeps a failed assertion when the picture is missing",
      /** A missing picture takes only a pass away. */
      function keepsFailure() {
        return Effect.scoped(
          Effect.gen(
            /** Expect a second press that never happens, without the focus. */
            function* failWithoutPicture() {
              const check: BrowserCheck = {
                ...pictureCheck,
                assertions: [
                  {
                    id: "pressed-twice",
                    kind: "text",
                    target: demo.presses,
                    equals: "2",
                  },
                ],
              };

              const { outcome } = yield* takePicture(check, {}, unfocusEarly);

              expect(outcome).toStrictEqual({
                ...passedOutcome,
                status: "failed",
                assertions: [
                  {
                    id: "pressed-twice",
                    status: "failed",
                  },
                ],
              });
            },
          ),
        );
      },
    );

    it.live.each([
      {
        input: "an oversize picture",
        prepare: enlarge,
        path: `${ownPage}.png`,
        oversize: true,
      },
      {
        input: "a file outside of the root",
        prepare: misplace,
        path: `../${ownPage}.png`,
        oversize: false,
      },
    ])(
      "returns the claim of $input unchanged",
      /** The runner never opens the file. The tool refuses it later. */
      function passesClaim({ prepare, path, oversize }) {
        return Effect.scoped(
          Effect.gen(
            /** Take a picture that no reader would accept. */
            function* runCapture() {
              const { outcome, claims } = yield* takePicture(pictureCheck, {}, prepare);

              expect(outcome).toStrictEqual({
                ...passedOutcome,
                capture: claims[0],
              });

              expect(claims[0]?.claim.path).toBe(path);

              expect((claims[0]?.claim.size ?? 0) > 5_242_880).toBe(oversize);
            },
          ),
        );
      },
    );
  },
);

/** Show a refusal of this kind in the log of the gate from the first action on. */
function refusingGate(
  gate: Gate,
  browser: ControlledBrowser,
  kind: Gate["log"]["refused"][number]["kind"],
): Gate {
  return {
    shell: gate.shell,
    content: gate.content,

    /** Add the refusal to the true log. */
    get log() {
      const { log } = gate;

      const isDue = countCalls(browser, "act") > 0;

      return isDue
        ? {
            ...log,
            refused: [
              {
                kind,
              },
            ],
          }
        : log;
    },
  };
}

/** Expect a passed check beside one refusal that protected the page. */
const protectedOutcome: CheckOutcome = {
  ...passedOutcome,
  gate: {
    refused: 1,
  },
};

/** Expect an open check, because a refusal left the page incomplete. */
const incompleteOutcome: CheckOutcome = {
  ...protectedOutcome,
  status: "inconclusive",
  reason: "gate",
};

describe(
  "the refusals of the gate",
  /** Check which refusals leave a check open. */
  function describeRefusals() {
    it.live.each([
      {
        kind: "size",
        expected: incompleteOutcome,
      },
      {
        kind: "count",
        expected: incompleteOutcome,
      },
      {
        kind: "redirect",
        expected: protectedOutcome,
      },
      {
        kind: "attachment",
        expected: protectedOutcome,
      },
      {
        kind: "upgrade",
        expected: protectedOutcome,
      },
    ] as const)(
      "counts a refusal of kind $kind",
      /** Only an incomplete page takes the pass away. */
      function countsRefusal({ kind, expected }) {
        return Effect.scoped(
          Effect.gen(
            /** Run behind a gate that refused something. */
            function* runBehindRefusal() {
              const { gate, browser } = yield* scene();

              const outcome = yield* runCheck(
                browser.adapter,
                refusingGate(gate, browser, kind),
                demoCheck,
                unsaved,
              );

              expect(outcome).toStrictEqual(expected);
            },
          ),
        );
      },
    );

    it.live.each(["size", "count"] as const)(
      "leaves a failed assertion open after a refusal of kind %s",
      /** The verdicts stay as they were judged on the incomplete page. */
      function keepsVerdicts(kind) {
        return Effect.scoped(
          Effect.gen(
            /** Expect a second press that never happens, behind a gate that refused. */
            function* failBehindRefusal() {
              const { gate, browser } = yield* scene();

              const check: BrowserCheck = {
                ...demoCheck,
                assertions: [
                  {
                    id: "pressed-twice",
                    kind: "text",
                    target: demo.presses,
                    equals: "2",
                  },
                ],
              };

              const outcome = yield* runCheck(
                browser.adapter,
                refusingGate(gate, browser, kind),
                check,
                unsaved,
              );

              expect(outcome).toStrictEqual({
                ...incompleteOutcome,
                assertions: [
                  {
                    id: "pressed-twice",
                    status: "failed",
                  },
                ],
              });
            },
          ),
        );
      },
    );
  },
);

describe(
  "the closing",
  /** Check what becomes of the own page when something goes wrong. */
  function describeClosing() {
    it.live.each([
      {
        input: "a passing check",
        equals: "1",
        status: "passed",
      },
      {
        input: "a failing check",
        equals: "2",
        status: "failed",
      },
    ] as const)(
      "reports a page that stays after $input",
      /** A failed close changes no verdict. */
      function reportsLeftPage({ equals, status }) {
        return Effect.scoped(
          Effect.gen(
            /** Let the host refuse to close. */
            function* failClose() {
              const { gate, browser } = yield* scene();

              /** Leave the page open. */
              function refuse() {
                return Effect.fail(
                  new BrowserFailure({
                    reason: "refused",
                  }),
                );
              }

              const adapter: BrowserAdapter = {
                ...browser.adapter,
                close: refuse,
              };

              const check: BrowserCheck = {
                ...demoCheck,
                assertions: [
                  {
                    id: "presses",
                    kind: "text",
                    target: demo.presses,
                    equals,
                  },
                ],
              };

              const outcome = yield* runCheck(adapter, gate, check, unsaved);

              expect(outcome).toStrictEqual({
                ...passedOutcome,
                status,
                assertions: [
                  {
                    id: "presses",
                    status,
                  },
                ],
                cleanup: "left",
              });

              expect(browser.pages()).toStrictEqual([...untouched(browser), ownPage]);
            },
          ),
        );
      },
    );

    it.live.each(["read", "act"] as const)(
      "closes the page after a defect of %s",
      /** The defect reaches the caller after the page is closed. */
      function closesAfterDefect(broken) {
        return Effect.scoped(
          Effect.gen(
            /** Break one operation of the host. */
            function* breakHost() {
              const { gate, browser } = yield* scene();

              const defect = Error("The host broke");

              /** Die instead of answering. */
              function die() {
                return Effect.die(defect);
              }

              const adapter: BrowserAdapter = {
                ...browser.adapter,
                [broken]: die,
              };

              const caught = yield* runCheck(adapter, gate, demoCheck, unsaved).pipe(
                Effect.catchDefect(Effect.succeed),
              );

              expect(caught).toBe(defect);

              expect(browser.events()).toStrictEqual([opened, closed]);

              expect(browser.pages()).toStrictEqual(untouched(browser));
            },
          ),
        );
      },
    );
  },
);

/** Let an operation take effect and then never answer. */
function hanging(
  adapter: BrowserAdapter,
  operation: "read" | "act",
  reached: Deferred.Deferred<void>,
): BrowserAdapter {
  /** Report the arrival and wait for ever. */
  const stall = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never));

  if (operation === "read") {
    return {
      ...adapter,
      read:
        /** Read, then hang. */
        function hangRead(target) {
          return adapter.read(target).pipe(Effect.andThen(stall));
        },
    };
  }

  return {
    ...adapter,
    act:
      /** Act, then hang. */
      function hangAct(target, ref, step) {
        return adapter.act(target, ref, step).pipe(Effect.andThen(stall));
      },
  };
}

describe(
  "the interruption",
  /** Check that a stopped check leaves nothing running. */
  function describeInterruption() {
    it.live.each([
      {
        operation: "read",
        events: [opened, closed],
      },
      {
        operation: "act",
        events: [opened, pressed, closed],
      },
    ] as const)(
      "starts no other action and closes the page when interrupted during $operation",
      /** The interruption ends the check and runs its finalizer. */
      function closesOnInterrupt({ operation, events }) {
        return Effect.scoped(
          Effect.gen(
            /** Interrupt while the host does not answer. */
            function* interruptCheck() {
              const { gate, browser } = yield* scene();

              const reached = yield* Deferred.make<void>();

              const adapter = hanging(browser.adapter, operation, reached);

              const running = yield* Effect.forkChild(runCheck(adapter, gate, demoCheck, unsaved));

              yield* Deferred.await(reached);

              yield* Fiber.interrupt(running);

              expect(browser.events()).toStrictEqual(events);

              expect(browser.pages()).toStrictEqual(untouched(browser));
            },
          ),
        );
      },
    );
  },
);
