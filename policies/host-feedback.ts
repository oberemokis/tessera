import { Result } from "effect";
import type {
  DiffRevision,
  FeedbackKind,
  FeedbackReason,
  LinePosition,
  UpdateKind,
} from "../core/host-feedback.ts";
import type { RepositoryBinding } from "../core/repository.ts";
import type { ReviewPhase } from "../core/review-request.ts";
import { redactCredentials } from "../runtime/log-excerpt.ts";
import { coversTarget, type RouteTarget } from "./host-write.ts";
import { splitMarker } from "./review-request.ts";
import { hidesCharacters } from "./visible-text.ts";

/** Name the issue or the change that a text was approved for. */
export type Selected = {
  /** Supply the immutable identifier of the host. */
  readonly id: string;

  /** Supply the number within the repository. */
  readonly number: number;
};

/** Name the change that a text was approved for, with the commits that the approval relies on. */
export type SelectedChange = Selected & {
  /** Say whether the text belongs to the whole change or to one line. */
  readonly kind: Exclude<FeedbackKind, "issue.update">;

  /** Supply the approved commits of the change. */
  readonly revision: DiffRevision;
};

/** Receive one issue as the host shows it. */
export type ShownIssue = {
  /** Receive the immutable identifier of the host. */
  readonly id: string;

  /** Receive the number within the repository. */
  readonly number: number;

  /** Receive the address of the page of the issue. */
  readonly url: string;

  /** Receive the state of the issue. */
  readonly state:
    /** The issue is open. */
    | "open"
    /** The issue is closed and still accepts a comment. */
    | "closed";

  /** Receive whether the host limits who may comment. */
  readonly locked: boolean;

  /** Receive whether the issue has fewer readers than its repository. */
  readonly confidential: boolean;
};

/** Receive one change as the host shows it. */
export type ShownChange = {
  /** Receive the immutable identifier of the host. */
  readonly id: string;

  /** Receive the number within the repository. */
  readonly number: number;

  /** Receive the address of the page of the change. */
  readonly url: string;

  /** Receive the state of the change. */
  readonly state: ReviewPhase;

  /** Receive whether the host limits who may comment. */
  readonly locked: boolean;

  /** Receive the commits that the change shows now. */
  readonly revision: DiffRevision;
};

/** Receive one comment as the host shows it. Its text is untrusted. */
export type ShownComment = {
  /** Receive the identifier of the comment. */
  readonly id: string;

  /** Receive the address of the comment. */
  readonly url: string;

  /** Receive the account that wrote the comment. */
  readonly authorId:
    /** The account has this identifier. */
    | string
    /** The host no longer knows the account. */
    | null;

  /** Receive the complete body, with any marker behind it. */
  readonly text: string;

  /** Receive whether only the members of the project can read the comment. */
  readonly internal: boolean;

  /** Receive the line and the head that the comment was written for. Both survive a push. */
  readonly position:
    /** The comment belongs to this line. */
    | (LinePosition & {
        /** Receive the head at the time of the comment. */
        readonly head: string;
      })
    /** The comment belongs to the whole issue or change. */
    | null;

  /** Receive whether the change no longer shows the line. */
  readonly outdated:
    /** The host says so, or it says that the line is still there. */
    | boolean
    /** The host does not tell it. GitLab only names the head of the comment. */
    | null;
};

/** Hold what Tessera writes above an approved text. */
export type FeedbackHeader = {
  /** Say what is written and where. */
  readonly kind: FeedbackKind;

  /** Say what an update tells the readers of an issue. */
  readonly update:
    /** The issue receives this kind of update. */
    | UpdateKind
    /** The text belongs to a change. */
    | null;

  /** Identify the run. The form of the ID permits no backtick. */
  readonly runId: string;

  /** Supply the commit that the text is about. */
  readonly revision:
    /** The text is about this commit. */
    | string
    /** The text names no commit. */
    | null;
};

