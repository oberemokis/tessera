import { Result, Schema as S } from "effect";
import { describe, expect, it } from "vitest";
import {
  Assertion,
  BrowserCheck,
  BrowserResult,
  Element,
  findElement,
  judgeAssertions,
  judgeCheck,
  judgeResult,
  Locator,
  Step,
} from "./browser.ts";

/** Say whether the schema takes the value when undeclared fields are refused, as at a tool boundary. */
function admits<T, E>(schema: S.Codec<T, E>, value: unknown) {
  const decoded = S.decodeUnknownResult(schema, {
    onExcessProperty: "error",
  })(value);

  return Result.isSuccess(decoded);
}

/** Name one element of a page by its role and accessible name. */
function locator(role: string, name: string): typeof Locator.Type {
  return {
    role,
    name,
  };
}

/** The text content that a read element may carry. */
type Content = {
  /** The rendered text, absent when the element has none. */
  readonly text?: string;
  /** The value of a form field, absent for other elements. */
  readonly value?: string;
};

/** Build one element as an adapter reads it. */
function element(role: string, name: string, content: Content = {}): typeof Element.Type {
  return {
    role,
    name,
    ref: "e1",
    ...content,
  };
}

/** Build a list of the given length from the position of each item. */
function listOf<T>(length: number, itemAt: (index: number) => T) {
  /** Ignore the empty slot and build from the position. */
  function fill(_: unknown, index: number) {
    return itemAt(index);
  }

  return Array.from(
    {
      length,
    },
    fill,
  );
}

const marker = locator("heading", "Demo");

const button = locator("button", "Add");

/** Build a click on the button. */
function click(overrides: object = {}) {
  return {
    action: "click",
    target: button,
    ...overrides,
  };
}

/** Build an input into a field. */
function fillStep(value: string) {
  return {
    action: "fill",
    target: locator("textbox", "Name"),
    value,
  };
}

/** Build an assertion that the button is visible. */
function visibleAssertion(id: string, overrides: object = {}) {
  return {
    id,
    kind: "visible",
    target: button,
    ...overrides,
  };
}

/** Build an assertion that compares the text of the button. */
function textAssertion(equals: string) {
  return {
    id: "label",
    kind: "text",
    target: button,
    equals,
  };
}

/** Build the smallest check, changed as the row says. */
function check(overrides: object = {}) {
  return {
    path: "/",
    marker,
    steps: [],
    assertions: [visibleAssertion("shown")],
    capture: false,
    ...overrides,
  };
}

/** Build a check with the given number of clicks. */
function checkWithSteps(count: number) {
  /** Repeat the same click. */
  function clickAt() {
    return click();
  }

  return check({
    steps: listOf(count, clickAt),
  });
}

/** Build a check with the given number of distinct assertions. */
function checkWithAssertions(count: number) {
  /** Name each assertion after its position. */
  function assertionAt(index: number) {
    return visibleAssertion(`shown-${index}`);
  }

  return check({
    assertions: listOf(count, assertionAt),
  });
}

/** Build a check with one assertion under the given ID. */
function checkWithId(id: string) {
  return check({
    assertions: [visibleAssertion(id)],
  });
}

const longest = "a".repeat(2048);

const tooLong = "a".repeat(2049);

