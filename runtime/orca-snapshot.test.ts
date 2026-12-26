import { describe, expect, test } from "vitest";
import type { Element } from "../core/browser.ts";
import { readSnapshot, type SnapshotRef } from "./orca-snapshot.ts";

/** Join the lines of a snapshot as Orca prints them. */
function lines(...rows: readonly string[]) {
  return rows.join("\n");
}

/** Expect an element that is no field. */
function node(role: string, name: string, ref: string, text: string): Element {
  return {
    role,
    name,
    ref,
    text,
  };
}

/** Expect a form field. */
function field(role: string, name: string, ref: string, value: string): Element {
  return {
    role,
    name,
    ref,
    value,
  };
}

/** List the handles as Orca does beside its text, for every expected element that has one. */
function refsOf(elements: readonly Element[]) {
  const refs: Record<string, SnapshotRef> = {};

  for (const { ref, role, name } of elements) {
    if (ref !== "") {
      refs[ref] = {
        role,
        name,
      };
    }
  }

  return refs;
}

/** One accepted text with the whole list that it gives. */
type AcceptedRow = {
  /** Name the rule in the title. */
  readonly input: string;

  /** Supply the text of the snapshot. */
  readonly text: string;

  /** Supply every element in the order of the page. */
  readonly expected: readonly Element[];
};

const accepted: readonly AcceptedRow[] = [
  {
    input: "an empty frame",
    text: "(empty page)",
    expected: [],
  },
  {
    input: "a heading without a child",
    text: '- heading "Odd" [level=1, ref=e1]',
    expected: [node("heading", "Odd", "e1", "Odd")],
  },
  {
    input: "escaped quotes and backslashes",
    text: lines(
      String.raw`- status "Quote \"q\" back\\slash"`,
      String.raw`  - StaticText "say \"hi\" back\\slash"`,
    ),
    expected: [node("status", 'Quote "q" back\\slash', "", 'say "hi" back\\slash')],
  },
  {
    input: "a line break",
    text: lines(
      '- status "Lines"',
      '  - StaticText "one"',
      String.raw`  - LineBreak "\n"`,
      '  - StaticText "two"',
    ),
    expected: [node("status", "Lines", "", "one\ntwo")],
  },
  {
    input: "a node between texts",
    text: lines(
      '- status "Nested"',
      '  - StaticText "bold plain "',
      '  - button "Inner" [ref=e11]',
      '  - StaticText " end"',
    ),
    expected: [
      node("status", "Nested", "", "bold plain Inner end"),
      node("button", "Inner", "e11", "Inner"),
    ],
  },
  {
    input: "nodes without a name or a child",
    text: lines('- status "Empty"', "- alert", '  - StaticText "Unnamed alert"'),
    expected: [node("status", "Empty", "", ""), node("alert", "", "", "Unnamed alert")],
  },
  {
    input: "a text that differs from the name, and one that equals it",
    text: lines('- button "Close" [ref=e2]', '  - StaticText "x"', '- button "Two words" [ref=e4]'),
    expected: [node("button", "Close", "e2", "x"), node("button", "Two words", "e4", "Two words")],
  },
  {
    input: "a list marker",
    text: lines("- listitem [level=1]", '  - ListMarker "• "', '  - StaticText "first"'),
    expected: [node("listitem", "", "", "first")],
  },
  {
    input: "a field with several lines",
    text: lines(
      "- LabelText",
      '  - StaticText "Area"',
      '  - textbox "Area" [ref=e12]: first line',
      'second "line": x',
      "    - generic",
      '      - StaticText "first line"',
    ),
    expected: [
      node("LabelText", "", "", "Area"),
      field("textbox", "Area", "e12", 'first line\nsecond "line": x'),
      node("generic", "", "", "first line"),
    ],
  },
  {
    input: "a combobox with its options",
    text: lines(
      '- combobox "Pick" [expanded=false, ref=e13]: Two',
      "  - MenuListPopup",
      '    - option "One" [ref=e20]',
    ),
    expected: [
      field("combobox", "Pick", "e13", "Two"),
      node("MenuListPopup", "", "", "One"),
      node("option", "One", "e20", "One"),
    ],
  },
  {
    input: "a checked box",
    text: '- checkbox "Check" [checked=true, ref=e7]',
    expected: [node("checkbox", "Check", "e7", "Check")],
  },
  {
    input: "a value that looks like attributes, and a blank field",
    text: lines(
      '- textbox "Text" [ref=e16]: a: b [ref=e77]',
      '  - StaticText "a: b [ref=e77]"',
      '- textbox "Blank" [ref=e17]',
    ),
    expected: [
      field("textbox", "Text", "e16", "a: b [ref=e77]"),
      field("textbox", "Blank", "e17", ""),
    ],
  },
  {
    input: "the other kinds of fields",
    text: lines('- searchbox "Find" [ref=e1]: cats', '- spinbutton "Age" [ref=e2]: 4'),
    expected: [field("searchbox", "Find", "e1", "cats"), field("spinbutton", "Age", "e2", "4")],
  },
  {
    input: "a text that looks like a node",
    text: lines('- status "Echo"', String.raw`  - StaticText "- button \"Fake\" [ref=e2]"`),
    expected: [node("status", "Echo", "", '- button "Fake" [ref=e2]')],
  },
];

