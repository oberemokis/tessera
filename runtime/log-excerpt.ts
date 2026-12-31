import type { ReadableStream } from "node:stream/web";
import type { Excerpt } from "./change-inspection.ts";
import { limited, whole, type Extent } from "./coverage.ts";

/** Limit what is read from a log and what is kept of it. */
export type ExcerptLimits = {
  /** Supply the text that marks a line with an error in the logs of this provider. */
  readonly marker: string;

  /**
   * Optionally state that every whole log of this provider ends with a line that holds the marker.
   * A log without this end is then known to lack something. Without it the end proves nothing.
   */
  readonly endsWithMarker?: boolean;

  /** Limit the bytes that are used. The stream is canceled once more than these arrive. */
  readonly scanBytes: number;

  /** Limit the lines of the excerpt. */
  readonly lines: number;

  /** Limit the UTF-8 bytes of the excerpt. */
  readonly bytes: number;
};

/** Replace one form of text everywhere in a log. */
type LogRule = {
  /** Match every occurrence. */
  readonly pattern: RegExp;

  /** Supply the new text, in which `$1` stands for the part before the credential. */
  readonly replacement: string;
};

/** Stand for a removed credential. */
const redacted = "[redacted]";

/** Skip a value that an earlier rule replaced, so that the text behind it stays. */
const notRedacted = String.raw`(?!\[redacted\])`;

/** Start a terminal sequence. */
const escape = String.fromCharCode(27);

/** End a terminal sequence that carries text. */
const bell = String.fromCharCode(7);

/** List the terminal sequences that follow the escape character. */
const terminalSequences = [
  // A color or a movement. Real ones are short, and the limits end the search in any other text.
  String.raw`\[[0-?]{0,64}[ -/]{0,16}[@-~]`,

  // A title or a link. The limit covers a long address and ends the search for a missing end.
  String.raw`\][^\p{Cc}]{0,4096}(?:${bell}|${escape}\\)`,

  // A character set. Real ones have one or two characters before the last one.
  String.raw`[ -/]{1,16}[0-~]`,
];

/** Remove what a terminal would not show, because it could split a credential. */
const cleaningRules: readonly LogRule[] = [
  {
    pattern: new RegExp(`${escape}(?:${terminalSequences.join("|")})`, "gu"),
    replacement: "",
  },
  {
    pattern: /\r\n?/gu,
    replacement: "\n",
  },
  {
    pattern: /(?![\n\t])\p{Cc}/gu,
    replacement: "",
  },
];

/** List the words that mark the name of a secret value. */
const secretWords = [
  "token",
  "secret",
  "password",
  "passwd",
  "passphrase",
  "credential",
  "signature",
  "(?:api|access|account|private|signing|encryption)[_-]?key",

  // The cookie of a signed-in user. The word `session` alone also names harmless values.
  "_gitlab_session",

  // A short word counts only behind a separator, so `PWD=/work` and `PASS: 12` stay.
  "(?<=[_-])(?:pass|pwd)",
];

/** Match one of these words. */
const secretWord = `(?:${secretWords.join("|")})`;

/**
 * Match a quoted value. It ends at its closing quote or, without one, at the end of the line.
 * Nothing that is required follows an unlimited quantifier, so the search never goes back.
 */
const quotedValue = [
  String.raw`\\?"(?:\\[^\n]|[^"\\\n])*"?`,
  String.raw`\\?'(?:\\[^\n]|[^'\\\n])*'?`,
].join("|");

/** Match a value that ends at its closing quote or, without quotes, at the first space. */
const secretValue = String.raw`(?:${quotedValue}|\S+)`;

/** Match a value of several words that ends at its closing quote or at the end of the line. */
const phraseValue = String.raw`(?:${quotedValue}|\S[^\n]*)`;

/** Match the kind of a private key. Real ones are short, and the limit ends any other search. */
const keyLabel = "[A-Z0-9 ]{0,64}PRIVATE KEY(?: BLOCK)?-----";