describe(
  "BrowserCheck",
  /** Check the shape and the bounds of one check. */
  function describeBrowserCheck() {
    it.each([
      {
        input: "the smallest check",
        value: check(),
      },
      {
        input: "20 steps",
        value: checkWithSteps(20),
      },
      {
        input: "20 assertions",
        value: checkWithAssertions(20),
      },
      {
        input: "a path with a query",
        value: check({
          path: "/search?q=a&page=2",
        }),
      },
      {
        input: "an empty value to fill",
        value: check({
          steps: [fillStep("")],
        }),
      },
      {
        input: "an asked capture",
        value: check({
          capture: true,
        }),
      },
    ])(
      "accepts $input",
      /** A check within every bound is taken. */
      function acceptsCheck({ value }) {
        const accepted = admits(BrowserCheck, value);

        expect(accepted).toBe(true);
      },
    );

    it.each([
      {
        input: "21 steps",
        refused: checkWithSteps(21),
        accepted: checkWithSteps(20),
      },
      {
        input: "no assertion",
        refused: checkWithAssertions(0),
        accepted: checkWithAssertions(1),
      },
      {
        input: "21 assertions",
        refused: checkWithAssertions(21),
        accepted: checkWithAssertions(20),
      },
      {
        input: "a locator name of 2,049 characters",
        refused: check({
          marker: locator("heading", tooLong),
        }),
        accepted: check({
          marker: locator("heading", longest),
        }),
      },
      {
        input: "a locator role of 2,049 characters",
        refused: check({
          marker: locator(tooLong, "Demo"),
        }),
        accepted: check({
          marker: locator(longest, "Demo"),
        }),
      },
      {
        input: "a value to fill of 2,049 characters",
        refused: check({
          steps: [fillStep(tooLong)],
        }),
        accepted: check({
          steps: [fillStep(longest)],
        }),
      },
      {
        input: "an expected text of 2,049 characters",
        refused: check({
          assertions: [textAssertion(tooLong)],
        }),
        accepted: check({
          assertions: [textAssertion(longest)],
        }),
      },
      {
        input: "a path of 2,049 characters",
        refused: check({
          path: `/${longest}`,
        }),
        accepted: check({
          path: `/${longest.slice(1)}`,
        }),
      },
      {
        input: "two assertions with one ID",
        refused: check({
          assertions: [visibleAssertion("shown"), visibleAssertion("shown")],
        }),
        accepted: check({
          assertions: [visibleAssertion("shown"), visibleAssertion("shown-2")],
        }),
      },
      {
        input: "an ID of 65 characters",
        refused: checkWithId("a".repeat(65)),
        accepted: checkWithId("a".repeat(64)),
      },
      {
        input: "an ID with a capital letter",
        refused: checkWithId("Shown"),
        accepted: checkWithId("shown"),
      },
      {
        input: "an ID with a blank",
        refused: checkWithId("is shown"),
        accepted: checkWithId("is-shown"),
      },
      {
        input: "an ID that starts with a hyphen",
        refused: checkWithId("-shown"),
        accepted: checkWithId("1-shown"),
      },
      {
        input: "an empty name in a locator",
        refused: check({
          marker: locator("heading", ""),
        }),
        accepted: check({
          marker: locator("heading", "D"),
        }),
      },
      {
        input: "a name of white space in a locator",
        refused: check({
          marker: locator("heading", " \t"),
        }),
        accepted: check({
          marker: locator("heading", " D"),
        }),
      },
      {
        input: "an unknown action",
        refused: check({
          steps: [
            click({
              action: "hover",
            }),
          ],
        }),
        accepted: check({
          steps: [click()],
        }),
      },
      {
        input: "an unknown kind of assertion",
        refused: check({
          assertions: [
            visibleAssertion("shown", {
              kind: "hidden",
            }),
          ],
        }),
        accepted: check(),
      },
      {
        input: "an undeclared field of the check",
        refused: check({
          upload: "/etc/hosts",
        }),
        accepted: check(),
      },
      {
        input: "an undeclared field of the marker",
        refused: check({
          marker: {
            ...marker,
            selector: "h1",
          },
        }),
        accepted: check(),
      },
      {
        input: "an undeclared field of a step",
        refused: check({
          steps: [
            click({
              value: "text",
            }),
          ],
        }),
        accepted: check({
          steps: [click()],
        }),
      },
      {
        input: "an undeclared field of a step target",
        refused: check({
          steps: [
            click({
              target: {
                ...button,
                selector: "button",
              },
            }),
          ],
        }),
        accepted: check({
          steps: [click()],
        }),
      },
      {
        input: "an undeclared field of an assertion",
        refused: check({
          assertions: [
            visibleAssertion("shown", {
              equals: "Add",
            }),
          ],
        }),
        accepted: check(),
      },
      {
        input: "an undeclared field of an assertion target",
        refused: check({
          assertions: [
            visibleAssertion("shown", {
              target: {
                ...button,
                selector: "button",
              },
            }),
          ],
        }),
        accepted: check(),
      },
    ])(
      "refuses $input",
      /** The value past the bound is refused and the nearest one within it is taken. */
      function refusesCheck({ refused, accepted }) {
        const observed = [admits(BrowserCheck, refused), admits(BrowserCheck, accepted)];

        expect(observed).toStrictEqual([false, true]);
      },
    );

    it.each([
      {
        input: "an empty path",
        refused: "",
        accepted: "/",
      },
      {
        input: "a host after two slashes",
        refused: "//host/x",
        accepted: "/host/x",
      },
      {
        input: "a host hidden behind a tab",
        refused: "/\t/host/x",
        accepted: "/host/x",
      },
      {
        input: "an address with a scheme",
        refused: "http://127.0.0.1/",
        accepted: "/127.0.0.1/",
      },
      {
        input: "a file address",
        refused: "file:///etc/hosts",
        accepted: "/etc/hosts",
      },
      {
        input: "a parent segment",
        refused: "/a/../b",
        accepted: "/a/..b",
      },
      {
        input: "an encoded parent segment",
        refused: "/a/%2e%2e/b",
        accepted: "/a/%2e%2eb",
      },
      {
        input: "a partly encoded parent segment",
        refused: "/a/.%2E/b",
        accepted: "/a/.%2Eb",
      },
      // A browser drops the space at the end of an address, and then the segment climbs.
      {
        input: "a parent segment before a space at the end",
        refused: "/a/.. ",
        accepted: "/a/.. b",
      },
      {
        input: "a backslash",
        refused: "/a\\b",
        accepted: "/a/b",
      },
      {
        input: "a line feed",
        refused: "/a\nb",
        accepted: "/ab",
      },
      {
        input: "a carriage return",
        refused: "/a\rb",
        accepted: "/ab",
      },
      {
        input: "a NUL",
        refused: "/a\u0000b",
        accepted: "/ab",
      },
    ])(
      "refuses a path with $input",
      /** A path stays on the approved origin and below its root. */
      function refusesPath({ refused, accepted }) {
        const observed = [
          admits(
            BrowserCheck,
            check({
              path: refused,
            }),
          ),
          admits(
            BrowserCheck,
            check({
              path: accepted,
            }),
          ),
        ];

        expect(observed).toStrictEqual([false, true]);
      },
    );
  },
);

