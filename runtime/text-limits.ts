import type { Section } from "./change-inspection.ts";
import { isIncomplete, limited, replaceItems, type Extent } from "./coverage.ts";

/** Limit one text to 16 KiB of UTF-8, so that a single one cannot use up the total. */
export const textLimit = 16 * 1024;

/** Limit all texts of one inspection together to 256 KiB of UTF-8. */
export const totalTextLimit = 256 * 1024;

/** Receive any item with a text that someone wrote. */
export type Written = {
  /** Receive the untrusted text. */
  readonly body: string;
};

/** Receive a part whose texts fit their limits. */
export type LimitedTexts<T> = {
  /** Receive every item of the part. The text of an item can be cut or empty. */
  readonly section: Section<T>;

  /** Receive the bytes that are left for the texts of the next part. */
  readonly left: number;
};

/** Detect a byte that continues a character of UTF-8. */
function continuesCharacter(byte: number) {
  return byte >= 0x80 && byte < 0xc0;
}

/** Find the last place up to the limit at which no character is split. */
function findBoundary(bytes: Uint8Array, limit: number) {
  let end = limit;

  while (continuesCharacter(bytes[end] ?? 0)) {
    end -= 1;
  }

  return end;
}

/** Cut a text before the first character that would not fit completely. */
function cutText(text: string, limit: number) {
  const bytes = Buffer.from(text);

  if (bytes.byteLength <= limit) {
    return text;
  }

  return bytes.toString("utf8", 0, findBoundary(bytes, limit));
}

/** Choose the extent of a part after its texts were limited. An earlier gap keeps its reason. */
function extentAfter(section: Extent, hasCutText: boolean): Extent {
  const isNewGap = hasCutText && !isIncomplete(section);

  return isNewGap ? limited : section;
}

/**
 * Limit every text of a part and all of them together. The items use up the rest of the total in
 * their order, and a text behind its end becomes empty. No item disappears, and no character is
 * split. Replace credentials before, because a form that was cut is not recognized.
 * @param section Part whose texts are limited.
 * @param left Bytes that the texts of earlier parts left of the total.
 * @returns The part and the bytes that are left for the next one. A complete part with a cut text
 * becomes `truncated` with the reason `limit`.
 */
export function limitTexts<T extends Written>(section: Section<T>, left: number): LimitedTexts<T> {
  const items: T[] = [];

  let rest = left;

  let hasCutText = false;

  for (const item of section.items) {
    const body = cutText(item.body, Math.min(textLimit, rest));

    rest -= Buffer.byteLength(body);

    hasCutText ||= body !== item.body;

    items.push({
      ...item,
      body,
    });
  }

  return {
    section: replaceItems(extentAfter(section, hasCutText), items),
    left: rest,
  };
}
