import { Result } from "effect";
import { describe, expect, test } from "vitest";
import type {
  DiffRevision,
  FeedbackKind,
  FeedbackReason,
  LinePosition,
  UpdateKind,
} from "../core/host-feedback.ts";
import { decodeRepositoryBinding } from "../core/repository.ts";
import {
  changeRefusal,
  diffLines,
  isOwnEcho,
  issueRefusal,
  linkRefusal,
  renderFeedback,
  resolvePosition,
  routeFor,
  textRefusal,
  type ChangedFile,
  type DiffLine,
  type FeedbackHeader,
  type FeedbackRoute,
  type ResolvedLine,
  type Selected,
  type SelectedChange,
  type ShownChange,
  type ShownIssue,
} from "./host-feedback.ts";
import { markBody } from "./review-request.ts";

const headCommit = "a".repeat(40);

const baseCommit = "b".repeat(40);

const movedCommit = "c".repeat(40);

/** The decision returns exactly this value. */
function expectValue(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Pair a refused text with the nearest accepted one. */
type TextCase = {
  /** Name the cause in the case title. */
  readonly name: string;

  /** Name the expected reason. */
  readonly reason: FeedbackReason;

  /** Supply the text with the one cause. */
  readonly refused: string;

  /** Supply the text without that cause. */
  readonly accepted: string;
};

/** Pair a text at a documented limit of the path search with its neighbour inside the limit. */
type LimitCase = {
  /** Name the limit in the case title. */
  readonly name: string;

  /** Supply the text that reaches the limit. */
  readonly text: string;

  /** Name the result at the limit. */
  readonly reason:
    /** The text is refused for this reason. */
    | FeedbackReason
    /** The text passes. */
    | undefined;

  /** Supply the neighbouring text. */
  readonly control: string;

  /** Name the result of the neighbour. */
  readonly controlReason:
    /** The neighbour is refused for this reason. */
    | FeedbackReason
    /** The neighbour passes. */
    | undefined;
};

/** Build one row of the text table. */
function textCase(
  name: string,
  reason: FeedbackReason,
  refused: string,
  accepted: string,
): TextCase {
  return {
    name,
    reason,
    refused,
    accepted,
  };
}

// Every credential form is joined from parts, so that none stands complete in this file.
const hostToken = ["ghp", "_", "a1".repeat(18)].join("");

const bearerHeader = ["Authorization", ": ", "Bearer ", "x1".repeat(12)].join("");

const userAddress = ["https://", "user", ":", "pass", "@host/"].join("");

const assignedPassword = ["pass", "word", "=", "hunter2"].join("");

const keyBlock = [
  ["-----BEGIN ", "PRIVATE KEY-----"].join(""),
  "abc",
  ["-----END ", "PRIVATE KEY-----"].join(""),
].join("\n");

const digest = "0123456789abcdef".repeat(4);

/**
 * Size a text that is long enough to expose backtracking and stays below the limit of 32,000 units,
 * so that its length does not end the judgment before the search.
 */
const longTextLength = 31_000;

/** Repeat one part as often as it fits into the long text length. */
function longRun(part: string) {
  return part.repeat(Math.floor(longTextLength / part.length));
}

/** Join the lines of one text. */
function textOf(...lines: readonly string[]) {
  return lines.join("\n");
}

describe(
  "textRefusal",
  /** Judge the content of an approved text. */ function describeTextRefusal() {
    test.each<TextCase>([
      textCase("an empty text", "blank", "", "x"),
      textCase("spaces and line breaks", "blank", " \n\n ", " x\n"),
      textCase("32,001 units", "length", "t".repeat(32_001), "t".repeat(32_000)),
      textCase("NUL", "hidden", "a\u0000b", "a\tb"),
      textCase("ESC", "hidden", "a\u001bb", "a\nb"),
      textCase("CR", "hidden", "a\r\nb", "a\nb"),
      textCase("DEL", "hidden", "a\u007fb", "ab"),
      textCase("a zero-width space", "hidden", "a\u200bb", "ab"),
      textCase("a right-to-left override", "hidden", "a\u202eb", "\u043f\u0440\u0438"),
      textCase("a soft hyphen", "hidden", "a\u00adb", "a-b"),
      textCase("a line separator", "hidden", "a\u2028b", "a\nb"),
      textCase("a private-use character", "hidden", "a\ue000b", "a\u00e9b"),
      textCase("a lone surrogate", "hidden", "a\ud800b", "a\ud83d\ude80b"),
      textCase("a Hangul filler", "hidden", "a\u3164b", "a b"),
      textCase("a host token", "secret", `use ${hostToken}`, "use the ghp_ prefix"),
      textCase("an authorization header", "secret", bearerHeader, "the Authorization header"),
      textCase("an address with a password", "secret", userAddress, "https://host/"),
      textCase("an assigned password", "secret", assignedPassword, "the password is elsewhere"),
      textCase("a private key", "secret", keyBlock, "keep the private key out"),
      textCase("a relative /home/ cut apart", "path", "docs /home/a.md", "docs/home/a.md"),
      textCase("a relative /tmp/ cut apart", "path", "src /tmp/x", "src/tmp/x"),
      textCase("a relative /private/ cut apart", "path", "a /private/b", "a/private/b"),
      textCase("a drive", "path", "C:\\ drive", "C: drive"),
      textCase("a home directory", "path", "~/5 minutes", "~5 minutes"),
      textCase("a file address", "path", "file: x", "profile: x"),
      textCase("a share", "path", String.raw`"\\n\x"`, String.raw`"\\n"`),
      textCase("a home below /var", "path", "see /var/home/ada/x", "see docs/home/a.md"),
      textCase("a Windows home in WSL", "path", "see /mnt/c/Users/ada", "see src/lib/Users/a.ts"),
      textCase(
        "a home on the data volume",
        "path",
        "see /System/Volumes/Data/Users/ada",
        "https://github.com/o/r/blob/main/home/a.md",
      ),
      textCase(
        "a home behind a colon",
        "path",
        "cwd:/mnt/c/Users/ada/x",
        "https://git.example.test/x/home/a",
      ),
      textCase(
        "a deep home behind a colon",
        "path",
        "root:/srv/data/home/ada",
        "https://git.example.test:8443/x/home/a",
      ),
      textCase(
        "a volume name with a space",
        "path",
        "see /Volumes/My Disk/Users/ada",
        "see /Volumes/My Disk/notes.txt",
      ),
      textCase(
        "a volume name behind a colon",
        "path",
        "cwd:/Volumes/My Disk/Users/ada",
        "cwd:/Volumes/My Disk/notes.txt",
      ),
      textCase(
        "a mount name with a space",
        "path",
        "see /mnt/My Disk/Users/ada",
        "see /mnt/My Disk/notes.txt",
      ),
      textCase(
        "a medium name with a space",
        "path",
        "see /media/ada/My Disk/home/ada",
        "see /media/ada/My Disk/notes.txt",
      ),
      textCase(
        "a run medium name with a space",
        "path",
        "see /run/media/ada/My Disk/home/ada",
        "see /run/media/ada/My Disk/notes.txt",
      ),
      textCase(
        "a volume name of four words",
        "path",
        "see /Volumes/My Old Backup Disk/Users/ada/x",
        "see /Volumes/My Old Backup Disk/notes.txt",
      ),
      textCase(
        "a file address of a Windows home",
        "path",
        "file:///mnt/c/Users/ada/x",
        "https://git.example.test/x/home/a",
      ),
      textCase("an artifact reference", "artifact", "artifact:RUN-1/x", "artifacts are ready"),
      textCase("a digest beside 63 digits", "artifact", digest, digest.slice(1)),
      textCase("a digest beside 65 digits", "artifact", `sha ${digest}`, `sha ${digest}0`),
      textCase("an upper-case digest", "artifact", digest.toUpperCase(), headCommit),
      textCase("a comment opening", "markup", "a <!-- b", "a <!- x"),
      textCase("a comment opening beside a tag", "markup", "<b><!--", "<b>"),
      textCase("a command", "command", "/close", "// note"),
      textCase("an indented command", "command", "  /merge now", "a /close b"),
      textCase("a command on a later line", "command", "text\n/label ~x", "text\n/ 2"),
      textCase("a command before a path", "command", "/src close", "src/close"),
    ])(
      "refuses $name as $reason and accepts its neighbour",
      /** Only the one cause decides between the reason and no reason. */
      function refuseText({ reason, refused, accepted }) {
        expectValue([textRefusal(refused), textRefusal(accepted)], [reason, undefined]);
      },
    );

    // The row "a medium name with a space" above is the control, which refuses a home on a medium.
    test.each<[string, string]>([
      ["words", "see /media/logo.png is served from src/home/index.ts"],
      ["a comma", "see /media/logo.png, then docs/home/index.md"],
    ])(
      "accepts a media file and a relative home folder parted by %s",
      /** A volume name ends before a sentence or a comma. */
      function acceptMediaFile(_name, text) {
        expectValue(textRefusal(text), undefined);
      },
    );

    test.each<LimitCase>([
      {
        name: "a home behind a volume name of five words passes",
        text: "see /Volumes/My Very Old Backup Disk/Users/ada",
        reason: undefined,
        control: "see /Volumes/My Old Backup Disk/Users/ada",
        controlReason: "path",
      },
      {
        name: "a home behind a volume name with a comma passes",
        text: "see /Volumes/Disk, backup/Users/ada",
        reason: undefined,
        control: "see /Volumes/Disk backup/Users/ada",
        controlReason: "path",
      },
      {
        name: "a media file four words before a relative home folder is refused",
        text: "see /media/logo.svg is in docs/home/a.md",
        reason: "path",
        control: "see /media/logo.svg is kept in docs/home/a.md",
        controlReason: undefined,
      },
    ])(
      "keeps the documented limit that $name",
      /** The control differs in the one trait that reaches the limit. */
      function keepLimit({ text, reason, control, controlReason }) {
        const observed = [textRefusal(text), textRefusal(control)];

        expectValue(observed, [reason, controlReason]);
      },
    );

    test.each<[string, string]>([
      ["/Users/", "/Users/ann/a.txt"],
      ["/home/", "/home/ann/a"],
      ["/root/", "/root/a"],
      ["/private/", "/private/a"],
      ["/var/folders", "/var/folders/ab"],
      ["/tmp/", "/tmp/a"],
      ["~/", "~/a"],
      ["file:", "file:notes.txt"],
      ["a drive", String.raw`C:\work`],
      ["a share", String.raw`\\server\share`],
    ])(
      "refuses %s at the start and behind a space, a parenthesis and a backtick",
      /** None of these characters belongs to a longer relative path. */
      function refusePrivatePath(_name, path) {
        expectValue(
          [
            textRefusal(path),
            textRefusal(`see ${path}`),
            textRefusal(`see (${path})`),
            textRefusal(`see \`${path}\``),
          ],
          ["path", "path", "path", "path"],
        );
      },
    );

    test.each<[string, string]>([
      ["volume names", `see ${longRun("/Volumes/a ")}`],
      ["mount names behind colons", `see ${longRun(":/mnt/a ")}`],
      ["one name of many words", `see ${longRun("/run/media/a b c d e f ")}`],
      ["letters behind one place of volumes", `see /Volumes/${longRun("x")}`],
      ["words behind one place of volumes", `see /Volumes/${longRun("word ")}`],
    ])(
      "judges a long text of %s without backtracking",
      /** A search that backtracks heavily exceeds the time limit of the case. */
      function judgeLongText(_name, text) {
        const refusal = textRefusal(text);

        expectValue(refusal, undefined);
      },
    );

    test(
      "report a credential that a zero-width space splits as hidden",
      /** The hidden character comes first, because it would keep the credential unrecognized. */
      function refuseSplitCredential() {
        const split = `${hostToken.slice(0, 20)}\u200b${hostToken.slice(20)}`;

        expectValue([textRefusal(split), textRefusal(hostToken)], ["hidden", "secret"]);
      },
    );

    test(
      "report the causes in their fixed order",
      /** One text with every cause is repaired from the front, one cause at a time. */
      function orderTextCauses() {
        const command = "/close";

        const markup = textOf("a <!-- b", command);

        const artifact = textOf("artifact:RUN-1/x", markup);

        const path = textOf("see /tmp/a", artifact);

        const secret = textOf(assignedPassword, path);

        const hidden = textOf("a\u0000b", secret);

        const long = textOf(hidden, "p".repeat(32_000));

        expectValue(
          [
            textRefusal(" ".repeat(32_001)),
            textRefusal(long),
            textRefusal(hidden),
            textRefusal(secret),
            textRefusal(path),
            textRefusal(artifact),
            textRefusal(markup),
            textRefusal(command),
            textRefusal("done"),
          ],
          [
            "blank",
            "length",
            "hidden",
            "secret",
            "path",
            "artifact",
            "markup",
            "command",
            undefined,
          ],
        );
      },
    );
  },
);

const webAddress = "https://git.example.test/owner/widgets";

describe(
  "linkRefusal",
  /** Permit addresses of the destination only. */ function describeLinkRefusal() {
    test.each<[string, string]>([
      ["another host", "https://other.example.test/owner/widgets"],
      ["another port", "https://git.example.test:8443/owner/widgets"],
      ["http for the https address", "http://git.example.test/owner/widgets"],
      ["a sibling path", "https://git.example.test/owner/widgets-private/x"],
      ["another repository", "https://git.example.test/owner/other"],
      ["a parent segment", "https://git.example.test/owner/widgets/../other/x"],
      ["an encoded parent segment", "https://git.example.test/owner/widgets/%2e%2e/other"],
      ["a host that only starts with ours", "https://git.example.test.evil.test/owner/widgets"],
      ["a user", "https://ann@git.example.test/owner/widgets"],
      ["another scheme", "ftp://git.example.test/owner/widgets"],
      ["a www address", "www.example.test"],
      ["a mail address", "mailto:a@example.test"],
      ["an address that cannot be parsed", "https://git.example.test:99999/owner/widgets"],
      ["a refused address behind a permitted one", `${webAddress} https://other.example.test/x`],
    ])(
      "refuses %s",
      /** The destination itself is accepted beside it. */
      function refuseLink(_name, text) {
        expectValue(
          [linkRefusal(`see ${text}`, webAddress), linkRefusal(`see ${webAddress}`, webAddress)],
          ["link", undefined],
        );
      },
    );

    test.each<[string, string]>([
      ["the address itself", webAddress],
      ["a trailing slash", `${webAddress}/`],
      ["a page below it", `${webAddress}/pull/7`],
      ["a query and a fragment", `${webAddress}/blob/main/a.ts?plain=1#L2`],
      ["parentheses", `(${webAddress})`],
      ["a period behind it", `see ${webAddress}.`],
      ["a comma behind it", `see ${webAddress}, then`],
      ["no address", "no address here"],
    ])(
      "accepts %s",
      /** Punctuation behind an address belongs to the text. */
      function acceptLink(_name, text) {
        expectValue(linkRefusal(text, webAddress), undefined);
      },
    );
  },
);

/** Build the header of an issue update. */
function updateHeader(update: UpdateKind, revision: string | null): FeedbackHeader {
  return {
    kind: "issue.update",
    update,
    runId: "RUN-1",
    revision,
  };
}

/** Build the header of a comment or a finding on a change. */
function changeHeader(kind: "change.comment" | "change.finding"): FeedbackHeader {
  return {
    kind,
    update: null,
    runId: "RUN-1",
    revision: headCommit,
  };
}

/** Name one header with the line that Tessera writes for it. */
type HeaderCase = {
  /** Name the header in the case title. */
  readonly name: string;

  /** Supply the header. */
  readonly header: FeedbackHeader;

  /** Supply the complete first line. */
  readonly line: string;
};

/** Write the expected body from its parts. */
function bodyOf(line: string, fence: string, text: string) {
  return `${line}\n\n${fence}text\n${text}\n${fence}`;
}

describe(
  "renderFeedback",
  /** Frame the approved text. */ function describeRenderFeedback() {
    test.each<HeaderCase>([
      {
        name: "an update with a revision",
        header: updateHeader("progress", headCommit),
        line: `Tessera progress · run \`RUN-1\` · revision \`${headCommit}\``,
      },
      {
        name: "an update without a revision",
        header: updateHeader("blocker", null),
        line: "Tessera blocker · run `RUN-1`",
      },
      {
        name: "a result",
        header: updateHeader("result", null),
        line: "Tessera result · run `RUN-1`",
      },
      {
        name: "a change comment",
        header: changeHeader("change.comment"),
        line: `Tessera comment · run \`RUN-1\` · revision \`${headCommit}\``,
      },
      {
        name: "a finding",
        header: changeHeader("change.finding"),
        line: `Tessera finding · run \`RUN-1\` · revision \`${headCommit}\``,
      },
    ])(
      "writes the complete body of $name",
      /** One line of Tessera stands before the fenced text. */
      function renderHeader({ header, line }) {
        const text = "All checks pass.";

        expectValue(renderFeedback(header, text), bodyOf(line, "```", text));
      },
    );

    test.each<[string, string, string]>([
      ["one backtick", "a ` b", "```"],
      ["three backticks", "a\n```\nb", "````"],
      ["five backticks", "a ````` b `` c", "``````"],
      ["mentions, references, HTML and pictures", "@name #1 <img src=x> ![x](y)", "```"],
      ["a line break at the end", "ends\n", "```"],
    ])(
      "keeps a text with %s byte for byte",
      /** The fence is longer than every run of backticks in the text. */
      function fenceText(_name, text, fence) {
        expectValue(
          renderFeedback(updateHeader("result", null), text),
          bodyOf("Tessera result · run `RUN-1`", fence, text),
        );
      },
    );
  },
);

/** Name one line of a patch by its numbers on both sides. */
function diffLine(
  oldLine:
    /** The line has this number before the change. */
    | number
    /** The line was added. */
    | null,
  newLine:
    /** The line has this number after the change. */
    | number
    /** The line was removed. */
    | null,
): DiffLine {
  return {
    old: oldLine,
    new: newLine,
  };
}

/** Name a well formed patch with the lines that it shows. */
type PatchCase = {
  /** Name the patch in the case title. */
  readonly name: string;

  /** Supply the patch. */
  readonly patch: string;

  /** List the expected lines in the order of the patch. */
  readonly lines: readonly DiffLine[];
};

/** Name a broken patch beside the nearest well formed one. */
type BrokenCase = {
  /** Name the fault in the case title. */
  readonly name: string;

  /** Supply the patch with the fault. */
  readonly refused: string;

  /** Supply the patch without it. */
  readonly accepted: string;
};

describe(
  "diffLines",
  /** Map a patch to its lines. */ function describeDiffLines() {
    test.each<PatchCase>([
      {
        name: "context, removed and added lines",
        patch: textOf("@@ -3,3 +5,3 @@ function x()", " a", "-b", "+c", " d"),
        lines: [diffLine(3, 5), diffLine(4, null), diffLine(null, 6), diffLine(5, 7)],
      },
      {
        name: "two hunks",
        patch: textOf("@@ -1,2 +1,3 @@", " a", "+b", " c", "@@ -10,2 +11 @@", " d", "-e"),
        lines: [
          diffLine(1, 1),
          diffLine(null, 2),
          diffLine(2, 3),
          diffLine(10, 11),
          diffLine(11, null),
        ],
      },
      {
        name: "a header without counts",
        patch: textOf("@@ -1 +1 @@", "-a", "+b"),
        lines: [diffLine(1, null), diffLine(null, 1)],
      },
      {
        name: "a new file",
        patch: textOf("@@ -0,0 +1,2 @@", "+a", "+b"),
        lines: [diffLine(null, 1), diffLine(null, 2)],
      },
      {
        name: "no line break at the end of a file",
        patch: textOf(
          "@@ -1 +1 @@",
          "-a",
          "\\ No newline at end of file",
          "+b",
          "\\ No newline at end of file",
        ),
        lines: [diffLine(1, null), diffLine(null, 1)],
      },
      {
        name: "content that looks like a header",
        patch: textOf("@@ -1,2 +1,2 @@", " @@ -9 +9 @@", "---- x", "+@@ y"),
        lines: [diffLine(1, 1), diffLine(2, null), diffLine(null, 2)],
      },
      {
        name: "a line break behind the last line, as GitLab writes it",
        patch: textOf("@@ -1 +1 @@", "-a", "+b", ""),
        lines: [diffLine(1, null), diffLine(null, 1)],
      },
    ])(
      "maps a patch with $name",
      /** Each line has a number on every side that shows it. */
      function mapPatch({ patch, lines }) {
        expectValue(diffLines(patch), lines);
      },
    );

    test.each<BrokenCase>([
      {
        name: "no content",
        refused: "",
        accepted: textOf("@@ -1 +1 @@", " a"),
      },
      {
        name: "no hunk",
        refused: textOf(" a"),
        accepted: textOf("@@ -1 +1 @@", " a"),
      },
      {
        name: "nothing but the note about a missing line break",
        refused: "\\ No newline at end of file",
        accepted: textOf("@@ -1 +1 @@", " a", "\\ No newline at end of file"),
      },
      {
        name: "a line with another first character",
        refused: textOf("@@ -1 +1 @@", "*a"),
        accepted: textOf("@@ -1 +1 @@", " a"),
      },
      {
        name: "one line too few",
        refused: textOf("@@ -1,2 +1,2 @@", " a"),
        accepted: textOf("@@ -1,2 +1,2 @@", " a", " b"),
      },
      {
        name: "one line too many",
        refused: textOf("@@ -1 +1 @@", " a", " b"),
        accepted: textOf("@@ -1 +1 @@", " a"),
      },
      {
        name: "two line breaks behind the last line",
        refused: textOf("@@ -1 +1 @@", " a", "", ""),
        accepted: textOf("@@ -1 +1 @@", " a", ""),
      },
      {
        name: "a header with letters",
        refused: textOf("@@ -a +1 @@", " a"),
        accepted: textOf("@@ -1 +1 @@", " a"),
      },
    ])(
      "returns nothing for a patch with $name",
      /** The neighbour is mapped, and the one fault leaves no map. */
      function refusePatch({ refused, accepted }) {
        expectValue([diffLines(refused), diffLines(accepted) === undefined], [undefined, false]);
      },
    );
  },
);

/** Build a file of a change with some fields replaced. */
function fileFor(changes: Partial<ChangedFile> = {}): ChangedFile {
  return {
    path: "src/a.ts",
    previousPath: "src/a.ts",
    patch: textOf("@@ -3,3 +5,3 @@", " a", "-b", "+c", " d"),
    ...changes,
  };
}

/** Name one line on one side of the file. */
function positionOf(side: LinePosition["side"], line: number): LinePosition {
  return {
    path: "src/a.ts",
    side,
    line,
  };
}

/** Build the resolved line of the file. */
function resolvedOf({ old, new: newLine }: DiffLine, previousPath = "src/a.ts"): ResolvedLine {
  return {
    path: "src/a.ts",
    previousPath,
    old,
    new: newLine,
  };
}

/** Name a position that resolves to a line. */
type ResolvedCase = {
  /** Name the line in the case title. */
  readonly name: string;

  /** Supply the requested position. */
  readonly position: LinePosition;

  /** Supply both numbers of the line. */
  readonly line: DiffLine;
};

/** Name a position that cannot be resolved. */
type UnresolvedCase = {
  /** Name the cause in the case title. */
  readonly name: string;

  /** Name the expected reason. */
  readonly reason: FeedbackReason;

  /** Supply the requested position. */
  readonly position: LinePosition;

  /** Supply the file, or nothing if the change does not contain it. */
  readonly file: ChangedFile | null;
};

describe(
  "resolvePosition",
  /** Find one line of a change. */ function describeResolvePosition() {
    test.each<ResolvedCase>([
      {
        name: "an added line",
        position: positionOf("new", 6),
        line: diffLine(null, 6),
      },
      {
        name: "a removed line",
        position: positionOf("old", 4),
        line: diffLine(4, null),
      },
      {
        name: "a context line on the new side",
        position: positionOf("new", 5),
        line: diffLine(3, 5),
      },
    ])(
      "resolves $name",
      /** A context line has both numbers. */
      function resolveLine({ position, line }) {
        expectValue(resolvePosition(position, fileFor()), Result.succeed(resolvedOf(line)));
      },
    );

    test(
      "name a context line on the new side only",
      /** A comment of GitLab does not say which of the two numbers was meant. */
      function refuseOldContextLine() {
        expectValue(
          [
            resolvePosition(positionOf("old", 3), fileFor()),
            resolvePosition(positionOf("new", 5), fileFor()),
          ],
          [Result.fail("position"), Result.succeed(resolvedOf(diffLine(3, 5)))],
        );
      },
    );

    test(
      "keep the previous path of a renamed file",
      /** GitLab needs both paths. */
      function resolveRenamedFile() {
        const renamed = fileFor({
          previousPath: "src/old.ts",
        });

        expectValue(
          resolvePosition(positionOf("new", 6), renamed),
          Result.succeed(resolvedOf(diffLine(null, 6), "src/old.ts")),
        );
      },
    );

    test.each<UnresolvedCase>([
      {
        name: "a file outside the change",
        reason: "position",
        position: positionOf("new", 6),
        file: null,
      },
      {
        name: "a line outside every hunk",
        reason: "position",
        position: positionOf("new", 100),
        file: fileFor(),
      },
      {
        name: "an added line on the old side",
        reason: "position",
        position: positionOf("old", 6),
        file: fileFor(),
      },
      {
        name: "a file without a patch",
        reason: "precision",
        position: positionOf("new", 5),
        file: fileFor({
          patch: null,
        }),
      },
      {
        name: "a patch without a hunk",
        reason: "precision",
        position: positionOf("new", 5),
        file: fileFor({
          patch: "\\ No newline at end of file",
        }),
      },
      {
        name: "a cut patch",
        reason: "precision",
        position: positionOf("new", 5),
        file: fileFor({
          patch: textOf("@@ -3,3 +5,3 @@", " a"),
        }),
      },
    ])(
      "refuses $name as $reason",
      /** A line that cannot be proven is never guessed. */
      function refuseLine({ reason, position, file }) {
        expectValue(resolvePosition(position, file), Result.fail(reason));
      },
    );
  },
);

const selectedIssue: Selected = {
  id: "I_1",
  number: 7,
};

/** Build the open issue with some fields replaced. */
function issueFor(changes: Partial<ShownIssue> = {}): ShownIssue {
  return {
    id: "I_1",
    number: 7,
    url: "https://git.example.test/owner/widgets/issues/7",
    state: "open",
    locked: false,
    confidential: false,
    ...changes,
  };
}

describe(
  "issueRefusal",
  /** Judge an update against the shown issue. */ function describeIssueRefusal() {
    test.each<[string, FeedbackReason, ShownIssue | null]>([
      ["a number that belongs to a change", "changed", null],
      [
        "another object",
        "changed",
        issueFor({
          id: "I_2",
        }),
      ],
      [
        "a confidential issue",
        "confidential",
        issueFor({
          confidential: true,
        }),
      ],
      [
        "a locked issue",
        "locked",
        issueFor({
          locked: true,
        }),
      ],
    ])(
      "refuses %s as %s",
      /** The unchanged issue beside it is accepted. */
      function refuseIssue(_name, reason, shown) {
        expectValue(
          [issueRefusal(selectedIssue, shown), issueRefusal(selectedIssue, issueFor())],
          [reason, undefined],
        );
      },
    );

    test(
      "accept a closed issue",
      /** A result can follow the closing of its issue. */
      function acceptClosedIssue() {
        const closed = issueFor({
          state: "closed",
        });

        expectValue(issueRefusal(selectedIssue, closed), undefined);
      },
    );

    test(
      "report the causes in their fixed order",
      /** One issue with every cause is repaired from the front. */
      function orderIssueCauses() {
        const everyCause = issueFor({
          id: "I_2",
          confidential: true,
          locked: true,
        });

        const same: ShownIssue = {
          ...everyCause,
          id: "I_1",
        };

        const visible: ShownIssue = {
          ...same,
          confidential: false,
        };

        expectValue(
          [
            issueRefusal(selectedIssue, everyCause),
            issueRefusal(selectedIssue, same),
            issueRefusal(selectedIssue, visible),
          ],
          ["changed", "confidential", "locked"],
        );
      },
    );
  },
);

const approvedRevision: DiffRevision = {
  head: headCommit,
  base: baseCommit,
  start: baseCommit,
};

/** Build the approved change for one of the two kinds. */
function selectedFor(kind: "change.comment" | "change.finding"): SelectedChange {
  return {
    kind,
    id: "PR_1",
    number: 7,
    revision: approvedRevision,
  };
}

/** Build the open change with some fields replaced. */
function changeFor(changes: Partial<ShownChange> = {}): ShownChange {
  return {
    id: "PR_1",
    number: 7,
    url: "https://git.example.test/owner/widgets/pull/7",
    state: "open",
    locked: false,
    revision: approvedRevision,
    ...changes,
  };
}

/** Move some commits of the shown change. */
function revised(changes: Partial<DiffRevision>): Partial<ShownChange> {
  return {
    revision: {
      ...approvedRevision,
      ...changes,
    },
  };
}

/** Name one difference of the shown change from the approved one. */
type ShownCase = {
  /** Name the difference in the case title. */
  readonly name: string;

  /** Name the expected reason. */
  readonly reason: FeedbackReason;

  /** Supply the difference. */
  readonly changes: Partial<ShownChange>;
};

describe(
  "changeRefusal",
  /** Judge feedback against the shown change. */ function describeChangeRefusal() {
    test.each<ShownCase>([
      {
        name: "another object",
        reason: "changed",
        changes: {
          id: "PR_2",
        },
      },
      {
        name: "a merged change",
        reason: "closed",
        changes: {
          state: "merged",
        },
      },
      {
        name: "a closed change",
        reason: "closed",
        changes: {
          state: "closed",
        },
      },
      {
        name: "a locked change",
        reason: "locked",
        changes: {
          locked: true,
        },
      },
      {
        name: "another head",
        reason: "head-moved",
        changes: revised({
          head: movedCommit,
        }),
      },
    ])(
      "refuses $name as $reason for both kinds",
      /** The unchanged change is accepted. */
      function refuseChange({ reason, changes }) {
        const comment = selectedFor("change.comment");

        const finding = selectedFor("change.finding");

        expectValue(
          [
            changeRefusal(comment, changeFor(changes)),
            changeRefusal(finding, changeFor(changes)),
            changeRefusal(comment, changeFor()),
            changeRefusal(finding, changeFor()),
          ],
          [reason, reason, undefined, undefined],
        );
      },
    );

    test.each<[string, Partial<DiffRevision>]>([
      [
        "base",
        {
          base: movedCommit,
        },
      ],
      [
        "start",
        {
          start: movedCommit,
        },
      ],
    ])(
      "refuses another %s for a finding only",
      /** A general comment has no position that could move. */
      function refuseMovedBase(_name, moved) {
        const shown = changeFor(revised(moved));

        expectValue(
          [
            changeRefusal(selectedFor("change.finding"), shown),
            changeRefusal(selectedFor("change.comment"), shown),
          ],
          ["base-moved", undefined],
        );
      },
    );

    test(
      "report the causes in their fixed order",
      /** One change with every cause is repaired from the front. */
      function orderChangeCauses() {
        const finding = selectedFor("change.finding");

        const everyCause = changeFor({
          id: "PR_2",
          state: "merged",
          locked: true,
          ...revised({
            head: movedCommit,
            base: movedCommit,
          }),
        });

        const same: ShownChange = {
          ...everyCause,
          id: "PR_1",
        };

        const open: ShownChange = {
          ...same,
          state: "open",
        };

        const unlocked: ShownChange = {
          ...open,
          locked: false,
        };

        const sameHead = changeFor(
          revised({
            base: movedCommit,
          }),
        );

        expectValue(
          [
            changeRefusal(finding, everyCause),
            changeRefusal(finding, same),
            changeRefusal(finding, open),
            changeRefusal(finding, unlocked),
            changeRefusal(finding, sameHead),
          ],
          ["changed", "closed", "locked", "head-moved", "base-moved"],
        );
      },
    );
  },
);

const saved = Result.getOrThrow(
  decodeRepositoryBinding({
    version: 1,
    binding: {
      stage: "STAGE-publish",
      contract: {
        id: "repository-host",
        version: "1",
      },
      adapter: "forge",
      origin: {
        _tag: "stage",
        from: ["default.jsonc"],
      },
      required: [],
      optional: [],
      gaps: [],
      settings: "c".repeat(64),
    },
    projectId: "PROJECT-a",
    action: "repository.read",
    alias: "widgets",
    webOrigin: "https://git.example.test",
    apiRoot: "https://git.example.test/api/v4",
    apiVersion: "v4",
    release: "18.6.0",
    repositoryId: "101",
    principalId: "11",
  }),
);

/** Build the route of the saved repository with some fields replaced. */
function routeWith(changes: Partial<FeedbackRoute<string>> = {}): FeedbackRoute<string> {
  return {
    projectId: "PROJECT-a",
    adapter: "forge",
    apiRoot: "https://git.example.test/api/v4",
    repositoryId: "101",
    principalId: "11",
    kinds: ["issue.update", "change.comment", "change.finding"],
    provider: "matching",
    ...changes,
  };
}

describe(
  "routeFor",
  /** Select the enabled provider. */ function describeRouteFor() {
    test.each<FeedbackKind>(["issue.update", "change.comment", "change.finding"])(
      "gives the provider of the matching route for %s",
      /** A route for another repository before it is passed over. */
      function selectProvider(kind) {
        const other = routeWith({
          repositoryId: "999",
          provider: "other",
        });

        expectValue(routeFor([other, routeWith()], kind, "PROJECT-a", saved), "matching");
      },
    );

    test.each<[string, Partial<FeedbackRoute<string>>]>([
      [
        "project",
        {
          projectId: "PROJECT-b",
        },
      ],
      [
        "installation",
        {
          adapter: "other-forge",
        },
      ],
      [
        "API root",
        {
          apiRoot: "https://git.example.test/api/v5",
        },
      ],
      [
        "repository",
        {
          repositoryId: "999",
        },
      ],
      [
        "account",
        {
          principalId: "99",
        },
      ],
      [
        "list of kinds",
        {
          kinds: ["change.comment"],
        },
      ],
    ])(
      "gives nothing for a route with another %s",
      /** The one difference disables the route. */
      function refuseRoute(_name, changes) {
        expectValue(
          [
            routeFor([routeWith()], "issue.update", "PROJECT-a", saved),
            routeFor([routeWith(changes)], "issue.update", "PROJECT-a", saved),
          ],
          ["matching", undefined],
        );
      },
    );

    test(
      "give nothing to another project",
      /** Neither the route nor the saved repository belongs to it. */
      function refuseOtherProject() {
        expectValue(routeFor([routeWith()], "issue.update", "PROJECT-b", saved), undefined);
      },
    );

    test(
      "enable only the listed kinds",
      /** A decision about issues says nothing about changes. */
      function enableListedKinds() {
        const routes = [
          routeWith({
            kinds: ["issue.update"],
          }),
        ];

        expectValue(
          [
            routeFor(routes, "issue.update", "PROJECT-a", saved),
            routeFor(routes, "change.comment", "PROJECT-a", saved),
            routeFor(routes, "change.finding", "PROJECT-a", saved),
          ],
          ["matching", undefined, undefined],
        );
      },
    );

    test(
      "give nothing without a route",
      /** Publication is disabled by default. */
      function refuseEmptyList() {
        expectValue(routeFor([], "issue.update", "PROJECT-a", saved), undefined);
      },
    );
  },
);

const markedText = markBody("Progress.", "OP-1");

describe(
  "isOwnEcho",
  /** Recognize a comment that Tessera wrote. */ function describeIsOwnEcho() {
    test.each<[string, string | null, string, boolean]>([
      ["our account with a marker", "11", markedText, true],
      ["our account without a marker", "11", "Progress.", false],
      ["another account with a copied marker", "99", markedText, false],
      ["an unknown author with a marker", null, markedText, false],
    ])(
      "judges a comment of %s",
      /** Both the account and the marker are required. */
      function judgeEcho(_name, authorId, text, expected) {
        const comment = {
          authorId,
          text,
        };

        expectValue(isOwnEcho(comment, "11"), expected);
      },
    );
  },
);