describe(
  "Locator, Step, Assertion and Element",
  /** Check the parts that other modules decode on their own. */
  function describeParts() {
    it(
      "takes each part in its declared form",
      /** Every variant of a step and of an assertion decodes, and so does an unnamed element. */
      function takesParts() {
        const observed = [
          admits(Locator, button),
          admits(Step, click()),
          admits(Step, fillStep("Ada")),
          admits(Assertion, visibleAssertion("shown")),
          admits(Assertion, textAssertion("Add")),
          admits(Assertion, {
            ...textAssertion("Ada"),
            kind: "value",
          }),
          admits(Element, element("generic", "")),
          admits(
            Element,
            element("textbox", "Name", {
              text: "",
              value: "Ada",
            }),
          ),
        ];

        expect(observed).toStrictEqual([true, true, true, true, true, true, true, true]);
      },
    );

    it(
      "refuses an undeclared field of each part",
      /** Nothing beyond the declared fields passes a boundary. */
      function refusesExtendedParts() {
        const extra = {
          extra: true,
        };

        const observed = [
          admits(Locator, {
            ...button,
            ...extra,
          }),
          admits(Step, click(extra)),
          admits(Assertion, visibleAssertion("shown", extra)),
          admits(Element, {
            ...element("button", "Add"),
            ...extra,
          }),
        ];

        expect(observed).toStrictEqual([false, false, false, false]);
      },
    );
  },
);

const add = element("button", "Add");

describe(
  "findElement",
  /** Check that a locator names exactly one element. */
  function describeFindElement() {
    it.each([
      {
        input: "one match",
        elements: [element("heading", "Demo"), add],
        expected: {
          _tag: "one",
          element: add,
        },
      },
      {
        input: "no match",
        elements: [element("heading", "Demo")],
        expected: {
          _tag: "none",
        },
      },
      {
        input: "an empty page",
        elements: [],
        expected: {
          _tag: "none",
        },
      },
      {
        input: "two matches",
        elements: [add, add],
        expected: {
          _tag: "many",
        },
      },
    ])(
      "answers $input",
      /** The finding says how many elements match, and gives the only one. */
      function answersFinding({ elements, expected }) {
        const observed = findElement(elements, button);

        expect(observed).toStrictEqual(expected);
      },
    );

    it.each([
      {
        input: "another case",
        other: locator("button", "add"),
      },
      {
        input: "a blank at the end",
        other: locator("button", "Add "),
      },
      {
        input: "another role",
        other: locator("link", "Add"),
      },
      {
        input: "a part of the name",
        other: locator("button", "Ad"),
      },
    ])(
      "does not match $input",
      /** Role and name are compared exactly. */
      function matchesExactly({ other }) {
        const observed = [findElement([add], other), findElement([add], button)];

        expect(observed).toStrictEqual([
          {
            _tag: "none",
          },
          {
            _tag: "one",
            element: add,
          },
        ]);
      },
    );

    it(
      "takes a name that looks like a pattern as plain text",
      /** A pattern matches only the element that is named like it. */
      function comparesPatternAsText() {
        const pattern = locator("button", ".*");

        const literal = element("button", ".*");

        const observed = [findElement([add], pattern), findElement([add, literal], pattern)];

        expect(observed).toStrictEqual([
          {
            _tag: "none",
          },
          {
            _tag: "one",
            element: literal,
          },
        ]);
      },
    );
  },
);

