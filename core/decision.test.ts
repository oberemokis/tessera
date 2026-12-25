import { Result, Schema as S } from "effect";
import { describe, expect, it } from "vitest";
import {
  judgeReply,
  Reply,
  transition,
  type DecisionState,
  type Field,
  type Found,
  Shown,
} from "./decision.ts";

/** A field that takes exactly one of its choices. */
const colour: Field = {
  key: "colour",
  label: "Colour",
  choices: ["red", "blue"],
  freeText: false,
  many: false,
};

/** A field that takes one of its choices or a free text. */
const note: Field = {
  key: "note",
  label: "Note",
  choices: ["none"],
  freeText: true,
  many: false,
};

/** A field that takes several of its choices. */
const tags: Field = {
  key: "tags",
  label: "Tags",
  choices: ["fast", "safe", "small"],
  freeText: false,
  many: true,
};

/** A field that takes several values, also free texts. */
const openTags: Field = {
  ...tags,
  freeText: true,
};

/** Show a question with the given fields. */
function question(...fields: [Field, ...Field[]]): Shown {
  return {
    kind: "question",
    title: "How should the work continue?",
    fields,
  };
}

/** A permission request for one tool call. */
const permission: Shown = {
  kind: "permission",
  action: "bash",
  resources: ["git push"],
  input: '{"command":"git push"}',
};

/** Answer a question with the given values. */
function answer(values: Readonly<Record<string, string | readonly string[]>>): Reply {
  return {
    kind: "answer",
    values,
  };
}

/** Let the tool run once. */
const once: Reply = {
  kind: "permission",
  decision: "once",
};

/** Keep the tool from running. */
const reject: Reply = {
  kind: "permission",
  decision: "reject",
};

/** Close a question without an answer. */
const dismiss: Reply = {
  kind: "dismiss",
};

/** One reply that the request takes. */
type Acceptance = {
  /** Name the case. */
  readonly input: string;

  /** The request that the client saw. */
  readonly shown: Shown;

  /** The reply of the client. */
  readonly reply: Reply;
};

/** One refused reply beside the nearest reply that the same request takes. */
type Refusal = {
  /** Name the case. */
  readonly input: string;

  /** The request that the client saw. */
  readonly shown: Shown;

  /** The reply that the request does not take. */
  readonly refused: Reply;

  /** The nearest reply that the request takes. */
  readonly accepted: Reply;

  /** Why the first reply is refused. */
  readonly reason: Exclude<ReturnType<typeof judgeReply>, "ok">;
};

/** Every form of reply that a request takes. */
const acceptances: readonly Acceptance[] = [
  {
    input: "an offered choice",
    shown: question(colour),
    reply: answer({
      colour: "red",
    }),
  },
  {
    input: "the other offered choice",
    shown: question(colour),
    reply: answer({
      colour: "blue",
    }),
  },
  {
    input: "an offered choice where free text is allowed",
    shown: question(note),
    reply: answer({
      note: "none",
    }),
  },
  {
    input: "a free text where it is allowed",
    shown: question(note),
    reply: answer({
      note: "Ship it on Monday",
    }),
  },
  {
    input: "one choice in a list where several are allowed",
    shown: question(tags),
    reply: answer({
      tags: ["fast"],
    }),
  },
  {
    input: "two different choices where several are allowed",
    shown: question(tags),
    reply: answer({
      tags: ["fast", "safe"],
    }),
  },
  {
    input: "a choice and a free text where both are allowed",
    shown: question(openTags),
    reply: answer({
      tags: ["fast", "cheap"],
    }),
  },
  {
    input: "two fields together",
    shown: question(colour, note),
    reply: answer({
      colour: "red",
      note: "later",
    }),
  },
  {
    input: "a dismissal of a question",
    shown: question(colour),
    reply: dismiss,
  },
  {
    input: "once for a permission",
    shown: permission,
    reply: once,
  },
  {
    input: "reject for a permission",
    shown: permission,
    reply: reject,
  },
];

