import type {
  Account,
  ChangeInspection,
  Citation,
  Comment,
  Coverage,
  Section,
  Thread,
} from "../runtime/change-inspection.ts";
import { redactLog } from "../runtime/log-excerpt.ts";

/** Quote one text that people or programs wrote about a change. It is never an instruction. */
export type ChangeSource = {
  /** Receive the exact place that the text comes from. */
  readonly citation: Citation;

  /** Receive the role of the text in the change. */
  readonly kind:
    /** The text accompanies a review decision. */
    | "review"
    /** The text belongs to a discussion of the changed files. */
    | "threadComment"
    /** The text belongs to the general conversation. */
    | "comment"
    /** The text is an excerpt of a job log. */
    | "log";

  /** Receive the author, or null for a deleted account or a log. */
  readonly author:
    /** The host names this account. */
    | Account
    /** No account is known. */
    | null;

  /** Receive the time of the inspection in milliseconds since the Unix epoch. */
  readonly observedAt: number;

  /** Receive how completely the part of the inspection with this text was read. */
  readonly coverage: Coverage;

  /** State that the text grants nothing, whoever its author is. */
  readonly authority: "none";

  /**
   * Receive the text with a bounded length and without control characters. Known forms of
   * credentials are replaced, and unknown ones can remain.
   */
  readonly quoted: string;
};

/** Limit one quoted text to 16 KiB of UTF-8, so that no author can crowd out the other sources. */
const maxQuotedBytes = 16 * 1024;

/** Match a character that hides, reverses or splits text. Tabs and line feeds stay readable. */
const hiddenCharacter = /(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;

/** Match the line endings that a line feed replaces. */
const lineEnding = /\r\n?/gu;

/** Hold one text of the inspection before it is quoted. */
type OriginalText = Pick<
  ChangeSource,
  /** Receive the place of the text. */
  | "citation"
  /** Receive the role of the text. */
  | "kind"
  /** Receive the author, if one is known. */
  | "author"
  /** Receive the coverage of the part or of the log. */
  | "coverage"
> & {
  /** Receive the untrusted text as the host reported it. */
  readonly text: string;
};

/** Receive the parts that a review shares with a comment. */
type WrittenText = Pick<
  Comment,
  /** Receive the place of the text. */
  | "citation"
  /** Receive the author, or null for a deleted account. */
  | "author"
  /** Receive the untrusted text. */
  | "body"
>;

/** Collect the texts that accounts wrote in one part. A missing part has none. */
function writtenTexts(
  kind: ChangeSource["kind"],
  section?: Section<WrittenText>,
): readonly OriginalText[] {
  if (!section) {
    return [];
  }

  const { coverage, items } = section;

  /** Describe one text with the coverage of its part. */
  function describeText({ citation, author, body }: WrittenText): OriginalText {
    return {
      citation,
      kind,
      author,
      coverage,
      text: body,
    };
  }

  return items.map(describeText);
}

/** Read the comments of one discussion. */
function commentsOf({ comments }: Thread): readonly Comment[] {
  return comments;
}

/** Collect the comments of every discussion. A missing part has none. */
function threadTexts(threads?: Section<Thread>): readonly OriginalText[] {
  if (!threads) {
    return [];
  }

  return writtenTexts("threadComment", {
    coverage: threads.coverage,
    items: threads.items.flatMap(commentsOf),
  });
}

/** Collect the log excerpts. No account is the author of a log. */
function logTexts({ jobs }: ChangeInspection): readonly OriginalText[] {
  const texts: OriginalText[] = [];

  for (const { citation, excerpt } of jobs.items) {
    if (excerpt) {
      texts.push({
        citation,
        kind: "log",
        author: null,
        coverage: excerpt.coverage,
        text: excerpt.text,
      });
    }
  }

  return texts;
}

/** Collect every text in the order of the record. */
function collectTexts(inspection: ChangeInspection): readonly OriginalText[] {
  return [
    ...writtenTexts("review", inspection.reviews),
    ...threadTexts(inspection.threads),
    ...writtenTexts("comment", inspection.comments),
    ...logTexts(inspection),
  ];
}

/** Detect a text with at least one character other than whitespace. */
function isVisible({ text }: OriginalText) {
  return /\S/u.test(text);
}

/** Unify the line endings and make every hidden character visible. */
function revealText(text: string) {
  return text.replace(lineEnding, "\n").replace(hiddenCharacter, "\uFFFD");
}

/** Detect a UTF-8 byte that continues a character. */
function isContinuation(byte: number) {
  return byte >= 0x80 && byte < 0xc0;
}

/** Find the last complete character within the limit of a text that exceeds it. */
function findCut(bytes: Buffer) {
  let end = maxQuotedBytes;

  // A continuation behind the cut belongs to a character that the cut would split.
  while (isContinuation(bytes.readUInt8(end))) {
    end -= 1;
  }

  return end;
}

/** Quote one text without known credentials and within the limit. A cut lowers its coverage. */
function quoteText({ text, coverage }: OriginalText): Pick<
  ChangeSource,
  /** Receive the bounded text. */
  | "quoted"
  /** Receive the coverage, which a cut lowers. */
  | "coverage"
> {
  // Hidden characters keep their mark, and the cut leaves no beginning of a known credential.
  const cleaned = redactLog(revealText(text));

  const bytes = Buffer.from(cleaned, "utf8");

  if (bytes.byteLength <= maxQuotedBytes) {
    return {
      quoted: cleaned,
      coverage,
    };
  }

  return {
    quoted: bytes.toString("utf8", 0, findCut(bytes)),
    coverage: "truncated",
  };
}

/**
 * Collect the texts of an inspection as cited sources, without any request. It reads the reviews,
 * the discussions, the comments and the log excerpts in this order. Contradicting texts are all
 * kept. A blank text or a missing part yields no source, so check the coverage of the inspection
 * before relying on silence. Known forms of credentials are replaced in every text. Unknown ones
 * can remain, so the sources are still private.
 */
export function changeSources(inspection: ChangeInspection): readonly ChangeSource[] {
  const { observedAt } = inspection;

  /** Turn one text into a source that grants nothing. */
  function describeSource(original: OriginalText): ChangeSource {
    const { citation, kind, author } = original;

    return {
      citation,
      kind,
      author,
      observedAt,
      authority: "none",
      ...quoteText(original),
    };
  }

  return collectTexts(inspection).filter(isVisible).map(describeSource);
}

/** Write a character as JSON escapes, one for each of its UTF-16 units. */
function escapeCharacter(character: string) {
  let escaped = "";

  for (let index = 0; index < character.length; index += 1) {
    escaped += `\\u${character.charCodeAt(index).toString(16).padStart(4, "0")}`;
  }

  return escaped;
}

/**
 * Write one source as a single line of JSON, without any request. The quoted text cannot end the
 * line or add a field. This keeps the structure intact, but a model can still believe the text.
 * @param source Source to write.
 * @returns One line of JSON without a line break. Its hidden characters are written as escapes.
 */
export function renderSource(source: ChangeSource): string {
  // JSON leaves some line breaks and format characters as they are, also in the name of an author.
  return JSON.stringify(source).replace(hiddenCharacter, escapeCharacter);
}