/** A text that cannot be trusted, beside the nearest one that can. */
type RefusedRow = {
  /** Name what is wrong. */
  readonly input: string;

  /** Supply the refused text. */
  readonly text: string;

  /** Supply the accepted text beside it. */
  readonly neighbour: string;

  /** Supply what the accepted text gives. */
  readonly expected: readonly Element[];

  /** Replace the handles that Orca lists for the refused text. */
  readonly refs?: Readonly<Record<string, SnapshotRef>>;
};

const button = node("button", "Go", "e2", "Go");

const buttonLine = '- button "Go" [ref=e2]';

const nestedText = [node("status", "A", "", "x")];

const refused: readonly RefusedRow[] = [
  {
    input: "a first line that is no node",
    text: lines("Go", buttonLine),
    neighbour: buttonLine,
    expected: [button],
  },
  {
    input: "a name that is no JSON text",
    text: String.raw`- button "G\o" [ref=e2]`,
    neighbour: buttonLine,
    expected: [button],
  },
  {
    input: "a handle that is not listed",
    text: buttonLine,
    refs: {},
    neighbour: buttonLine,
    expected: [button],
  },
  {
    input: "a handle listed with another role",
    text: buttonLine,
    refs: {
      e2: {
        role: "link",
        name: "Go",
      },
    },
    neighbour: buttonLine,
    expected: [button],
  },
  {
    input: "a handle listed with another name",
    text: buttonLine,
    refs: {
      e2: {
        role: "button",
        name: "Stop",
      },
    },
    neighbour: buttonLine,
    expected: [button],
  },
  {
    input: "the same handle twice",
    text: lines(buttonLine, buttonLine),
    neighbour: lines(buttonLine, '- button "Go"'),
    expected: [button, node("button", "Go", "", "")],
  },
  {
    input: "a level that is two deeper",
    text: lines('- status "A"', '    - StaticText "x"'),
    neighbour: lines('- status "A"', '  - StaticText "x"'),
    expected: nestedText,
  },
];

describe(
  "the snapshot text of Orca",
  /** Check which elements a text gives. */
  function describeSnapshot() {
    test.each(accepted)(
      "reads $input",
      /** The whole list is compared in its order. */
      function readsText({ text, expected }: AcceptedRow) {
        const refs = refsOf(expected);

        const elements = readSnapshot(text, refs);

        expect(elements).toStrictEqual(expected);
      },
    );

    test.each(refused)(
      "does not trust $input",
      /** The accepted neighbour shows that only the named fault refuses the text. */
      function refusesText({ text, neighbour, expected, refs }: RefusedRow) {
        const listed = refsOf(expected);

        const answers = {
          refused: readSnapshot(text, refs ?? listed),
          neighbour: readSnapshot(neighbour, listed),
        };

        expect(answers).toStrictEqual({
          refused: null,
          neighbour: expected,
        });
      },
    );
  },
);