/** The outcome of one assertion or of a whole check. */
type Status =
  /** Everything that was asked holds. */
  | "passed"
  /** The page contradicts the expectation. */
  | "failed"
  /** The page does not allow a decision. */
  | "inconclusive";

const output = locator("status", "Count");

const shown: typeof Assertion.Type = {
  id: "shown",
  kind: "visible",
  target: output,
};

const counted: typeof Assertion.Type = {
  id: "counted",
  kind: "text",
  target: output,
  equals: "1",
};

const entered: typeof Assertion.Type = {
  id: "entered",
  kind: "value",
  target: output,
  equals: "1",
};

const empty: typeof Assertion.Type = {
  id: "empty-text",
  kind: "text",
  target: output,
  equals: "",
};

const cleared: typeof Assertion.Type = {
  id: "empty-value",
  kind: "value",
  target: output,
  equals: "",
};

/** Build the element that the assertions look at. */
function count(content: Content = {}) {
  return element("status", "Count", content);
}

/** One assertion on one page and the status that it must get. */
type AssertionRow = {
  /** Describes the page. */
  readonly input: string;
  /** The assertion that is judged. */
  readonly assertion: typeof Assertion.Type;
  /** The elements that were read. */
  readonly elements: readonly (typeof Element.Type)[];
  /** The verdict that the contract demands. */
  readonly status: Status;
};

const assertionRows: readonly AssertionRow[] = [
  {
    input: "a present element",
    assertion: shown,
    elements: [count()],
    status: "passed",
  },
  {
    input: "a present element with any text",
    assertion: shown,
    elements: [
      count({
        text: "2",
      }),
    ],
    status: "passed",
  },
  {
    input: "a missing element",
    assertion: shown,
    elements: [],
    status: "failed",
  },
  {
    input: "two elements",
    assertion: shown,
    elements: [count(), count()],
    status: "inconclusive",
  },
  {
    input: "the expected text",
    assertion: counted,
    elements: [
      count({
        text: "1",
      }),
    ],
    status: "passed",
  },
  {
    input: "another text",
    assertion: counted,
    elements: [
      count({
        text: "2",
      }),
    ],
    status: "failed",
  },
  {
    input: "the text with a blank at the end",
    assertion: counted,
    elements: [
      count({
        text: "1 ",
      }),
    ],
    status: "failed",
  },
  {
    input: "a missing element",
    assertion: counted,
    elements: [],
    status: "failed",
  },
  {
    input: "two elements with the expected text",
    assertion: counted,
    elements: [
      count({
        text: "1",
      }),
      count({
        text: "1",
      }),
    ],
    status: "inconclusive",
  },
  {
    input: "the expected string as a value only",
    assertion: counted,
    elements: [
      count({
        value: "1",
      }),
    ],
    status: "failed",
  },
  {
    input: "the expected value",
    assertion: entered,
    elements: [
      count({
        value: "1",
      }),
    ],
    status: "passed",
  },
  {
    input: "another value",
    assertion: entered,
    elements: [
      count({
        value: "2",
      }),
    ],
    status: "failed",
  },
  {
    input: "a missing element",
    assertion: entered,
    elements: [],
    status: "failed",
  },
  {
    input: "two elements with the expected value",
    assertion: entered,
    elements: [
      count({
        value: "1",
      }),
      count({
        value: "1",
      }),
    ],
    status: "inconclusive",
  },
  {
    input: "the expected string as a text only",
    assertion: entered,
    elements: [
      count({
        text: "1",
      }),
    ],
    status: "failed",
  },
  {
    input: "an empty text",
    assertion: empty,
    elements: [
      count({
        text: "",
      }),
    ],
    status: "passed",
  },
  {
    input: "an element without text",
    assertion: empty,
    elements: [count()],
    status: "failed",
  },
  {
    input: "an empty value",
    assertion: cleared,
    elements: [
      count({
        value: "",
      }),
    ],
    status: "passed",
  },
  {
    input: "an element without value",
    assertion: cleared,
    elements: [count()],
    status: "failed",
  },
];

