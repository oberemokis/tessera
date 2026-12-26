import { expect, test } from "vitest";
import { escapeTerminalText } from "./terminal-text.ts";

/** Describe one range of characters that can change what a terminal shows. */
type EscapedRange = {
  /** Name the characters. */
  readonly characters: string;

  /** Hold the first character of the range. */
  readonly first: string;

  /** Hold the last character of the range. */
  readonly last: string;

  /** Spell the first character as the printed line must. */
  readonly printedFirst: string;

  /** Spell the last character as the printed line must. */
  readonly printedLast: string;
};

const escapedRanges: EscapedRange[] = [
  {
    characters: "delete and the C1 controls",
    first: "\u007f",
    last: "\u009f",
    printedFirst: "\\u007f",
    printedLast: "\\u009f",
  },
  {
    characters: "the Arabic letter mark",
    first: "\u061c",
    last: "\u061c",
    printedFirst: "\\u061c",
    printedLast: "\\u061c",
  },
  {
    characters: "the direction marks",
    first: "\u200e",
    last: "\u200f",
    printedFirst: "\\u200e",
    printedLast: "\\u200f",
  },
  {
    characters: "the line and paragraph separators",
    first: "\u2028",
    last: "\u2029",
    printedFirst: "\\u2028",
    printedLast: "\\u2029",
  },
  {
    characters: "the direction embeddings and overrides",
    first: "\u202a",
    last: "\u202e",
    printedFirst: "\\u202a",
    printedLast: "\\u202e",
  },
  {
    characters: "the direction isolates",
    first: "\u2066",
    last: "\u2069",
    printedFirst: "\\u2066",
    printedLast: "\\u2069",
  },
];

test.each(escapedRanges)(
  "escape both ends of $characters",
  /** Surround each end with letters, which stay. */
  function escapeEnds({ first, last, printedFirst, printedLast }) {
    const line = `a${first}b${last}c${first}`;

    const printed = escapeTerminalText(line);

    expect(printed).toBe(`a${printedFirst}b${printedLast}c${printedFirst}`);
  },
);

/** Describe characters that have to reach the terminal as they are. */
type KeptText = {
  /** Name the characters. */
  readonly characters: string;

  /** Hold the text. */
  readonly text: string;
};

const keptTexts: KeptText[] = [
  {
    characters: "the neighbours of delete and the C1 controls",
    text: "\u007e\u00a0",
  },
  {
    characters: "the neighbours of the Arabic letter mark",
    text: "\u061b\u061d",
  },
  {
    characters: "the neighbours of the direction marks",
    text: "\u200d\u2010",
  },
  {
    characters: "the neighbours of the separators and overrides",
    text: "\u2027\u202f",
  },
  {
    characters: "the neighbours of the direction isolates",
    text: "\u2065\u206a",
  },
  {
    characters: "Cyrillic letters",
    text: "Привет, ёж",
  },
  {
    characters: "Arabic letters",
    text: "مرحبا",
  },
  {
    characters: "emoji joined into one picture",
    text: "🙂 👩\u200d💻",
  },
  {
    characters: "letters with combining marks",
    text: "e\u0301 и\u0306",
  },
];

test.each(keptTexts)(
  "print $characters unchanged",
  /** Compare the printed line with the text itself. */
  function keepText({ text }) {
    const printed = escapeTerminalText(text);

    expect(printed).toBe(text);
  },
);

test(
  "keep a printed line as JSON that parses to the original value",
  /** Escape the output of the serializer, which already escapes the C0 controls. */
  function parsePrinted() {
    const value = {
      title: "Привет \u009b31m \u202eevil\u202c \u2028 \u001b[2J",
      quote: 'a "quoted" \\u202e is text',
    };

    const printed = escapeTerminalText(JSON.stringify(value));

    expect(JSON.parse(printed)).toEqual(value);

    expect(printed).toContain("Привет \\u009b31m \\u202eevil\\u202c \\u2028 \\u001b[2J");
  },
);