/** Pair a reason with the check that finds its cause. */
type Rule<Subject> = {
  /** Name the reason that the cause leads to. */
  readonly reason: FeedbackReason;

  /** Detect the cause. */
  readonly applies: (subject: Subject) => boolean;
};

/** Return the reason of the first rule that applies. The order of the rules decides. */
function firstReason<Subject>(rules: readonly Rule<Subject>[], subject: Subject) {
  /** Detect a rule whose cause is present. */
  function isBroken({ applies }: Rule<Subject>) {
    return applies(subject);
  }

  return rules.find(isBroken)?.reason;
}

/** Limit an approved text, in UTF-16 units. */
const longestText = 32_000;

/** List the usual characters of a file name, in the form of a character class. */
const nameCharacters = String.raw`\p{L}\p{M}\p{N}_.-`;

/**
 * Refuse a start within a longer relative path, such as `docs/home/a.md`. Only the usual characters
 * of a file name continue a path. Behind any other one a wrong refusal costs a new wording, while a
 * missed path would publish a private name.
 */
const pathStart = `(?<![${nameCharacters}])`;

/**
 * Accept only the first slash of an absolute path, also behind a colon as in `cwd:/mnt/c`. A web
 * address can contain a folder called `home` and still starts no match: its first slash is followed
 * by a second one, and the second has a slash in front of it.
 */
const absoluteStart = `(?<![/${nameCharacters}])`;

/**
 * Match a home directory that is mounted deeper in the system, such as `/mnt/c/Users/ada`. Both
 * limits bound the work at each slash, so the search of a long text stays linear.
 */
const nestedHome = String.raw`${absoluteStart}(?:/[^/\s]{1,64}){1,4}/(?:Users|home)/`;

/** List the folders below which a system mounts volumes. A person names those, often with a space. */
const mountPlaces = "/(?:Volumes|mnt|media|run/media)";

/** Match one word of a folder name. It holds no white space, no comma and no semicolon. */
const folderWord = String.raw`[^/\s,;]{1,64}`;

/**
 * Match a folder name of at most four words with exactly one space between them. The limit keeps
 * most sentences behind a path from counting as a folder name, such as the one in
 * `/media/logo.svg is used by docs/home/a.md`. A phrase of up to four words still counts as one, so
 * `/media/logo.svg is in docs/home/a.md` is refused although it names no home directory.
 */
const spacedFolder = `/${folderWord}(?: ${folderWord}){0,3}`;

/**
 * Match a home directory below a volume whose name has at most four words, such as
 * `/Volumes/My Disk/Users/ada`. A longer name, or one with a comma or a semicolon, is not
 * recognized. Every part has a limit, so the search stays linear.
 */
const mountedHome = `${absoluteStart}${mountPlaces}(?:${spacedFolder}){1,4}/(?:Users|home)/`;

/** List the beginnings of the paths that name a person or a machine. */
const privatePlaces = [
  "/Users/",
  "/home/",
  "/root/",
  "/private/",
  "/var/folders",
  "/tmp/",
  "~/",
  "file:",

  // A drive of Windows.
  String.raw`[A-Za-z]:\\`,

  // A share of Windows. The closing backslash tells it from an escaped character such as "\\n".
  String.raw`\\\\[^\\\s]+\\`,
];

/** Match the beginning of a private path. */
const privatePath = new RegExp(
  `${pathStart}(?:${privatePlaces.join("|")})|${nestedHome}|${mountedHome}`,
  "u",
);

/** Match a reference of Tessera, or a SHA-256 digest that is no part of a longer number. */
const artifactReference = /artifact:|(?<![0-9A-Fa-f])[0-9A-Fa-f]{64}(?![0-9A-Fa-f])/u;

const commentStart = "<!--";

/** Match a line that starts with a slash and a letter behind any space. */
const commandLine = /^[^\S\n]*\/\p{L}/mu;

/** Detect a text without any content. */
function isBlank(text: string) {
  return text.trim() === "";
}

/** Detect a text above the limit. */
function isTooLong(text: string) {
  return text.length > longestText;
}