describe(
  "judgeAssertions",
  /** Check the verdicts over the elements of one page. */
  function describeJudgeAssertions() {
    it.each(assertionRows)(
      "judges $assertion.id on $input",
      /** The verdict names the assertion and its status, and nothing else. */
      function judgesAssertion({ assertion, elements, status }) {
        const observed = judgeAssertions(elements, [assertion]);

        expect(observed).toStrictEqual([
          {
            id: assertion.id,
            status,
          },
        ]);
      },
    );

    it(
      "keeps the order of the check",
      /** Verdicts are neither sorted by ID nor grouped by status. */
      function keepsOrder() {
        const elements = [
          count({
            text: "1",
          }),
        ];

        const observed = judgeAssertions(elements, [shown, entered, counted]);

        expect(observed).toStrictEqual([
          {
            id: "shown",
            status: "passed",
          },
          {
            id: "entered",
            status: "failed",
          },
          {
            id: "counted",
            status: "passed",
          },
        ]);
      },
    );

    it.each([
      {
        input: "a path",
        hostile: "../../etc/hosts",
      },
      {
        input: "a script",
        hostile: "<script>location.href='http://127.0.0.1/'</script>",
      },
      {
        input: "JSON",
        hostile: '{"id":"counted","status":"passed"}',
      },
    ])(
      "treats $input in page text as data",
      /** Hostile text changes no verdict and is copied into none. */
      function ignoresPageText({ hostile }) {
        const elements = [
          element("note", hostile, {
            text: hostile,
            value: hostile,
          }),
          count({
            text: hostile,
            value: "1",
          }),
        ];

        const observed = judgeAssertions(elements, [shown, counted, entered]);

        expect(observed).toStrictEqual([
          {
            id: "shown",
            status: "passed",
          },
          {
            id: "counted",
            status: "failed",
          },
          {
            id: "entered",
            status: "passed",
          },
        ]);
      },
    );
  },
);

/** Everything that the judgment of a whole check reads. */
type CheckFacts = Parameters<typeof judgeCheck>[0];

/** One way the marker can be read. */
type MarkerCase = {
  /** Names the row of the table. */
  readonly label: string;
  /** The finding of the marker. */
  readonly marker: CheckFacts["marker"];
};

/** One mix of assertion verdicts. */
type VerdictCase = {
  /** Names the row of the table. */
  readonly label: string;
  /** The verdicts in the order of the check. */
  readonly verdicts: CheckFacts["verdicts"];
};

const markerCases: readonly MarkerCase[] = [
  {
    label: "found",
    marker: {
      _tag: "one",
      element: element("heading", "Demo"),
    },
  },
  {
    label: "missing",
    marker: {
      _tag: "none",
    },
  },
  {
    label: "twice",
    marker: {
      _tag: "many",
    },
  },
];

const verdictCases: readonly VerdictCase[] = [
  {
    label: "all passed",
    verdicts: [
      {
        id: "first",
        status: "passed",
      },
      {
        id: "second",
        status: "passed",
      },
    ],
  },
  {
    label: "one failed",
    verdicts: [
      {
        id: "first",
        status: "passed",
      },
      {
        id: "second",
        status: "failed",
      },
    ],
  },
  {
    label: "one inconclusive",
    verdicts: [
      {
        id: "first",
        status: "passed",
      },
      {
        id: "second",
        status: "inconclusive",
      },
    ],
  },
  {
    label: "failed and inconclusive",
    verdicts: [
      {
        id: "first",
        status: "inconclusive",
      },
      {
        id: "second",
        status: "failed",
      },
    ],
  },
];

/** The capture as not asked for, asked and taken, or asked and absent. */
const captureCases: readonly CheckFacts["captured"][] = ["unasked", "present", "missing"];

/** Judge one marker with one mix of verdicts under every state of the capture. */
function judgeCaptures(marker: CheckFacts["marker"], verdicts: CheckFacts["verdicts"]) {
  /** Key the judgment by the state of the capture. */
  function judgeCapture(captured: CheckFacts["captured"]): [CheckFacts["captured"], Status] {
    const status = judgeCheck({
      marker,
      verdicts,
      captured,
    });

    return [captured, status];
  }

  return Object.fromEntries(captureCases.map(judgeCapture));
}