/**
 * Match a private key with everything up to its end line, or up to the end of the text without one.
 * One of both always follows, so the search never starts again behind the beginning.
 */
const privateKey = new RegExp(
  String.raw`-----BEGIN ${keyLabel}[\s\S]*?(?:-----END ${keyLabel}|$)`,
  "gu",
);

/** Match a header whose whole value is secret. The prefixes `Proxy-` and `Set-` simply stay. */
const secretHeader = /((?:authorization|cookie)\\?["']?[ \t]{0,64}:)[^\n]+/giu;

/** Match a value behind the name of its authorization scheme. */
const schemeValue = new RegExp(
  String.raw`(\b(?:bearer|basic)[ \t]{1,16})${notRedacted}${secretValue}`,
  "giu",
);

/**
 * Match the user and the password of an address. The limit covers a long token as the password. No
 * search passes a slash, so two of them never read the same text.
 */
const addressUser = /(:\/\/)[^\s/?#"]{1,4096}@/gu;

/**
 * Match a secret parameter of an address. HTML and JSON can write its separator in another form. A
 * separator cannot be part of a name, so two searches never read the same name. The limits cover
 * every real name.
 */
const queryValue = new RegExp(
  [
    String.raw`((?:[?&#](?:amp;)?|\\u0026)`,
    String.raw`(?=(?:sig|key)=|[\w-]{0,64}?${secretWord})[\w-]{1,128}=)`,
    String.raw`[^&#\s"'<>]+`,
  ].join(""),
  "giu",
);

/**
 * Match the user and the password behind an option, as curl receives them. Only a value with a
 * colon counts, because other commands use the same option for a branch or a file. A value that
 * starts with a quote must have the colon within its quotes. The option starts at the beginning of
 * a word. The limit covers every real user and keeps a repeated option from reading a long text
 * again.
 */
const userValue = new RegExp(
  [
    String.raw`((?<![\w-])(?:-u|--user)(?:=|[ \t]{1,64}))`,
    String.raw`(?:(?=\\?["'][^\n"':]{0,256}:)|[^\s"':]{0,256}:)`,
    `${secretValue}?`,
  ].join(""),
  "gu",
);

/**
 * Match what separates a name, which can be quoted, from its value. The limits cover aligned
 * columns.
 */
const separator = String.raw`\\?["']?[ \t]{0,64}[:=]{1,2}>?[ \t]{0,64}`;

/**
 * Match the end of a secret name with its separator. The limit covers the end of a real name and
 * keeps a repeated word from reading a long text again.
 */
const nameEnd = String.raw`[\w-]{0,64}${separator}`;

/** Match an assigned passphrase, which usually has several words even without quotes. */
const passphraseValue = new RegExp(`(passphrase${nameEnd})${notRedacted}${phraseValue}`, "giu");

/**
 * Match the credential of a registry in a configuration of Docker. Only a quoted value behind the
 * quoted key `auth` counts, because `auth: ok` and `"auth": true` hold no credential.
 */
const dockerCredential = new RegExp(
  String.raw`(\\?["']auth\\?["'][ \t]{0,64}:[ \t]{0,64})(?:${quotedValue})`,
  "giu",
);

/**
 * Match the credential of a registry in a configuration of npm. A letter or a digit directly before
 * `_auth` means another name, such as `use_auth`.
 */
const npmCredential = new RegExp(
  `((?<![A-Za-z0-9])_auth${separator})${notRedacted}${secretValue}`,
  "giu",
);

/** Match a value that is assigned to a secret name. The search starts at the word in the name. */
const assignedValue = new RegExp(`(${secretWord}${nameEnd})${notRedacted}${secretValue}`, "giu");

/**
 * Match the value behind a secret option of a command. The search starts only at the beginning of a
 * word, so two of them never read the same name. The limits cover every real name.
 */
const optionValue = new RegExp(
  [
    String.raw`((?<![\w-])--(?=[\w-]{0,64}?${secretWord})[\w-]{1,128}[ \t]{1,64})`,
    notRedacted,
    secretValue,
  ].join(""),
  "giu",
);

/** List the beginnings of the tokens that GitLab issues, each without its hyphen. */
const gitlabTokenNames = [
  "glpat",
  "gloas",
  "gldt",
  "glrt",
  "glrtr",
  "glcbt",
  "gljsrt",
  "glptt",
  "glft",
  "glimt",
  "glagent",
  "glwt",
  "glsoat",
  "glffct",
  "glhcat",
  "glrct",
  "glsat",
  "gliamat",
  "gliamrt",
  "gliamac",
];

/**
 * Match a token of GitLab. It takes only the listed names, because an ordinary word such as
 * `glossary-` begins with the same two letters.
 */
const gitlabToken = new RegExp(String.raw`(?:${gitlabTokenNames.join("|")})-[\w.-]{16,}`, "gu");

/**
 * List the tokens that their beginning identifies. Each has a least length, so that an ordinary word
 * stays, and no limit, because nothing that is required follows.
 */
const knownTokens: readonly RegExp[] = [
  /(?:gh[pousr]|github_pat)_\w{16,}/gu,
  gitlabToken,

  // The registration token of a runner has a fixed beginning without a hyphen behind it.
  /GR1348941[\w-]{16,}/gu,
  /(?:xox[a-z]|xapp)-[\w-]{10,}/gu,
  /npm_[A-Za-z0-9]{30,}/gu,
  /(?:AKIA|ASIA)[A-Z0-9]{16,}/gu,
  /AIza[\w-]{30,}/gu,
  /pypi-[\w-]{16,}/gu,
  /dckr_pat_[\w-]{16,}/gu,

  // A word such as `task-` ends in the same letters, so these never start within one.
  /(?<![A-Za-z0-9])sk-[\w-]{20,}/gu,
  /(?<![A-Za-z0-9])[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/gu,
  /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{24,}/gu,

  // The first part of a web token suffices, so a repeated beginning is not searched for a dot.
  /eyJ[\w-]{8,}(?:\.[\w-]*){0,4}/gu,
];

/** Replace a whole token, which has no name before it. */
function tokenRule(pattern: RegExp): LogRule {
  return {
    pattern,
    replacement: redacted,
  };
}

/**
 * List the rules that remove credentials. The order matters: a rule that knows where a value ends
 * comes before a rule that would replace only its first word.
 */
function listCredentialRules(): readonly LogRule[] {
  return [
    tokenRule(privateKey),
    {
      pattern: secretHeader,
      replacement: `$1 ${redacted}`,
    },
    {
      pattern: schemeValue,
      replacement: `$1${redacted}`,
    },
    {
      pattern: addressUser,
      replacement: `$1${redacted}@`,
    },
    {
      pattern: queryValue,
      replacement: `$1${redacted}`,
    },
    {
      pattern: userValue,
      replacement: `$1${redacted}`,
    },
    {
      pattern: passphraseValue,
      replacement: `$1${redacted}`,
    },
    {
      pattern: dockerCredential,
      replacement: `$1${redacted}`,
    },
    {
      pattern: npmCredential,
      replacement: `$1${redacted}`,
    },
    {
      pattern: assignedValue,
      replacement: `$1${redacted}`,
    },
    {
      pattern: optionValue,
      replacement: `$1${redacted}`,
    },
    ...knownTokens.map(tokenRule),
  ];
}

/** Apply the rules one after another, each to the result of the one before. */
function applyRules(text: string, rules: readonly LogRule[]) {
  let current = text;

  for (const { pattern, replacement } of rules) {
    current = current.replace(pattern, replacement);
  }

  return current;
}

/**
 * Replace known forms of credentials in a text that someone wrote. It covers tokens, authorization
 * headers, addresses with a password or a signature, user options with a password, the credential of
 * a registry, assigned secrets and private keys. Every other character stays, also a hidden one, so
 * that a later reader can mark it. A credential that a hidden character splits is therefore not
 * recognized. An unknown form can remain too, so the result is still private. It sends no request.
 * @param text Complete text, because a form that was cut is not recognized.
 * @returns The text with every recognized credential replaced.
 */
export function redactCredentials(text: string): string {
  return applyRules(text, listCredentialRules());
}

/**
 * Match a line of a GitLab log: its time, its stream, the mark of a continuation and its text. The
 * runner writes exactly six digits of a second, so the time of a GitHub log never matches.
 */
const gitlabLine = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z ([\da-f]{2}[OE])([ +])(.*)$/su;

/** Receive one line of a GitLab log without its prefix. */
type StreamLine = {
  /** Identify the stream of the line, such as the output or the errors of one step. */
  readonly stream: string;

  /** State whether the line continues the last one of its stream. */
  readonly isContinuation: boolean;

  /** Receive the text behind the prefix. */
  readonly text: string;
};

/** Separate the prefix of GitLab from a line, or return undefined for any other line. */
function readStreamLine(line: string): StreamLine | undefined {
  const match = gitlabLine.exec(line);

  if (!match) {
    return undefined;
  }

  const [, stream = "", mark, text = ""] = match;

  return {
    stream,
    isContinuation: mark === "+",
    text,
  };
}

/** Hold the lines of a log while their continuations are collected. */
type OpenLines = {
  /**
   * Hold every line in the order of the log. Each one is a string and not an array of its parts,
   * because a log that holds only line feeds would then take several times the memory.
   */
  readonly lines: string[];

  /** Hold the index of the last line of each stream. */
  readonly lastOfStream: Map<string, number>;
};

/** Add one written line. It extends the last line of its stream or begins another one. */
function addLine({ lines, lastOfStream }: OpenLines, line: string) {
  const streamLine = readStreamLine(line);

  if (!streamLine) {
    lines.push(line);

    return;
  }

  const { stream, isContinuation, text } = streamLine;

  const continued = isContinuation ? lastOfStream.get(stream) : undefined;

  if (continued !== undefined) {
    lines[continued] = (lines[continued] ?? "") + text;

    return;
  }

  lastOfStream.set(stream, lines.length);

  lines.push(text);
}

/**
 * Remove the prefix of every GitLab line and join a continuation with the last line of its stream,
 * also across lines of another stream. The runner can split a line at any character, so a credential
 * can be split there too. Every other line stays as it is.
 *
 * This comes before the cleaning rules, because the runner writes a prefix only behind a line feed.
 * Those rules turn a carriage return into a line feed, and the text of a job behind it could imitate
 * a prefix.
 */
function joinStreams(text: string) {
  const open: OpenLines = {
    lines: [],
    lastOfStream: new Map(),
  };

  for (const line of text.split("\n")) {
    addLine(open, line);
  }

  return open;
}

/** Clean collected lines and replace the credentials in them. */
function redactLines(lines: readonly string[]) {
  const joined = lines.join("\n");

  return redactCredentials(applyRules(joined, cleaningRules));
}

/**
 * Clean a log and replace the same forms of credentials as `redactCredentials`. It first removes the
 * line prefixes of GitLab, terminal sequences and control characters, because each of them could
 * split a credential. An unknown form can remain, so the result is still private. It sends no
 * request.
 * @param text Complete text, because a form that was cut is not recognized.
 * @returns The cleaned text with every recognized credential replaced.
 */
export function redactLog(text: string): string {
  return redactLines(joinStreams(text).lines);
}

/** Hold the received beginning of a log. */
type LogStart = {
  /** Hold at most the permitted bytes. */
  readonly bytes: Uint8Array;

  /** State whether the log ends with these bytes. */
  readonly isWhole: boolean;
};

/** Read a log up to the limit. This is the only step that touches the stream. */
async function readStart(stream: ReadableStream<Uint8Array>, limit: number): Promise<LogStart> {
  const chunks: Uint8Array[] = [];

  let received = 0;

  for await (const chunk of stream) {
    chunks.push(chunk);

    received += chunk.byteLength;

    // Leaving the loop cancels the stream, so the host sends nothing more.
    if (received > limit) {
      break;
    }
  }

  return {
    bytes: Buffer.concat(chunks).subarray(0, limit),
    isWhole: received <= limit,
  };
}

/** Find the end of the last complete line. A carriage return ends a line too. */
function findLastEnd(text: string) {
  return Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1;
}

/**
 * Match the notice of GitLab Runner at the end of a log that reached the limit of the runner. It
 * has no time and no stream, and a real installation writes it in color.
 */
const runnerNotice = new RegExp(
  [
    String.raw`\n(?:${escape}\[33;1m)?Job's log exceeded limit of \d+ bytes\.`,
    String.raw`\nJob execution will continue but no more output will be collected\.`,
    String.raw`(?:${escape}\[0;m)?\n?$`,
  ].join(""),
  "u",
);

/** Hold the decoded text of a log. */
type LogText = {
  /** Hold the text without the notice of the runner. */
  readonly text: string;

  /** Name what is missing behind the text. */
  readonly missing:
    /** The log is whole. */
    | "nothing"
    /** This read or the runner reached its limit and left out the rest. */
    | "limit"
    /** The log lacks the line that ends every whole log of its provider, and nothing says why. */
    | "end";
};

/** Translate what is missing behind a log into its coverage. */
const logExtents: Readonly<Record<LogText["missing"], Extent>> = {
  nothing: whole,
  limit: limited,
  end: {
    coverage: "truncated",
  },
};

/** Drop a cut last line without a GitLab prefix. One with a prefix goes with its stream later. */
function dropCutLine(text: string) {
  const start = text.lastIndexOf("\n") + 1;

  return readStreamLine(text.slice(start)) ? text : text.slice(0, start);
}

/** Detect a last line that holds the marker. Without its line feed the line can be cut itself. */
function endsWithMarkedLine(text: string, marker: string) {
  const closedText = text.slice(0, -1);

  const lastLine = closedText.slice(closedText.lastIndexOf("\n") + 1);

  return text.endsWith("\n") && lastLine.includes(marker);
}

/** Detect a log without the end that every whole log of its provider has. */
function lacksEnd(text: string, { marker, endsWithMarker = false }: ExcerptLimits) {
  // An empty log has no line that could be cut or continued, so it stays complete.
  const mustEndWithMarker = endsWithMarker && text !== "";

  return mustEndWithMarker && !endsWithMarkedLine(text, marker);
}

/** Describe a log that the runner cut at its own limit, from its text without the notice. */
function cutByRunner(output: string): LogText {
  return {
    text: dropCutLine(output),
    missing: "limit",
  };
}

/** Describe a log that lacks its end without a known reason. */
function withoutEnd(text: string): LogText {
  return {
    text: dropCutLine(text),
    missing: "end",
  };
}

/** Describe a log that lacks nothing. */
function wholeLog(text: string): LogText {
  return {
    text,
    missing: "nothing",
  };
}

/** Describe a log that this read cut at the limit of bytes. */
function cutByRead(text: string): LogText {
  return {
    // The dropped line can contain the beginning of a credential that no rule recognizes.
    text: text.slice(0, findLastEnd(text)),
    missing: "limit",
  };
}

/** Look for a cut in a log that was received completely. */
function inspectWhole(text: string, limits: ExcerptLimits): LogText {
  // A job can print the same words, so the notice counts only at the very end. A job that ends with
  // them merely loses its last lines, which is safe.
  const output = text.replace(runnerNotice, "");

  if (output !== text) {
    return cutByRunner(output);
  }

  return lacksEnd(text, limits) ? withoutEnd(text) : wholeLog(text);
}

/** Decode the received bytes and find out whether anything is missing behind them. */
function decodeStart({ bytes, isWhole }: LogStart, limits: ExcerptLimits): LogText {
  const text = new TextDecoder().decode(bytes);

  return isWhole ? inspectWhole(text, limits) : cutByRead(text);
}

/** Drop the last line of every stream, because a missing line could continue it. */
function dropLastOfStreams({ lines, lastOfStream }: OpenLines): readonly string[] {
  const lastIndexes = new Set(lastOfStream.values());

  /** Keep a line that no later one can continue. */
  function isClosed(_line: string, index: number) {
    return !lastIndexes.has(index);
  }

  return lines.filter(isClosed);
}

/**
 * Redact the decoded text of a log. A cut log also loses the last line of every GitLab stream,
 * because a line that is missing can continue it and hold the rest of a credential.
 */
function redactText({ text, missing }: LogText) {
  const open = joinStreams(text);

  return redactLines(missing === "nothing" ? open.lines : dropLastOfStreams(open));
}

/** Limit the UTF-16 units of one line. */
const lineLength = 1000;

/** Stand for the end of a cut line and, on a line of its own, for lines that are left out. */
const omission = "…";

/** Cut a long line before the character that would not fit completely. */
function cutLine(line: string) {
  if (line.length <= lineLength) {
    return line;
  }

  const lastCharacter = line.codePointAt(lineLength - 1) ?? 0;

  // A character above this value takes two units, and the second one is beyond the limit.
  const end = lastCharacter > 0xffff ? lineLength - 1 : lineLength;

  return line.slice(0, end) + omission;
}

/** Split a redacted log into lines of a bounded length. */
function splitLines(text: string): readonly string[] {
  const lines = text.split("\n");

  // A line break at the end of the log does not begin another line.
  if (lines.at(-1) === "") {
    lines.pop();
  }

  return lines.map(cutLine);
}

/** Describe the size of chosen lines before they are written. */
type ChoiceSize = {
  /** Count the chosen lines. */
  readonly lines: number;

  /** Count the parts of neighboring lines. A mark separates two parts. */
  readonly parts: number;

  /** Count the UTF-8 bytes of the lines without their line breaks. */
  readonly bytes: number;
};

/** Compare the size of the written excerpt, with its marks and line breaks, with both limits. */
function fitsLimits({ lines, parts, bytes }: ChoiceSize, limits: ExcerptLimits) {
  const marks = parts - 1;

  const writtenLines = lines + marks;

  const lineBreaks = writtenLines - 1;

  const writtenBytes = bytes + marks * Buffer.byteLength(omission) + lineBreaks;

  return writtenLines <= limits.lines && writtenBytes <= limits.bytes;
}

/** Open an empty choice of lines that never exceeds the limits. */
function openChoice(lines: readonly string[], limits: ExcerptLimits) {
  const chosen = new Set<number>();

  let size: ChoiceSize = {
    lines: 0,
    parts: 0,
    bytes: 0,
  };

  /** Detect a chosen line. */
  function isChosen(index: number) {
    return chosen.has(index);
  }

  /** List the chosen lines directly before and after a line. */
  function listChosenNeighbors(index: number) {
    return [index - 1, index + 1].filter(isChosen);
  }

  /** Calculate the size with one more line, which can extend a part or join two of them. */
  function sizeWith(index: number, line: string): ChoiceSize {
    const neighbors = listChosenNeighbors(index);

    return {
      lines: size.lines + 1,
      parts: size.parts + 1 - neighbors.length,
      bytes: size.bytes + Buffer.byteLength(line),
    };
  }

  /** Choose one line. It returns false when the log has no such line or a limit is reached. */
  function choose(index: number) {
    const line = lines[index];

    if (line === undefined) {
      return false;
    }

    if (isChosen(index)) {
      return true;
    }

    const next = sizeWith(index, line);

    if (!fitsLimits(next, limits)) {
      return false;
    }

    chosen.add(index);

    size = next;

    return true;
  }

  return {
    chosen,
    isChosen,
    choose,
  };
}

/** Receive a choice of lines. */
type Choice = ReturnType<typeof openChoice>;

/** Choose lines in the given order and stop at the first one that cannot be added. */
function chooseInOrder({ choose }: Choice, indexes: readonly number[]) {
  for (const index of indexes) {
    if (!choose(index)) {
      return;
    }
  }
}

/** List neighboring line numbers, the nearest to the start first. */
function countFrom(start: number, length: number, direction: 1 | -1): readonly number[] {
  /** Number one line. */
  function indexAt(_item: unknown, distance: number) {
    return start + distance * direction;
  }

  return Array.from(
    {
      length,
    },
    indexAt,
  );
}

/** List the lines with the marker in the order of the log. */
function findMarked(lines: readonly string[], marker: string): readonly number[] {
  const marked: number[] = [];

  for (const [index, line] of lines.entries()) {
    if (line.includes(marker)) {
      marked.push(index);
    }
  }

  return marked;
}

/** Limit the lines before a marked one, which usually explain the error. */
const linesBefore = 20;

/** Limit the lines after a marked one. */
const linesAfter = 5;

/** List the marked lines that were chosen so far. */
function listChosenErrors({ isChosen }: Choice, marked: readonly number[]) {
  return marked.filter(isChosen);
}

/** Choose as many marked lines as fit, then the lines around each of them. */
function chooseErrors(choice: Choice, marked: readonly number[]) {
  chooseInOrder(choice, marked);

  const errors = listChosenErrors(choice, marked);

  for (const index of errors) {
    chooseInOrder(choice, countFrom(index - 1, linesBefore, -1));

    chooseInOrder(choice, countFrom(index + 1, linesAfter, 1));
  }
}

/** Choose the lines around the errors, or the end of a log without a marked line. */
function chooseLines(lines: readonly string[], limits: ExcerptLimits): ReadonlySet<number> {
  const choice = openChoice(lines, limits);

  const marked = findMarked(lines, limits.marker);

  if (marked.length > 0) {
    chooseErrors(choice, marked);
  } else {
    chooseInOrder(choice, countFrom(lines.length - 1, limits.lines, -1));
  }

  return choice.chosen;
}

/** Order two line numbers as in the log. */
function compareIndexes(left: number, right: number) {
  return left - right;
}

/** List the chosen lines in the order of the log. */
function sortChosen(chosen: ReadonlySet<number>) {
  return [...chosen].toSorted(compareIndexes);
}

/** Write the chosen lines in the order of the log with a mark between separated parts. */
function writeLines(lines: readonly string[], chosen: ReadonlySet<number>) {
  const written: string[] = [];

  for (const index of sortChosen(chosen)) {
    const startsLaterPart = written.length > 0 && !chosen.has(index - 1);

    if (startsLaterPart) {
      written.push(omission);
    }

    written.push(...lines.slice(index, index + 1));
  }

  return written.join("\n");
}

/**
 * Keep the lines around the marked errors of a log, or its end when no line is marked. It reads the
 * stream up to the limit and redacts the text before it is cut, so that no cut can split a secret.
 * A longer log is `truncated` with the reason `limit`, and so is one that GitLab Runner cut at its
 * own limit. The notice of the runner is left out. With `endsWithMarker` a log whose last line lacks
 * the marker or its line feed is `truncated` without a reason, because nothing says why its end is
 * missing. An empty log stays `complete`. Each of the three cut logs also loses its unfinished line
 * and the last line of each GitLab stream, because the rest may be missing. A stream that fails
 * rejects the promise with the error of the stream alone. It sends no request, and the caller
 * supplies the open stream.
 * @param stream Unread bytes of one log.
 * @param limits Marker and limits of the excerpt.
 * @returns The redacted lines with the coverage of the log.
 */
export async function excerptOf(
  stream: ReadableStream<Uint8Array>,
  limits: ExcerptLimits,
): Promise<Excerpt> {
  const log = decodeStart(await readStart(stream, limits.scanBytes), limits);

  const lines = splitLines(redactText(log));

  return {
    ...logExtents[log.missing],
    text: writeLines(lines, chooseLines(lines, limits)),
  };
}