/** Detect every form of a credential that the logs are cleaned from. */
function containsCredential(text: string) {
  return redactCredentials(text) !== text;
}

/** Detect a path that names a person or a machine. */
function containsPrivatePath(text: string) {
  return privatePath.test(text);
}

/** Detect a reference to evidence that the readers cannot open. */
function namesArtifact(text: string) {
  return artifactReference.test(text);
}

/** Detect a comment of HTML, because the marker of an operation has the same form. */
function opensComment(text: string) {
  return text.includes(commentStart);
}

/** Detect a line that GitLab could run as a command of our account, such as `/close`. */
function containsCommand(text: string) {
  return commandLine.test(text);
}

/** List the causes against a text, the first one to report at the top. */
const textRules: readonly Rule<string>[] = [
  {
    reason: "blank",
    applies: isBlank,
  },
  {
    reason: "length",
    applies: isTooLong,
  },

  // A hidden character can split a credential, so it needs the earlier answer.
  {
    reason: "hidden",
    applies: hidesCharacters,
  },
  {
    reason: "secret",
    applies: containsCredential,
  },
  {
    reason: "path",
    applies: containsPrivatePath,
  },
  {
    reason: "artifact",
    applies: namesArtifact,
  },
  {
    reason: "markup",
    applies: opensComment,
  },
  {
    reason: "command",
    applies: containsCommand,
  },
];

/**
 * Check a text without a host. Private prose is not recognized, so the approval of the exact text
 * stays necessary.
 * @param text Text to publish, without the line of Tessera.
 * @returns The first reason against the text, or nothing if its content is acceptable.
 */
export function textRefusal(text: string):
  /** The text is refused for this reason. */
  | FeedbackReason
  /** The content is acceptable. */
  | undefined {
  return firstReason(textRules, text);
}

/**
 * Match the beginning of every address. A scheme is searched only from its first character, so a
 * long word is read once. The first character can be a digit, because no address may be missed. A
 * `www.` behind a scheme belongs to the address of that scheme.
 */
const addressStart = /(?<![a-z0-9+.-])[a-z0-9+.-]*:\/\/|(?<![\p{L}\p{N}]|:\/\/)www\.|mailto:/giu;

/** List the punctuation that can stand behind an address. A name can end with a hyphen or `_`. */
const closingMark = "[.,;:!?'\")\\]}>*|…»”’`]";

/** Match the punctuation behind an address. The search starts only at the first mark of a run. */
const closingMarks = new RegExp(`(?<!${closingMark})${closingMark}+$`, "u");

/** Match a segment that leads to the parent, also in its encoded spelling. */
const parentSegment = /[\\/](?:\.|%2e){2}(?![\p{L}\p{N}.])/iu;

/** Read where a match begins. */
function matchIndex({ index }: RegExpExecArray) {
  return index;
}

/** List where the addresses of a text begin. */
function addressStarts(text: string): readonly number[] {
  return Array.from(text.matchAll(addressStart), matchIndex);
}

/** Keep the text before the first whitespace. */
function firstWord(text: string) {
  return /^\S*/u.exec(text)?.[0] ?? "";
}

/** List every address of a text. Each one ends where the next begins, so none can hide another. */
function addressesIn(text: string): readonly string[] {
  const starts = addressStarts(text);

  const addresses: string[] = [];

  for (const [position, start] of starts.entries()) {
    // The last address has no successor and can reach to the end of the text.
    addresses.push(firstWord(text.slice(start, starts[position + 1])));
  }

  return addresses;
}

/** Accept only the schemes of web pages. */
function usesHttp({ protocol }: URL) {
  return protocol === "https:" || protocol === "http:";
}

/** Detect an address with a user or a password. */
function hasUserInfo({ username, password }: URL) {
  return username !== "" || password !== "";
}

/** Compare two paths on the border of a segment, since a sibling can have the same beginning. */
function isAtOrBelow(path: string, base: string) {
  return path === base || path.startsWith(`${base}/`);
}