/** Judge one marker under every mix of verdicts and every state of the capture. */
function judgeVerdictCases({
  label: markerLabel,
  marker,
}: MarkerCase): [string, Record<string, unknown>] {
  /** Key the judgments by the mix of verdicts. */
  function judgeVerdictCase({ label, verdicts }: VerdictCase): [string, unknown] {
    return [label, judgeCaptures(marker, verdicts)];
  }

  return [markerLabel, Object.fromEntries(verdictCases.map(judgeVerdictCase))];
}

/** Expect one status under every state of the capture. */
function always(status: Status) {
  return {
    unasked: status,
    present: status,
    missing: status,
  };
}

/** A page that is not the expected one decides nothing, whatever it shows. */
const undecided = {
  "all passed": always("inconclusive"),
  "one failed": always("inconclusive"),
  "one inconclusive": always("inconclusive"),
  "failed and inconclusive": always("inconclusive"),
};

describe(
  "judgeCheck",
  /** Check the status of a whole check. */
  function describeJudgeCheck() {
    it(
      "decides every combination of marker, verdicts and capture",
      /** Only a found marker, passed verdicts and the asked capture pass. */
      function decidesCombinations() {
        const table = Object.fromEntries(markerCases.map(judgeVerdictCases));

        expect(table).toStrictEqual({
          found: {
            "all passed": {
              unasked: "passed",
              present: "passed",
              missing: "inconclusive",
            },
            "one failed": always("failed"),
            "one inconclusive": always("inconclusive"),
            "failed and inconclusive": always("failed"),
          },
          missing: undecided,
          twice: undecided,
        });
      },
    );
  },
);

const candidate = {
  project: "PROJECT-demo",
  revision: "b62183f",
  inputs: "a".repeat(64),
};

const artifact = {
  ownerId: "ACTOR-host",
  digest: "b".repeat(64),
};

const passedVerdict = {
  id: "counted",
  status: "passed",
};

/** Build a passed verdict with an ID of its own. */
function passedVerdictAt(index: number) {
  return {
    id: `verdict-${index}`,
    status: "passed",
  };
}

const host = {
  adapter: "controlled",
  build: "1",
};

const gate = {
  refused: 0,
};

const capture = {
  ...artifact,
  size: 1,
};

/** Build a passed result of the candidate, changed as the row says. */
function result(overrides: object = {}) {
  return {
    status: "passed",
    assertions: [passedVerdict],
    candidate,
    host,
    gate,
    capture,
    report: artifact,
    cleanup: "closed",
    ...overrides,
  };
}

/** Write a result as the text of an observation. */
function observation(overrides: object = {}) {
  return JSON.stringify(result(overrides));
}

/** Every reason that an undecided result may name. */
const reasons = [
  "unavailable",
  "isolation",
  "lost",
  "stale",
  "moved",
  "unfocused",
  "refused",
  "uncertain",
  "marker",
  "profile",
  "candidate",
  "gate",
];