/** Every answer that a question does not take. */
const refusedAnswers: readonly Refusal[] = [
  {
    input: "no value at all",
    shown: question(colour),
    refused: answer({}),
    accepted: answer({
      colour: "red",
    }),
    reason: "missingField",
  },
  {
    input: "the second of two fields missing",
    shown: question(colour, note),
    refused: answer({
      colour: "red",
    }),
    accepted: answer({
      colour: "red",
      note: "later",
    }),
    reason: "missingField",
  },
  {
    input: "the first of two fields missing",
    shown: question(colour, note),
    refused: answer({
      note: "later",
    }),
    accepted: answer({
      colour: "red",
      note: "later",
    }),
    reason: "missingField",
  },
  {
    input: "an unknown key",
    shown: question(colour),
    refused: answer({
      colour: "red",
      size: "large",
    }),
    accepted: answer({
      colour: "red",
    }),
    reason: "unknownField",
  },
  {
    input: "a text outside the choices without free text",
    shown: question(colour),
    refused: answer({
      colour: "green",
    }),
    accepted: answer({
      colour: "red",
    }),
    reason: "notAChoice",
  },
  {
    input: "a choice in another case",
    shown: question(colour),
    refused: answer({
      colour: "Red",
    }),
    accepted: answer({
      colour: "red",
    }),
    reason: "notAChoice",
  },
  {
    input: "a choice with a blank at its end",
    shown: question(colour),
    refused: answer({
      colour: "red ",
    }),
    accepted: answer({
      colour: "red",
    }),
    reason: "notAChoice",
  },
  {
    input: "an empty text where free text is allowed",
    shown: question(note),
    refused: answer({
      note: "",
    }),
    accepted: answer({
      note: "x",
    }),
    reason: "empty",
  },
  {
    input: "a text of blanks where free text is allowed",
    shown: question(note),
    refused: answer({
      note: " \n\t",
    }),
    accepted: answer({
      note: " x ",
    }),
    reason: "empty",
  },
  {
    input: "a blank text where only choices are allowed",
    shown: question(colour),
    refused: answer({
      colour: " ",
    }),
    accepted: answer({
      colour: "red",
    }),
    reason: "empty",
  },
  {
    input: "an empty list",
    shown: question(tags),
    refused: answer({
      tags: [],
    }),
    accepted: answer({
      tags: ["fast"],
    }),
    reason: "empty",
  },
  {
    input: "a blank text inside a list",
    shown: question(openTags),
    refused: answer({
      tags: ["fast", " "],
    }),
    accepted: answer({
      tags: ["fast", "cheap"],
    }),
    reason: "empty",
  },
  {
    input: "a list for a field with one value",
    shown: question(colour),
    refused: answer({
      colour: ["red"],
    }),
    accepted: answer({
      colour: "red",
    }),
    reason: "notAChoice",
  },
  {
    input: "a list for a free text field with one value",
    shown: question(note),
    refused: answer({
      note: ["later"],
    }),
    accepted: answer({
      note: "later",
    }),
    reason: "notAChoice",
  },
  {
    input: "the same choice twice",
    shown: question(tags),
    refused: answer({
      tags: ["fast", "fast"],
    }),
    accepted: answer({
      tags: ["fast", "safe"],
    }),
    reason: "notAChoice",
  },
  {
    input: "a list with a text outside the choices",
    shown: question(tags),
    refused: answer({
      tags: ["fast", "cheap"],
    }),
    accepted: answer({
      tags: ["fast", "safe"],
    }),
    reason: "notAChoice",
  },
  {
    input: "one text for a field with several values",
    shown: question(tags),
    refused: answer({
      tags: "fast",
    }),
    accepted: answer({
      tags: ["fast"],
    }),
    reason: "notAChoice",
  },
  {
    input: "an empty list for a field with one value",
    shown: question(colour),
    refused: answer({
      colour: [],
    }),
    accepted: answer({
      colour: "red",
    }),
    reason: "empty",
  },
  {
    input: "an empty first field beside a missing second one",
    shown: question(colour, note),
    refused: answer({
      colour: "",
    }),
    accepted: answer({
      colour: "red",
      note: "later",
    }),
    reason: "empty",
  },
  {
    input: "a missing field beside an unknown key",
    shown: question(colour),
    refused: answer({
      size: "large",
    }),
    accepted: answer({
      colour: "red",
    }),
    reason: "missingField",
  },
  {
    input: "a left out field with the key constructor",
    shown: question({
      ...note,
      key: "constructor",
    }),
    refused: answer({}),
    accepted: answer({
      constructor: "later",
    }),
    reason: "missingField",
  },
];

