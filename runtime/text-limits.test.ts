import { expect, it } from "@effect/vitest";
import type { Section } from "./change-inspection.ts";
import { limitTexts, textLimit, totalTextLimit } from "./text-limits.ts";

/** Hold one item with a text and a mark of its own. */
type Entry = {
  /** Tell the items apart. */
  readonly id: number;

  /** Hold the text to limit. */
  readonly body: string;
};

/** Build one item for each text, numbered in order. */
function entriesOf(bodies: readonly string[]) {
  /** Number one text by its place. */
  function toEntry(body: string, id: number): Entry {
    return {
      id,
      body,
    };
  }

  return bodies.map(toEntry);
}

/** Build a completely read part with one item for each text. */
function partWith(...bodies: readonly string[]): Section<Entry> {
  return {
    coverage: "complete",
    items: entriesOf(bodies),
  };
}

/** Read the text of one item. */
function bodyOf({ body }: Entry) {
  return body;
}

it(
  "limit one text to 16 KiB and all texts together to 256 KiB",
  /** Both limits count bytes. */
  function nameLimits() {
    const limits = [textLimit, totalTextLimit];

    expect(limits).toEqual([16 * 1024, 256 * 1024]);
  },
);

it(
  "keep a text of exactly the limit and count its bytes",
  /** Nothing is cut. */
  function keepAtLimit() {
    const part = partWith("a".repeat(textLimit));

    const limited = limitTexts(part, totalTextLimit);

    expect(limited.section).toEqual(part);

    expect(limited.left).toBe(totalTextLimit - textLimit);
  },
);

it(
  "cut a text of one byte above the limit and report the limit",
  /** The item stays. */
  function cutAbove() {
    const part = partWith("a".repeat(textLimit + 1));

    const limited = limitTexts(part, totalTextLimit);

    expect(limited.section).toEqual({
      coverage: "truncated",
      reason: "limit",
      items: entriesOf(["a".repeat(textLimit)]),
    });

    expect(limited.left).toBe(totalTextLimit - textLimit);
  },
);

it.each<[string, string]>([
  ["two", "é"],
  ["three", "€"],
  ["four", "😀"],
])(
  "cut before a character of %s bytes that crosses the limit",
  /** The character fits one byte earlier and stays there. */
  function cutBeforeCharacter(_size, character) {
    const size = Buffer.byteLength(character);

    const fitting = "a".repeat(textLimit - size) + character;

    const crossing = "a".repeat(textLimit - size + 1) + character;

    const kept = limitTexts(partWith(fitting), totalTextLimit);

    const cut = limitTexts(partWith(crossing), totalTextLimit);

    expect(kept.section).toEqual(partWith(fitting));

    expect(cut.section.items.map(bodyOf)).toEqual(["a".repeat(textLimit - size + 1)]);

    expect(cut.left).toBe(totalTextLimit - (textLimit - size + 1));
  },
);

it(
  "count the bytes of a text and not its characters",
  /** Three characters take six bytes. */
  function countBytes() {
    const part = partWith("ééé");

    const limited = limitTexts(part, 100);

    expect(limited.section).toEqual(part);

    expect(limited.left).toBe(94);
  },
);

it(
  "cut the text within which the total ends",
  /** The earlier text stays whole. */
  function cutAtTotal() {
    const part = partWith("123456", "abcdefg");

    const limited = limitTexts(part, 10);

    expect(limited.section).toEqual({
      coverage: "truncated",
      reason: "limit",
      items: entriesOf(["123456", "abcd"]),
    });

    expect(limited.left).toBe(0);
  },
);

it(
  "cut on a character boundary where the total ends",
  /** Half a character never stays. */
  function cutCharacterAtTotal() {
    const part = partWith("abéc");

    const limited = limitTexts(part, 3);

    expect(limited.section.items.map(bodyOf)).toEqual(["ab"]);
  },
);

it(
  "empty every later text and keep its item",
  /** No item disappears. */
  function emptyLater() {
    const part = partWith("12345678", "later", "more");

    const limited = limitTexts(part, 4);

    expect(limited.section).toEqual({
      coverage: "truncated",
      reason: "limit",
      items: entriesOf(["1234", "", ""]),
    });
  },
);

it(
  "carry the rest of the total into the next part",
  /** The first part leaves two bytes. */
  function carryRest() {
    const first = limitTexts(partWith("12345678"), 10);

    const second = limitTexts(partWith("abcd"), first.left);

    expect(first.section).toEqual(partWith("12345678"));

    expect(second.section).toEqual({
      coverage: "truncated",
      reason: "limit",
      items: entriesOf(["ab"]),
    });
  },
);

it(
  "keep a part complete when no text needs a cut",
  /** An empty text fits an empty rest. */
  function keepEmpty() {
    const part = partWith("");

    const limited = limitTexts(part, 0);

    expect(limited.section).toEqual(part);
  },
);

it(
  "keep the reason of an incomplete part whose text is cut",
  /** The earlier cause stays. */
  function keepReason() {
    const part: Section<Entry> = {
      coverage: "truncated",
      reason: "changed",
      items: entriesOf(["12345678"]),
    };

    const limited = limitTexts(part, 4);

    expect(limited.section).toEqual({
      coverage: "truncated",
      reason: "changed",
      items: entriesOf(["1234"]),
    });
  },
);