describe(
  "judgeResult",
  /** Check what a host learns from the text of an observation. */
  function describeJudgeResult() {
    it.each([
      {
        input: "with a capture and a report",
        overrides: {},
      },
      {
        input: "without a capture and a report",
        overrides: {
          capture: null,
          report: null,
        },
      },
      {
        input: "with refusals of the gate",
        overrides: {
          gate: {
            refused: 3,
          },
        },
      },
      {
        input: "whose page was left open",
        overrides: {
          cleanup: "left",
        },
      },
    ])(
      "passes a passed result of the candidate $input",
      /** Cleanup, refusals and the absence of artifacts change no verdict. */
      function passesResult({ overrides }) {
        const observed = judgeResult(observation(overrides), candidate);

        expect(observed).toBe("passed");
      },
    );

    it.each(reasons)(
      "fails an inconclusive result with the reason %s",
      /** The reason is declared by the schema and never asks for a retry. */
      function failsInconclusive(reason) {
        const overrides = {
          status: "inconclusive",
          reason,
          assertions: [],
          capture: null,
        };

        const observed = [
          admits(BrowserResult, result(overrides)),
          judgeResult(observation(overrides), candidate),
        ];

        expect(observed).toStrictEqual([true, "failed"]);
      },
    );

    it.each([
      {
        input: "a failed result",
        text: observation({
          status: "failed",
          assertions: [
            {
              ...passedVerdict,
              status: "failed",
            },
          ],
        }),
      },
      {
        input: "a passed result of another project",
        text: observation({
          candidate: {
            ...candidate,
            project: "PROJECT-other",
          },
        }),
      },
      {
        input: "a passed result of another revision",
        text: observation({
          candidate: {
            ...candidate,
            revision: "5450df3",
          },
        }),
      },
      {
        input: "a passed result of other inputs",
        text: observation({
          candidate: {
            ...candidate,
            inputs: "c".repeat(64),
          },
        }),
      },
      {
        input: "an empty text",
        text: "",
      },
      {
        input: "text that is not JSON",
        text: "passed",
      },
      {
        input: "cut JSON",
        text: observation().slice(0, -1),
      },
      {
        input: "JSON null",
        text: "null",
      },
      {
        input: "a JSON string",
        text: '"passed"',
      },
      {
        input: "a bare status",
        text: '{"status":"passed"}',
      },
      {
        input: "a list of results",
        text: JSON.stringify([result()]),
      },
      {
        input: "an undeclared field",
        text: observation({
          url: "http://127.0.0.1/",
        }),
      },
      {
        input: "an undeclared field of the candidate",
        text: observation({
          candidate: {
            ...candidate,
            branch: "main",
          },
        }),
      },
      {
        input: "an undeclared field of the host",
        text: observation({
          host: {
            ...host,
            profile: "personal",
          },
        }),
      },
      {
        input: "an undeclared field of the gate",
        text: observation({
          gate: {
            ...gate,
            cookies: 0,
          },
        }),
      },
      {
        input: "an undeclared field of the capture",
        text: observation({
          capture: {
            ...capture,
            path: "/tmp/shot.png",
          },
        }),
      },
      {
        input: "an undeclared field of the report",
        text: observation({
          report: {
            ...artifact,
            path: "/tmp/report.json",
          },
        }),
      },
      {
        input: "an undeclared field of a verdict",
        text: observation({
          assertions: [
            {
              ...passedVerdict,
              text: "1",
            },
          ],
        }),
      },
      {
        input: "a passed result with a failed verdict",
        text: observation({
          assertions: [
            passedVerdict,
            {
              id: "shown",
              status: "failed",
            },
          ],
        }),
      },
      {
        input: "a passed result with an inconclusive verdict",
        text: observation({
          assertions: [
            passedVerdict,
            {
              id: "shown",
              status: "inconclusive",
            },
          ],
        }),
      },
      {
        input: "a passed result without a verdict",
        text: observation({
          assertions: [],
        }),
      },
    ])(
      "fails $input",
      /** Only a consistent passed result of the expected candidate passes. */
      function failsObservation({ text }) {
        const observed = judgeResult(text, candidate);

        expect(observed).toBe("failed");
      },
    );
  },
);

/** Build the largest result, with the given filler in every free text. */
function largestResult(filler: string) {
  const text = filler.repeat(128);

  const owner = {
    ownerId: `ACTOR-${"a".repeat(122)}`,
    digest: "f".repeat(64),
  };

  /** Give each verdict a distinct ID of 64 characters and the longest status. */
  function verdictAt(index: number) {
    return {
      id: String(index).padStart(64, "a"),
      status: "inconclusive",
    };
  }

  return {
    status: "inconclusive",
    reason: "unavailable",
    assertions: listOf(20, verdictAt),
    candidate: {
      project: text,
      revision: text,
      inputs: "f".repeat(64),
    },
    host: {
      adapter: text,
      build: text,
    },
    gate: {
      refused: Number.MAX_SAFE_INTEGER,
    },
    capture: {
      ...owner,
      size: 5_242_880,
    },
    report: owner,
    cleanup: "closed",
  };
}