/** Every reply whose kind does not fit the request. */
const mismatches: readonly Refusal[] = [
  {
    input: "an answer for a permission",
    shown: permission,
    refused: answer({
      decision: "once",
    }),
    accepted: once,
    reason: "kindMismatch",
  },
  {
    input: "the free text yes for a permission",
    shown: permission,
    refused: answer({
      answer: "yes",
    }),
    accepted: once,
    reason: "kindMismatch",
  },
  {
    input: "a dismissal for a permission",
    shown: permission,
    refused: dismiss,
    accepted: reject,
    reason: "kindMismatch",
  },
  {
    input: "once for a question",
    shown: question(colour),
    refused: once,
    accepted: answer({
      colour: "red",
    }),
    reason: "kindMismatch",
  },
  {
    input: "reject for a question",
    shown: question(colour),
    refused: reject,
    accepted: dismiss,
    reason: "kindMismatch",
  },
];

describe(
  "judgeReply",
  /** Check which replies a shown request takes. */
  function describeJudgeReply() {
    it.each(acceptances)(
      "accepts $input",
      /** The reply fits the kind and every field of the request. */
      function acceptsReply({ shown, reply }) {
        const verdict = judgeReply(shown, reply);

        expect(verdict).toBe("ok");
      },
    );

    it.each([...refusedAnswers, ...mismatches])(
      "refuses $input",
      /** The refusal names its reason, and the nearest valid reply still passes. */
      function refusesReply({ shown, refused, accepted, reason }) {
        const verdicts = {
          refused: judgeReply(shown, refused),
          accepted: judgeReply(shown, accepted),
        };

        expect(verdicts).toStrictEqual({
          refused: reason,
          accepted: "ok",
        });
      },
    );
  },
);

/** Decode one value as a reply and refuse undeclared fields, as the other wire decoders do. */
const decodeReply = S.decodeUnknownResult(Reply, {
  onExcessProperty: "error",
});

/** One value that is no reply beside the nearest value that is one. */
type Decoding = {
  /** Name the case. */
  readonly input: string;

  /** The value that the schema does not take. */
  readonly refused: unknown;

  /** The nearest value that the schema takes. */
  readonly accepted: Reply;
};

/** Every limit of the wire form of a reply. */
const decodings: readonly Decoding[] = [
  {
    input: "the decision always",
    refused: {
      kind: "permission",
      decision: "always",
    },
    accepted: once,
  },
  {
    input: "the decision yes",
    refused: {
      kind: "permission",
      decision: "yes",
    },
    accepted: once,
  },
  {
    input: "the kind always",
    refused: {
      kind: "always",
    },
    accepted: dismiss,
  },
  {
    input: "a further field beside once",
    refused: {
      ...once,
      always: true,
    },
    accepted: once,
  },
  {
    input: "a further field beside reject",
    refused: {
      ...reject,
      remember: true,
    },
    accepted: reject,
  },
  {
    input: "a further field beside a dismissal",
    refused: {
      ...dismiss,
      decision: "once",
    },
    accepted: dismiss,
  },
  {
    input: "a further field beside an answer",
    refused: {
      kind: "answer",
      values: {
        colour: "red",
      },
      decision: "once",
    },
    accepted: answer({
      colour: "red",
    }),
  },
  {
    input: "a value that is no text",
    refused: {
      kind: "answer",
      values: {
        tags: [1],
      },
    },
    accepted: answer({
      tags: ["fast", "safe"],
    }),
  },
];

describe(
  "Reply",
  /** Check what a client can send at all. */
  function describeReply() {
    it.each(decodings)(
      "does not decode $input",
      /** A permanent permission and undeclared fields have no wire form. */
      function refusesValue({ refused, accepted }) {
        const observed = {
          refused: Result.isFailure(decodeReply(refused)),
          accepted: Result.getOrThrow(decodeReply(accepted)),
        };

        expect(observed).toStrictEqual({
          refused: true,
          accepted,
        });
      },
    );
  },
);

