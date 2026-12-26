import { describe, expect, test } from "vitest";
import type { Element } from "../core/browser.ts";
import { readSnapshot } from "./opencode-snapshot.ts";

/** Name the first line of every snapshot. */
const root = '[RootWebArea] "Tessera probe" focused=true';

/** Put the given lines below the document. */
function page(...rows: readonly string[]) {
  /** Indent one line by one level. */
  function indent(row: string) {
    return `  ${row}`;
  }

  return [root, ...rows.map(indent)].join("\n");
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

/** Expect a password field, which shows neither a text nor a value. */
function secret(name: string, ref: string): Element {
  return {
    role: "textbox",
    name,
    ref,
  };
}

/** Repeat the whole example of the contract. */
const example = page(
  '[heading] "Plain bold tail"',
  '  [StaticText] "Plain "',
  '  [StaticText] "bold"',
  '  [StaticText] " tail"',
  '[heading] "Sub"',
  '[paragraph] ""',
  '  [StaticText] "Text one"',
  '  [LineBreak] " "',
  '  [StaticText] "line two"',
  '@e5 [button] "Close"',
  '@e6 [button] "Save now"',
  '  [StaticText] "Save "',
  '  [StaticText] "now"',
  '@e7 [button] "Off" disabled=true',
  '@e3 [checkbox] "Agree" checked=true',
  '@e9 [combobox] "Pick" expanded=false value="B"',
  '  [MenuListPopup] ""',
  '    @e10 [option] "A" selected=false',
  '    @e4 [option] "B" selected=true',
  String.raw`@e11 [textbox] "Area" value="one\ntwo \"q\""`,
  '@e12 [textbox] "Empty"',
  '@e13 [textbox] "Secret" value=<hidden>',
  '@e20 [list] ""',
  '  [listitem] ""',
  '    [ListMarker] "• "',
  '    [StaticText] "Second "',
  '    @e14 [link] "link"',
  '[status] "Presses"',
  '  [StaticText] "0"',
  '[status] "Echo"',
  '[cell] "C"',
);

/** List the roles that take their name from their content. */
const namedByContent = [
  "button",
  "cell",
  "checkbox",
  "columnheader",
  "gridcell",
  "heading",
  "link",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "row",
  "rowheader",
  "switch",
  "tab",
  "tooltip",
  "treeitem",
] as const;

/** Write a childless node of a role. */
function childless(role: string) {
  return `[${role}] "N"`;
}

/** Expect a childless node with its name as its text. */
function namedNode(role: string) {
  return node(role, "N", "", "N");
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
    input: "the whole example",
    text: example,
    expected: [
      node("heading", "Plain bold tail", "", "Plain bold tail"),
      node("heading", "Sub", "", "Sub"),
      node("paragraph", "", "", "Text one\nline two"),
      node("button", "Close", "@e5", "Close"),
      node("button", "Save now", "@e6", "Save now"),
      node("button", "Off", "@e7", "Off"),
      node("checkbox", "Agree", "@e3", "Agree"),
      field("combobox", "Pick", "@e9", "B"),
      node("MenuListPopup", "", "", "AB"),
      node("option", "A", "@e10", "A"),
      node("option", "B", "@e4", "B"),
      field("textbox", "Area", "@e11", 'one\ntwo "q"'),
      field("textbox", "Empty", "@e12", ""),
      secret("Secret", "@e13"),
      node("list", "", "@e20", "Second link"),
      node("listitem", "", "", "Second link"),
      node("link", "link", "@e14", "link"),
      node("status", "Presses", "", "0"),
      node("status", "Echo", "", ""),
      node("cell", "C", "", "C"),
    ],
  },
  {
    input: "an empty document",
    text: root,
    expected: [],
  },
  {
    input: "a hidden password",
    text: page('@e1 [textbox] "Secret" value=<hidden>'),
    expected: [secret("Secret", "@e1")],
  },
  {
    input: "an escaped quote, backslash and line feed in a value",
    text: page(String.raw`@e1 [textbox] "A \"b\"" value="q\" s\\ n\nend" focused=true`),
    expected: [field("textbox", 'A "b"', "@e1", 'q" s\\ n\nend')],
  },
  {
    input: "a text that looks like a node",
    text: page('[status] "Echo"', String.raw`  [StaticText] "[button] \"Fake\""`),
    expected: [node("status", "Echo", "", '[button] "Fake"')],
  },
  {
    input: "a line break",
    text: page(
      '[status] "Lines"',
      '  [StaticText] "one"',
      '  [LineBreak] " "',
      '  [StaticText] "two"',
    ),
    expected: [node("status", "Lines", "", "one\ntwo")],
  },
  {
    input: "fields inside of a paragraph",
    text: page(
      '[paragraph] ""',
      '  [StaticText] "Name: "',
      '  @e1 [searchbox] "Find" value="cats"',
      '    [StaticText] "cats"',
      '  @e2 [spinbutton] "Age" value="4"',
      '  [StaticText] " end"',
    ),
    expected: [
      node("paragraph", "", "", "Name:  end"),
      field("searchbox", "Find", "@e1", "cats"),
      field("spinbutton", "Age", "@e2", "4"),
    ],
  },
  {
    input: "childless nodes that take their name from their content",
    text: page(...namedByContent.map(childless)),
    expected: namedByContent.map(namedNode),
  },
  {
    input: "childless nodes of other roles",
    text: page('[status] "Echo"', '[paragraph] "P"', '[generic] "G"', '[img] "Logo"'),
    expected: [
      node("status", "Echo", "", ""),
      node("paragraph", "P", "", ""),
      node("generic", "G", "", ""),
      node("img", "Logo", "", ""),
    ],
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
};

const buttonLine = '@e2 [button] "Go"';

const onlyButton = [node("button", "Go", "@e2", "Go")];

const nestedText = [node("status", "A", "", "x")];

const nested = page('[status] "A"', '  [StaticText] "x"');

const refused: readonly RefusedRow[] = [
  {
    input: "an empty text",
    text: "",
    neighbour: root,
    expected: [],
  },
  {
    input: "a first line that is not the document",
    text: buttonLine,
    neighbour: page(buttonLine),
    expected: onlyButton,
  },
  {
    input: "a document with a handle",
    text: `@e1 ${root}`,
    neighbour: root,
    expected: [],
  },
  {
    input: "a line of another form",
    text: page(buttonLine, "Go"),
    neighbour: page(buttonLine),
    expected: onlyButton,
  },
  {
    input: "an indentation of one space",
    text: `${root}\n ${buttonLine}`,
    neighbour: page(buttonLine),
    expected: onlyButton,
  },
  {
    input: "a name that is no JSON text",
    text: page(String.raw`@e2 [button] "G\o"`),
    neighbour: page(buttonLine),
    expected: onlyButton,
  },
  {
    input: "a value that is no JSON text",
    text: page(String.raw`@e1 [textbox] "A" value="G\o"`),
    neighbour: page('@e1 [textbox] "A" value="Go"'),
    expected: [field("textbox", "A", "@e1", "Go")],
  },
  {
    input: "the same handle twice",
    text: page(buttonLine, buttonLine),
    neighbour: page(buttonLine, '[button] "Go"'),
    expected: [...onlyButton, node("button", "Go", "", "Go")],
  },
  {
    input: "a level that is two deeper",
    text: page('[status] "A"', '    [StaticText] "x"'),
    neighbour: nested,
    expected: nestedText,
  },
  {
    input: "a second node at level 0",
    text: `${nested}\n${buttonLine}`,
    neighbour: nested,
    expected: nestedText,
  },
];

describe(
  "the snapshot text of OpenCode Desktop",
  /** Check which elements a text gives. */
  function describeSnapshot() {
    test.each(accepted)(
      "reads $input",
      /** The whole list is compared in its order. */
      function readsText({ text, expected }: AcceptedRow) {
        const elements = readSnapshot(text);

        expect(elements).toStrictEqual(expected);
      },
    );

    test.each(refused)(
      "does not trust $input",
      /** The accepted neighbour shows that only the named fault refuses the text. */
      function refusesText({ text, neighbour, expected }: RefusedRow) {
        const answers = {
          refused: readSnapshot(text),
          neighbour: readSnapshot(neighbour),
        };

        expect(answers).toStrictEqual({
          refused: null,
          neighbour: expected,
        });
      },
    );
  },
);