/** Accept a parsed address of the destination or of a page below it. */
function leadsToDestination(link: URL, destination: URL) {
  return (
    usesHttp(link) &&
    !hasUserInfo(link) &&
    link.origin === destination.origin &&
    isAtOrBelow(link.pathname, destination.pathname)
  );
}

/** Accept an address that every reader of the destination can open. */
function isPermittedAddress(address: string, destination: URL) {
  // Check before the punctuation is removed, because two dots at the end would vanish with it.
  if (parentSegment.test(address)) {
    return false;
  }

  const link = address.replace(closingMarks, "");

  return URL.canParse(link) && leadsToDestination(new URL(link), destination);
}

/**
 * Check the addresses of a text. The readers of the destination may not be able to open any other
 * page, and its address alone can reveal a private name.
 * @param text Text to publish.
 * @param webAddress Configured address of the destination, without a slash at its end.
 * @returns The reason "link", or nothing if every address leads to the destination.
 */
export function linkRefusal(
  text: string,
  webAddress: string,
):
  /** An address leads elsewhere or cannot be read. */
  | FeedbackReason
  /** Every address leads to the destination. */
  | undefined {
  const destination = new URL(webAddress);

  /** Accept an address of the destination. */
  function isPermitted(address: string) {
    return isPermittedAddress(address, destination);
  }

  return addressesIn(text).every(isPermitted) ? undefined : "link";
}

/** Name each kind of text in the line of Tessera. An update has a more exact word of its own. */
const kindWords: Readonly<Record<FeedbackKind, string>> = {
  "issue.update": "update",
  "change.comment": "comment",
  "change.finding": "finding",
};

/** Write the line that names the source of a text. */
function headerLine({ kind, update, runId, revision }: FeedbackHeader) {
  const source = `Tessera ${update ?? kindWords[kind]} · run \`${runId}\``;

  return revision === null ? source : `${source} · revision \`${revision}\``;
}

/** Limit the fence from below, because Markdown reads fewer backticks as inline code. */
const shortestFence = 3;