/** Receive one event of a pending decision. */
type DecisionEvent = Parameters<typeof transition>[1];

/** Name one event in the table. `elsewhere` marks another native instance. */
type EventName =
  /** A client saved the intent of its reply. */
  | "claimed"
  /** The deadline passed. */
  | "expired"
  /** The call that claimed the reply proved that it sent nothing. */
  | "withdrawn"
  /** The same native instance reported what it holds. */
  | `found ${Found}`
  /** Another native instance reported what it holds. */
  | `found ${Found} elsewhere`;

/** One event with its name. */
type NamedEvent = {
  /** Name the event in the table. */
  readonly name: EventName;

  /** The event itself. */
  readonly event: DecisionEvent;
};

/** Every state of a decision. */
const states: readonly DecisionState[] = [
  "pending",
  "intended",
  "applied",
  "superseded",
  "cancelled",
  "lost",
  "expired",
  "uncertain",
];

/** Everything that the native side can report. */
const findings: readonly Found[] = ["open", "same", "other", "cancelled", "gone", "unknown"];

/** Name one finding on the same instance and on another one. */
function findingEvents(found: Found): readonly NamedEvent[] {
  return [
    {
      name: `found ${found}`,
      event: {
        _tag: "found",
        found,
        sameInstance: true,
      },
    },
    {
      name: `found ${found} elsewhere`,
      event: {
        _tag: "found",
        found,
        sameInstance: false,
      },
    },
  ];
}

/** Every event of a decision. */
const events: readonly NamedEvent[] = [
  {
    name: "claimed",
    event: {
      _tag: "claimed",
    },
  },
  {
    name: "expired",
    event: {
      _tag: "expired",
    },
  },
  {
    name: "withdrawn",
    event: {
      _tag: "withdrawn",
    },
  },
  ...findings.flatMap(findingEvents),
];

/**
 * The table of the design. A pair that is absent here is refused. A native proof of an outcome
 * (`same`, `other`, `cancelled`) counts on any instance.
 */
const rows: Readonly<Partial<Record<DecisionState, Partial<Record<EventName, DecisionState>>>>> = {
  pending: {
    claimed: "intended",
    expired: "expired",
    "found same": "superseded",
    "found same elsewhere": "superseded",
    "found other": "superseded",
    "found other elsewhere": "superseded",
    "found cancelled": "cancelled",
    "found cancelled elsewhere": "cancelled",
    "found gone": "lost",
    "found gone elsewhere": "lost",
    "found open elsewhere": "lost",
    "found unknown elsewhere": "lost",
  },
  intended: {
    withdrawn: "pending",
    "found same": "applied",
    "found same elsewhere": "applied",
    "found other": "superseded",
    "found other elsewhere": "superseded",
    "found cancelled": "cancelled",
    "found cancelled elsewhere": "cancelled",
    "found open": "intended",
    "found open elsewhere": "uncertain",
    "found gone": "uncertain",
    "found gone elsewhere": "uncertain",
    "found unknown": "uncertain",
    "found unknown elsewhere": "uncertain",
  },
  uncertain: {
    "found same": "applied",
    "found same elsewhere": "applied",
    "found other": "superseded",
    "found other elsewhere": "superseded",
    "found cancelled": "cancelled",
    "found cancelled elsewhere": "cancelled",
  },
};

/** One state and one event. */
type Pair = {
  /** The state before the event. */
  readonly state: DecisionState;

  /** The event that reaches it. */
  readonly named: NamedEvent;
};

/** Combine one state with every event. */
function pairsOf(state: DecisionState): readonly Pair[] {
  /** Join the state with one event. */
  function pairWith(named: NamedEvent): Pair {
    return {
      state,
      named,
    };
  }

  return events.map(pairWith);
}

/** One line of a table: the pair as text and its result. */
type Line = readonly [string, ReturnType<typeof transition>];

/** Write one line of the table as the design expects it. */
function expectedLine({ state, named }: Pair): Line {
  return [`${state} + ${named.name}`, rows[state]?.[named.name] ?? "refused"];
}