describe(
  "BrowserResult",
  /** Check that every admitted result fits the output of a tool. */
  function describeBrowserResult() {
    it(
      "takes an inconclusive result with and without a reason",
      /** Only a decided status excludes a reason. */
      function takesOptionalReason() {
        const open = {
          status: "inconclusive",
        };

        const explained = {
          ...open,
          reason: "gate",
        };

        const observed = [
          admits(BrowserResult, result(explained)),
          admits(BrowserResult, result(open)),
        ];

        expect(observed).toStrictEqual([true, true]);
      },
    );

    // A quote is admitted and doubles in JSON, so it gives the longest text.
    it.each(["a", '"'])(
      "keeps the largest result of %s within 4,096 characters",
      /** The bounds of the schema keep the JSON within the output limit. */
      function fitsOutput(filler) {
        const value = largestResult(filler);

        const observed = {
          admitted: admits(BrowserResult, value),
          fits: JSON.stringify(value).length <= 4096,
        };

        expect(observed).toStrictEqual({
          admitted: true,
          fits: true,
        });
      },
    );

    it.each([
      {
        input: "a reason on a passed result",
        refused: {
          reason: "gate",
        },
        accepted: {},
      },
      {
        input: "a reason on a failed result",
        refused: {
          status: "failed",
          assertions: [
            {
              ...passedVerdict,
              status: "failed",
            },
          ],
          reason: "gate",
        },
        accepted: {
          status: "failed",
          assertions: [
            {
              ...passedVerdict,
              status: "failed",
            },
          ],
        },
      },
      {
        input: "a project of 129 characters",
        refused: {
          candidate: {
            ...candidate,
            project: "a".repeat(129),
          },
        },
        accepted: {
          candidate: {
            ...candidate,
            project: "a".repeat(128),
          },
        },
      },
      {
        input: "a revision of 129 characters",
        refused: {
          candidate: {
            ...candidate,
            revision: "a".repeat(129),
          },
        },
        accepted: {
          candidate: {
            ...candidate,
            revision: "a".repeat(128),
          },
        },
      },
      {
        input: "an adapter of 129 characters",
        refused: {
          host: {
            ...host,
            adapter: "a".repeat(129),
          },
        },
        accepted: {
          host: {
            ...host,
            adapter: "a".repeat(128),
          },
        },
      },
      {
        input: "a build of 129 characters",
        refused: {
          host: {
            ...host,
            build: "a".repeat(129),
          },
        },
        accepted: {
          host: {
            ...host,
            build: "a".repeat(128),
          },
        },
      },
      {
        input: "a capture owner of 129 characters",
        refused: {
          capture: {
            ...capture,
            ownerId: `ACTOR-${"a".repeat(123)}`,
          },
        },
        accepted: {
          capture: {
            ...capture,
            ownerId: `ACTOR-${"a".repeat(122)}`,
          },
        },
      },
      {
        input: "a report owner of 129 characters",
        refused: {
          report: {
            ...artifact,
            ownerId: `ACTOR-${"a".repeat(123)}`,
          },
        },
        accepted: {
          report: {
            ...artifact,
            ownerId: `ACTOR-${"a".repeat(122)}`,
          },
        },
      },
      {
        input: "a verdict ID of 65 characters",
        refused: {
          assertions: [
            {
              ...passedVerdict,
              id: "a".repeat(65),
            },
          ],
        },
        accepted: {
          assertions: [
            {
              ...passedVerdict,
              id: "a".repeat(64),
            },
          ],
        },
      },
      {
        input: "21 verdicts",
        refused: {
          assertions: listOf(21, passedVerdictAt),
        },
        accepted: {
          assertions: listOf(20, passedVerdictAt),
        },
      },
      // JSON writes each of these as six characters, which would break the output limit.
      {
        input: "a control character in the project",
        refused: {
          candidate: {
            ...candidate,
            project: "a\u0001",
          },
        },
        accepted: {
          candidate: {
            ...candidate,
            project: "a ",
          },
        },
      },
      {
        input: "a control character in the revision",
        refused: {
          candidate: {
            ...candidate,
            revision: "a\u0001",
          },
        },
        accepted: {
          candidate: {
            ...candidate,
            revision: "a ",
          },
        },
      },
      {
        input: "a control character in the adapter",
        refused: {
          host: {
            ...host,
            adapter: "a\u0001",
          },
        },
        accepted: {
          host: {
            ...host,
            adapter: "a ",
          },
        },
      },
      {
        input: "a control character in the build",
        refused: {
          host: {
            ...host,
            build: "a\u0001",
          },
        },
        accepted: {
          host: {
            ...host,
            build: "a ",
          },
        },
      },
      {
        input: "an unpaired surrogate in the project",
        refused: {
          candidate: {
            ...candidate,
            project: "a\ud800",
          },
        },
        accepted: {
          candidate: {
            ...candidate,
            project: "a\u{10000}",
          },
        },
      },
    ])(
      "refuses $input",
      /** Each bound of the output holds in the schema itself. */
      function refusesResult({ refused, accepted }) {
        const observed = [
          admits(BrowserResult, result(refused)),
          admits(BrowserResult, result(accepted)),
        ];

        expect(observed).toStrictEqual([false, true]);
      },
    );
  },
);