/** Build a fence that no run of backticks in the text can close. */
function fenceFor(text: string) {
  let length = shortestFence;

  for (const [run] of text.matchAll(/`+/gu)) {
    length = Math.max(length, run.length + 1);
  }

  return "`".repeat(length);
}

/**
 * Frame an approved text. The fence shows it unchanged, so a mention, a reference, HTML or a
 * picture in it has no effect at the host.
 * @param header Source of the text.
 * @param text Approved text.
 * @returns The exact body that a preview shows, without a marker.
 */
export function renderFeedback(header: FeedbackHeader, text: string): string {
  const fence = fenceFor(text);

  return `${headerLine(header)}\n\n${fence}text\n${text}\n${fence}`;
}

/** Number one line of a patch on both sides. */
export type DiffLine = {
  /** Receive the number before the change. */
  readonly old:
    /** The line has this number. */
    | number
    /** The line was added. */
    | null;

  /** Receive the number after the change. */
  readonly new:
    /** The line has this number. */
    | number
    /** The line was removed. */
    | null;
};

/** Follow one hunk of a patch while its lines are read. */
type Hunk = {
  /** Supply the number of the next line before the change. */
  readonly old: number;

  /** Supply the number of the next line after the change. */
  readonly new: number;

  /** Count the lines before the change that the hunk still has to show. */
  readonly oldLeft: number;

  /** Count the lines after the change that the hunk still has to show. */
  readonly newLeft: number;
};

/** Say on which sides a line stands. */
type LineSides = {
  /** Say whether the line stands in the file before the change. */
  readonly old: boolean;

  /** Say whether the line stands in the file after the change. */
  readonly new: boolean;
};

/** Match the header of a hunk. The limit of the digits keeps every number exact. */
const hunkHeader = /^@@ -(\d{1,9})(?:,(\d{1,9}))? \+(\d{1,9})(?:,(\d{1,9}))? @@(?: |$)/u;

/** Say that the line before has no line break. Git writes it, and it is no line of the file. */
const missingBreak = "\\ No newline at end of file";

/** Read the sides of a line from its first character. */
const sidesBySign: ReadonlyMap<string, LineSides> = new Map([
  [
    " ",
    {
      old: true,
      new: true,
    },
  ],
  [
    "-",
    {
      old: true,
      new: false,
    },
  ],
  [
    "+",
    {
      old: false,
      new: true,
    },
  ],
]);

/** Stand before the first header, where no line of a file is expected. */
const beforeFirstHunk: Hunk = {
  old: 0,
  new: 0,
  oldLeft: 0,
  newLeft: 0,
};

/** Accept every entry of a patch other than the note about a missing line break. */
function isCounted(entry: string) {
  return entry !== missingBreak;
}

/** List the headers and the lines of a patch. */
function patchEntries(patch: string): readonly string[] {
  // GitLab ends the last line with a line break. A second one is a line without a first character.
  const content = patch.endsWith("\n") ? patch.slice(0, -1) : patch;

  return content.split("\n").filter(isCounted);
}

/** Open the hunk behind a header, or return nothing for any other text. */
function openHunk(header: string): Hunk | undefined {
  const match = hunkHeader.exec(header);

  if (!match) {
    return undefined;
  }

  // Git leaves out a count of one.
  const [, oldStart, oldCount = "1", newStart, newCount = "1"] = match;

  return {
    old: Number(oldStart),
    new: Number(newStart),
    oldLeft: Number(oldCount),
    newLeft: Number(newCount),
  };
}

/**
 * Detect a hunk that showed exactly its lines. A count below zero never returns to zero, so a hunk
 * with a line too many never becomes complete.
 */
function isComplete({ oldLeft, newLeft }: Hunk) {
  return oldLeft === 0 && newLeft === 0;
}

/** Number the next line of a hunk on each side that shows it. */
function numberLine(hunk: Hunk, sides: LineSides): DiffLine {
  return {
    old: sides.old ? hunk.old : null,
    new: sides.new ? hunk.new : null,
  };
}

/** Move a hunk behind its next line. */
function advance(hunk: Hunk, sides: LineSides): Hunk {
  const oldStep = sides.old ? 1 : 0;

  const newStep = sides.new ? 1 : 0;

  return {
    old: hunk.old + oldStep,
    new: hunk.new + newStep,
    oldLeft: hunk.oldLeft - oldStep,
    newLeft: hunk.newLeft - newStep,
  };
}

/**
 * Accept a patch that showed a line and ended with a complete hunk. Without the first condition a
 * patch without a hunk would pass, because the place before the first header expects no line.
 */
function isWholePatch(lines: readonly DiffLine[], lastHunk: Hunk) {
  return lines.length > 0 && isComplete(lastHunk);
}

/**
 * Map a patch to its lines. A host can cut a long patch without saying so, and the counts of the
 * last hunk then do not match. A cut exactly between two hunks stays unnoticed.
 * @param patch Untrusted hunks of one file, without a file header.
 * @returns The lines in the order of the patch, or nothing if it is not complete and well formed.
 */
export function diffLines(patch: string):
  /** The patch shows these lines. */
  | readonly DiffLine[]
  /** The patch has no hunk, or it is cut or malformed. */
  | undefined {
  const lines: DiffLine[] = [];

  let hunk = beforeFirstHunk;

  for (const entry of patchEntries(patch)) {
    // Only the counts tell a header from a line of the file that looks like one.
    if (isComplete(hunk)) {
      const opened = openHunk(entry);

      if (opened === undefined) {
        return undefined;
      }

      hunk = opened;

      continue;
    }

    const sides = sidesBySign.get(entry.slice(0, 1));

    if (sides === undefined) {
      return undefined;
    }

    lines.push(numberLine(hunk, sides));

    hunk = advance(hunk, sides);
  }

  return isWholePatch(lines, hunk) ? lines : undefined;
}

/** Receive one file of a change as the host shows it. */
export type ChangedFile = {
  /** Receive the path at the head. */
  readonly path: string;

  /** Receive the path before the change, which equals the other one without a rename. */
  readonly previousPath: string;

  /** Receive the hunks of the file. */
  readonly patch:
    /** The host shows these hunks. */
    | string
    /** The host shows none, for example for a binary or a large file. */
    | null;
};

/** Receive one proven line with everything that a host asks for. */
export type ResolvedLine = DiffLine & {
  /** Receive the path at the head. */
  readonly path: string;

  /** Receive the path before the change. */
  readonly previousPath: string;
};

/** Map the patch of a file, or return nothing for a missing or unusable one. */
function linesOf({ patch }: ChangedFile) {
  return patch === null ? undefined : diffLines(patch);
}

/**
 * Accept the one side that names a line. A context line belongs to the new side only, because a
 * comment of GitLab does not say which of its two numbers was meant.
 */
function isNamedOn(side: LinePosition["side"], shown: DiffLine) {
  return side === "new" || shown.new === null;
}

/** Find the line with the wanted number on the wanted side. */
function findLine(lines: readonly DiffLine[], { side, line }: LinePosition) {
  /** Compare the number on that side. A line that is missing there has none. */
  function isWanted(shown: DiffLine) {
    return shown[side] === line && isNamedOn(side, shown);
  }

  return lines.find(isWanted);
}

/**
 * Prove that a change shows a line. A context line has both numbers, because GitLab requires both.
 * It is found on the new side only.
 * @param position Approved line.
 * @param file File at the path of the position, or null if the change does not contain it.
 * @returns The line, "position" if the change does not show it on that side, or "precision" without
 * a usable patch.
 */
export function resolvePosition(
  position: LinePosition,
  file:
    /** The change contains this file. */
    | ChangedFile
    /** The change does not contain the file. */
    | null,
): Result.Result<ResolvedLine, FeedbackReason> {
  if (file === null) {
    return Result.fail("position");
  }

  const lines = linesOf(file);

  if (lines === undefined) {
    return Result.fail("precision");
  }

  const line = findLine(lines, position);

  if (line === undefined) {
    return Result.fail("position");
  }

  return Result.succeed({
    path: file.path,
    previousPath: file.previousPath,
    old: line.old,
    new: line.new,
  });
}

/** Pair the approved issue with the present one. */
type IssuePair = {
  /** Supply the issue at the time of the approval. */
  readonly approved: Selected;

  /** Supply what the host shows under its number. */
  readonly shown:
    /** The number belongs to this issue. */
    | ShownIssue
    /** The number belongs to a change. */
    | null;
};

/** Detect another issue, or a change, under the approved number. */
function isAnotherIssue({ approved, shown }: IssuePair) {
  return shown?.id !== approved.id;
}

/** Detect an issue with fewer readers than the approval names. */
function isConfidentialIssue({ shown }: IssuePair) {
  return shown?.confidential === true;
}

/** Detect an issue whose conversation was limited. */
function isLockedIssue({ shown }: IssuePair) {
  return shown?.locked === true;
}

/** List the causes against an update, the first one to report at the top. */
const issueRules: readonly Rule<IssuePair>[] = [
  {
    reason: "changed",
    applies: isAnotherIssue,
  },
  {
    reason: "confidential",
    applies: isConfidentialIssue,
  },
  {
    reason: "locked",
    applies: isLockedIssue,
  },
];

/**
 * Compare the issue that an update was approved for with the present one. A closed issue still
 * accepts an update, because a result can follow the closing.
 * @param approved Issue at the time of the approval.
 * @param shown Issue as the host shows it now, or null if the number belongs to a change.
 * @returns The first reason against the update, or nothing if it may be sent.
 */
export function issueRefusal(
  approved: Selected,
  shown:
    /** The number belongs to this issue. */
    | ShownIssue
    /** The number belongs to a change. */
    | null,
):
  /** The update is refused for this reason. */
  | FeedbackReason
  /** The update may be sent. */
  | undefined {
  return firstReason(issueRules, {
    approved,
    shown,
  });
}

/** Pair the approved change with the present one. */
type ChangePair = {
  /** Supply the change at the time of the approval. */
  readonly approved: SelectedChange;

  /** Supply the change as the host shows it now. */
  readonly shown: ShownChange;
};

/** Detect another change under the approved number. */
function isAnotherChange({ approved, shown }: ChangePair) {
  return shown.id !== approved.id;
}

/** Detect a change that was closed or merged. */
function isFinishedChange({ shown }: ChangePair) {
  return shown.state !== "open";
}

/** Detect a change whose conversation was limited. */
function isLockedChange({ shown }: ChangePair) {
  return shown.locked;
}

/** Detect a push after the approval. */
function hasMovedHead({ approved, shown }: ChangePair) {
  return shown.revision.head !== approved.revision.head;
}

/** Detect a comparison with other commits than the approved ones. */
function hasMovedBase({ approved, shown }: ChangePair) {
  return (
    shown.revision.base !== approved.revision.base ||
    shown.revision.start !== approved.revision.start
  );
}

/** Detect a finding whose line can have moved. A general comment has no position. */
function hasMovedPosition(pair: ChangePair) {
  return pair.approved.kind === "change.finding" && hasMovedBase(pair);
}

/** List the causes against a text on a change, the first one to report at the top. */
const changeRules: readonly Rule<ChangePair>[] = [
  {
    reason: "changed",
    applies: isAnotherChange,
  },
  {
    reason: "closed",
    applies: isFinishedChange,
  },
  {
    reason: "locked",
    applies: isLockedChange,
  },
  {
    reason: "head-moved",
    applies: hasMovedHead,
  },
  {
    reason: "base-moved",
    applies: hasMovedPosition,
  },
];

/**
 * Compare the change that a text was approved for with the present one.
 * @param approved Change at the time of the approval, with the kind of the text.
 * @param shown Change as the host shows it now.
 * @returns The first reason against the text, or nothing if it may be sent.
 */
export function changeRefusal(
  approved: SelectedChange,
  shown: ShownChange,
):
  /** The text is refused for this reason. */
  | FeedbackReason
  /** The text may be sent. */
  | undefined {
  return firstReason(changeRules, {
    approved,
    shown,
  });
}

/** Hold one recorded decision that enables some kinds of text for one destination. */
export type FeedbackRoute<P> = RouteTarget & {
  /** List the enabled kinds. A decision about one kind says nothing about another. */
  readonly kinds: readonly FeedbackKind[];

  /** Supply the wire format of the installation. */
  readonly provider: P;
};

/**
 * Find the provider that a recorded decision enables for one write.
 * @param routes Recorded decisions. Without one every publication is disabled.
 * @param kind Kind of the text.
 * @param projectId Project of the write.
 * @param saved Destination of the write.
 * @returns The provider of the first matching decision, or nothing without one.
 */
export function routeFor<P>(
  routes: readonly FeedbackRoute<P>[],
  kind: FeedbackKind,
  projectId: string,
  saved: RepositoryBinding,
):
  /** The write is enabled with this provider. */
  | P
  /** No decision covers the write. */
  | undefined {
  /** Accept a decision that names this kind and exactly this destination. */
  function enablesWrite(route: FeedbackRoute<P>) {
    return route.kinds.includes(kind) && coversTarget(route, projectId, saved);
  }

  return routes.find(enablesWrite)?.provider;
}

/**
 * Recognize a comment that Tessera wrote. An event that carries such a comment never asks for a
 * publication, so that Tessera cannot answer itself. Nothing receives events before G-18, which has
 * to call this function.
 * @param comment Untrusted author and text of the comment.
 * @param principalId Account that the writes are limited to.
 * @returns Whether our account wrote the comment and a marker ends it. A copied marker of another
 * account does not count.
 */
export function isOwnEcho(
  comment: Pick<
    ShownComment,
    /** Supply the account that wrote the comment. */
    | "authorId"
    /** Supply the complete body. */
    | "text"
  >,
  principalId: string,
): boolean {
  return comment.authorId === principalId && splitMarker(comment.text).marker !== null;
}