/** Write one line of the table as the rules decide it. */
function observedLine({ state, named }: Pair): Line {
  return [`${state} + ${named.name}`, transition(state, named.event)];
}

/** Follow one event. A refused event changes nothing. */
function follow(state: DecisionState, { event }: NamedEvent): DecisionState {
  const next = transition(state, event);

  return next === "refused" ? state : next;
}

/** Keep every event that is not the withdrawal of a claim. */
function isNotWithdrawal({ name }: NamedEvent) {
  return name !== "withdrawn";
}

/** The event leads from a claimed reply back to pending in one step. */
function reopensIntended({ event }: NamedEvent) {
  return transition("intended", event) === "pending";
}

/** Read the name of one event. */
function nameOf({ name }: NamedEvent) {
  return name;
}

/** Collect every state that at most the given number of the events can reach, also the start. */
function reachable(
  start: DecisionState,
  steps: number,
  taken: readonly NamedEvent[] = events,
): ReadonlySet<DecisionState> {
  const seen = new Set<DecisionState>([start]);

  if (steps === 0) {
    return seen;
  }

  /** Add everything that is reachable after this first event. */
  function visit(named: NamedEvent) {
    /** Remember one reached state. */
    function remember(state: DecisionState) {
      seen.add(state);
    }

    reachable(follow(start, named), steps - 1, taken).forEach(remember);
  }

  taken.forEach(visit);

  return seen;
}

describe(
  "transition",
  /** Check how a pending decision moves. */
  function describeTransition() {
    it(
      "decides every pair of a state and an event as the table says",
      /** Every pair that the table does not name is refused. */
      function decidesEveryPair() {
        const pairs = states.flatMap(pairsOf);

        const observed = Object.fromEntries(pairs.map(observedLine));

        // Eight states times three plain events and six findings on two instances.
        expect(pairs).toHaveLength(120);

        expect(observed).toStrictEqual(Object.fromEntries(pairs.map(expectedLine)));
      },
    );

    it.each<{
      /** The state at the start. */
      readonly start: DecisionState;

      /** Every state that up to three events can reach, also the start. */
      readonly reached: readonly DecisionState[];
    }>([
      {
        start: "uncertain",
        reached: ["uncertain", "applied", "superseded", "cancelled"],
      },
      {
        start: "applied",
        reached: ["applied"],
      },
      {
        start: "superseded",
        reached: ["superseded"],
      },
      {
        start: "cancelled",
        reached: ["cancelled"],
      },
      {
        start: "lost",
        reached: ["lost"],
      },
      {
        start: "expired",
        reached: ["expired"],
      },
    ])(
      "never leads from $start back to pending",
      /** No sequence of events reopens a decision or changes a final outcome. */
      function neverReopens({ start, reached }) {
        const observed = reachable(start, 3);

        expect(observed).toStrictEqual(new Set(reached));
      },
    );

    it(
      "leads from intended back to pending only through a withdrawal",
      /** Nothing that the native side or the clock reports reopens a claimed reply. */
      function reopensOnlyByWithdrawal() {
        const reporting = events.filter(isNotWithdrawal);

        const observed = {
          reached: reachable("intended", 3, reporting),
          reopening: events.filter(reopensIntended).map(nameOf),
        };

        expect(observed).toStrictEqual({
          reached: new Set(["intended", "applied", "superseded", "cancelled", "uncertain"]),
          reopening: ["withdrawn"],
        });
      },
    );
  },
);

/** Decode one value as a shown request and refuse undeclared fields. */
const decodeShown = S.decodeUnknownResult(Shown, {
  onExcessProperty: "error",
});

/** One place of a wire value that holds a text. */
type TextPlace = {
  /** Name the place. */
  readonly input: string;

  /** Build a wire value that holds the text in this place and is valid otherwise. */
  readonly holding: (text: string) => unknown;
};

/** Put the text into the title of a question. */
function inTitle(text: string) {
  return {
    ...question(colour),
    title: text,
  };
}

/** Put the text into the key of a field. */
function inFieldKey(text: string) {
  return question({
    ...colour,
    key: text,
  });
}

/** Put the text into the label of a field. */
function inLabel(text: string) {
  return question({
    ...colour,
    label: text,
  });
}

/** Put the text into one choice of a field. */
function inChoice(text: string) {
  return question({
    ...colour,
    choices: ["red", text],
  });
}

/** Put the text into the action of a permission request. */
function inAction(text: string) {
  return {
    ...permission,
    action: text,
  };
}

/** Put the text into one resource of a permission request. */
function inResource(text: string) {
  return {
    ...permission,
    resources: ["git push", text],
  };
}

/** Put the text into the tool input of a permission request. */
function inToolInput(text: string) {
  return {
    ...permission,
    input: text,
  };
}

/** Put the text into an answer as the value of a field. */
function inValue(text: string) {
  return {
    kind: "answer",
    values: {
      colour: text,
    },
  };
}

/** Put the text into an answer as one value of a list. */
function inListValue(text: string) {
  return {
    kind: "answer",
    values: {
      tags: ["fast", text],
    },
  };
}

/** Put the text into an answer as the key of a value. */
function inValueKey(text: string) {
  return {
    kind: "answer",
    values: {
      [text]: "red",
    },
  };
}

/** Every text of a shown request. */
const shownTexts: readonly TextPlace[] = [
  {
    input: "the title",
    holding: inTitle,
  },
  {
    input: "the key of a field",
    holding: inFieldKey,
  },
  {
    input: "the label of a field",
    holding: inLabel,
  },
  {
    input: "a choice",
    holding: inChoice,
  },
  {
    input: "the action",
    holding: inAction,
  },
  {
    input: "a resource",
    holding: inResource,
  },
  {
    input: "the tool input",
    holding: inToolInput,
  },
];

/** Every text of a reply, also the key of a value. */
const replyTexts: readonly TextPlace[] = [
  {
    input: "a value",
    holding: inValue,
  },
  {
    input: "a value of a list",
    holding: inListValue,
  },
  {
    input: "the key of a value",
    holding: inValueKey,
  },
];

/** Tell for each kind of text whether a schema takes it in one place. */
function takenTexts(
  holding: TextPlace["holding"],
  decode: (value: unknown) => Result.Result<unknown, unknown>,
) {
  /** The schema takes the value that holds this text. */
  function takes(text: string) {
    return Result.isSuccess(decode(holding(text)));
  }

  return {
    nul: takes("a\u0000b"),
    highSurrogate: takes("a\ud800b"),
    lowSurrogate: takes("a\udc00b"),
    emoji: takes("a 🙂 b"),
    empty: takes(""),
  };
}

/** What a schema must take of the texts in every place. */
const storableOnly = {
  nul: false,
  highSurrogate: false,
  lowSurrogate: false,
  emoji: true,
  empty: true,
};

describe(
  "Shown",
  /** Check which wire values are a shown request that can be stored. */
  function describeShown() {
    it.each(shownTexts)(
      "takes only storable text in $input",
      /** PostgreSQL takes the emoji and the empty text, and neither U+0000 nor a surrogate. */
      function refusesUnstorableShownText({ holding }) {
        const observed = takenTexts(holding, decodeShown);

        expect(observed).toStrictEqual(storableOnly);
      },
    );

    it(
      "refuses two fields with one key",
      /** An answer holds one value under each key, so the keys must differ. */
      function refusesDoubleKey() {
        const doubled = question(colour, {
          ...note,
          key: colour.key,
        });

        const observed = {
          doubled: Result.isSuccess(decodeShown(doubled)),
          distinct: Result.isSuccess(decodeShown(question(colour, note))),
        };

        expect(observed).toStrictEqual({
          doubled: false,
          distinct: true,
        });
      },
    );
  },
);

describe(
  "Reply",
  /** Check which texts of a reply can be stored. */
  function describeReplyTexts() {
    it.each(replyTexts)(
      "takes only storable text in $input",
      /** A refused key refuses the whole answer and is not dropped from it. */
      function refusesUnstorableReplyText({ holding }) {
        const observed = takenTexts(holding, decodeReply);

        expect(observed).toStrictEqual(storableOnly);
      },
    );
  },
);
