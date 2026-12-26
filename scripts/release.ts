import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  closeSync,
  constants,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { text as readText } from "node:stream/consumers";
import { Schema as S } from "effect";
import { jsonDigest, sha256 } from "../digest.ts";
import manifest from "../package.json" with { type: "json" };
import {
  decide,
  Decision,
  environmentTokens,
  findWithGit,
  git,
  hide,
  installedTool,
  isReleaseTag,
  listCommits,
  messageOf,
  oneLine,
  type Proposal,
  propose,
  type Release,
  resolveCommit,
  sourceEnvironment,
  text,
  tokenForm,
  versionOf,
} from "./release-version.ts";
import { accountTests, isComplete, type TestAccount, TestReport } from "./test-report.ts";

/** Settings that a caller may leave out. */
type Options = {
  /** Base address of the GitHub API, `https://api.github.com` by default. */
  api?: string;

  /** Directory for saved previews, outside the repository. The user's state directory by default. */
  state?: string;

  /** Command that replaces the installed release-it, placed before the flags. */
  tool?: readonly string[];

  /** Clock for the changelog date, the current time by default. */
  now?: Date;
};

/** The same settings with every default filled in. */
type Settings = Required<Options>;

/** The GitHub Release of the tag that the range starts from. */
type BaseRelease = {
  /** Title of the release, or its tag if GitHub has no title. */
  name: string;

  /** Address of the release page. */
  url: string;
};

/** A checkout that is ready for a decision, with the facts that the agent reviews. */
type Reviewable = {
  /** Whether the range has anything to release. */
  state:
    /** The range has commits, so the agent can decide on a version. */
    | "ready"
    /** HEAD is the last release. */
    | "no-release";

  /** Owner and name of the GitHub repository. */
  repository: string;

  /** The only branch that releases start from. */
  branch: "main";

  /** Full SHA of HEAD, equal to main at GitHub. */
  source: string;

  /** Release of the base tag, or null if the tag has none. */
  release: BaseRelease | null;

  /** Suggested version with its inputs. */
  proposal: Proposal;
};

/** An approved release that has not reached GitHub completely. */
type Unfinished = {
  /** Tells this result from a checkout that is ready. */
  state: "unfinished";

  /** Digest that completes the publication. */
  approval: string;

  /** Version of the unfinished release. */
  version: string;

  /** Tag of the unfinished release. */
  tag: string;

  /**
   * The saved preview, so that a person sees again what they confirm. Only `publish` compares it
   * with the approval.
   */
  preview: SavedPreview;
};

/** What `prepare` found. */
type Preparation =
  /** Nothing is in the way of a decision. */
  | Reviewable
  /** An earlier publication has to be completed first. */
  | Unfinished;

/** One commit of the range. */
type RangeCommit = {
  /** Full commit SHA. */
  commit: string;

  /** First paragraph of the message on one line. */
  subject: string;
};

/** Outcome of the full check inside the clone. */
type Checks = {
  /** Whether the release may be approved. */
  state:
    /** The check succeeded, its report is complete and the clone did not change. */
    | "passed"
    /** At least one of these conditions does not hold. */
    | "failed";

  /** Counts from the test report, or null without a readable report. */
  account: TestAccount | null;

  /** File with the complete output of the check. */
  log: string;
};

/** Who made the release commit and the tag, as the objects themselves say. */
const Authorship = S.Struct({
  /** Author of the commit as `Name <mail>`. Hidden characters appear as text. */
  author: S.String,

  /** Committer of the commit in the same form. */
  committer: S.String,

  /** Tagger of the annotated tag in the same form, or empty if the tag names nobody. */
  tagger: S.String,

  /** Whether the commit carries a signature. Nobody has verified it. */
  isCommitSigned: S.Boolean,

  /** Whether the tag carries a signature. Nobody has verified it. */
  isTagSigned: S.Boolean,
});

/** One decoded authorship. */
type Authorship = typeof Authorship.Type;

/** Complete messages of the release commit and the tag, which become public with them. */
const Messages = S.Struct({
  /**
   * Message of the commit, which a hook of the checkout can change. Line feeds stay, and every
   * other hidden character appears as text.
   */
  commit: S.String,

  /**
   * Message of the annotated tag in the same form. That of a signed tag ends with the signature. It
   * is not cut off, because a text behind a false signature line would otherwise stay unseen.
   */
  tag: S.String,
});

/** One decoded pair of messages. */
type Messages = typeof Messages.Type;

/** Everything that a person approves before the release. */
type Preview = {
  /** Owner and name of the GitHub repository. */
  repository: string;

  /** Branch that receives the release commit. */
  branch: "main";

  /** Full SHA that the release starts from. */
  source: string;

  /** Checked version decision. */
  decision: Release;

  /** Name of the new tag. */
  tag: string;

  /** Title of the GitHub Release, equal to the tag. */
  title: string;

  /** Full SHA of the release commit, the only child of the source. */
  commit: string;

  /** Full SHA of the annotated tag object. */
  tagObject: string;

  /** People and signatures of the commit and the tag. */
  authorship: Authorship;

  /** Complete messages of the commit and the tag. */
  messages: Messages;

  /** Exact text that the release commit adds to the changelog, apart from blank lines around it. */
  entry: string;

  /** Difference that the release commit makes in the changelog. */
  changelog: string;

  /** Exact text of the GitHub Release. */
  notes: string;

  /** Commits of the range that no change cites. Hidden characters of a subject appear as text. */
  uncited: RangeCommit[];

  /** Outcome of the check. */
  checks: Checks;

  /**
   * Whether the token may create the release. GitHub's `permissions.push` describes the account and
   * not the token, so no token can prove this before the publication.
   */
  writeAccess: "unproven";

  /** Digest that `publish` accepts, or null unless the check passed. */
  approval: string | null;
};

/** The part of a preview that is saved. A later command can use another token. */
type StoredPreview = Omit<Preview, "writeAccess">;

/** What `cancel` did. */
type Cancellation = {
  /** Whether a preview was dropped. */
  state:
    /** The saved preview and its approval are gone. */
    | "cancelled"
    /** No preview was waiting for publication. */
    | "nothing";
};

/** One line of the changelog entry. */
const Change = S.Struct({
  /** Section that lists the change. */
  kind: S.Literals([
    /** Callers have to adapt. */
    "breaking",
    /** Something new is available. */
    "added",
    /** Existing behavior differs without breaking callers. */
    "changed",
    /** Something is no longer available. */
    "removed",
    /** A defect is gone. */
    "fixed",
    /** A vulnerability is gone. */
    "security",
  ]),

  /** One line for users of the code. The rules for its content come later. */
  text,

  /** Full SHAs from the range. The lookup comes later. */
  commits: S.Array(text),
});

/** One decoded change. */
type Change = typeof Change.Type;

/** The file that the agent writes for a preview. */
const ReleaseRequest = S.Struct({
  /** Version decision about the prepared proposal. */
  decision: Decision,

  /** Lines of the changelog entry in reading order. */
  changes: S.NonEmptyArray(Change),
});

/** One decoded request. */
type ReleaseRequest = typeof ReleaseRequest.Type;

/** The part of a preview file that `publish` relies on. The digest covers the unread fields. */
const SavedPreview = S.Struct({
  /** Owner and name of the GitHub repository. */
  repository: text,

  /** Branch that receives the release commit. */
  branch: S.Literal("main"),

  /** Full SHA that the release starts from. */
  source: text,

  /** Version decision, compared only through the digest. */
  decision: S.Unknown,

  /** Name of the new tag. */
  tag: text,

  /** Title of the GitHub Release. */
  title: text,

  /** Full SHA of the release commit. */
  commit: text,

  /** Full SHA of the annotated tag object. */
  tagObject: text,

  /** People and signatures of the commit and the tag. */
  authorship: Authorship,

  /** Complete messages of the commit and the tag. */
  messages: Messages,

  /** Text that the release commit adds to the changelog. */
  entry: S.String,

  /** Difference in the changelog. */
  changelog: S.String,

  /** Text of the GitHub Release. */
  notes: S.String,

  /** Commits without a change, compared only through the digest. */
  uncited: S.Unknown,

  /** Outcome of the check. */
  checks: S.Struct({
    /** Whether the release may be approved. */
    state: S.Literals([
      /** The check allows an approval. */
      "passed",
      /** The check forbids an approval. */
      "failed",
    ]),

    /** Counts of the test report, compared only through the digest. */
    account: S.Unknown,

    /** File with the output of the check. The digest leaves it out. */
    log: S.String,
  }),

  /** Digest to compare with the approval, or null after a failed check. */
  approval: S.Unknown,
});

/** One decoded preview file. */
type SavedPreview = typeof SavedPreview.Type;

/** A release that GitHub shows exactly as approved. */
const Published = S.Struct({
  /** The only state of a result. */
  state: S.Literal("published"),

  /** Owner and name of the GitHub repository. */
  repository: text,

  /** Published version. */
  version: text,

  /** Name of the published tag. */
  tag: text,

  /** Full SHA of the release commit. */
  commit: text,

  /** Full SHA of the annotated tag object. */
  tagObject: text,

  /** Address of the release page. */
  url: text,

  /** Where main is, present only if it had later commits than the release. */
  notice: S.optionalKey(text),
});

/** One decoded result. */
type Published = typeof Published.Type;

/** The part of a repository answer that shows what the account of the token may do. */
const GitHubRepository = S.Struct({
  /** Permissions of the account, absent for an anonymous call. The token itself can have fewer. */
  permissions: S.optionalKey(
    S.Struct({
      /** Whether the account may push. */
      push: S.Boolean,
    }),
  ),
});

/** The part of an answer about one reference that a publication compares. */
const GitHubReference = S.Struct({
  /** Full name of the reference, such as `refs/heads/main`. */
  ref: S.String,

  /** Object that the reference points to. */
  object: S.Struct({
    /** Full SHA of a commit, or of the tag object for an annotated tag. */
    sha: text,
  }),
});

/** The part of a release answer that a publication compares. */
const GitHubRelease = S.Struct({
  /** Tag that the release belongs to. */
  tag_name: S.String,

  /** Title, or null if nobody set one. */
  name: S.NullOr(S.String),

  /** Release notes. Absent and null both mean that there are none. */
  body: S.optionalKey(S.NullOr(S.String)),

  /** True while only collaborators can see the release. */
  draft: S.Boolean,

  /** True for a release that is not ready for production. */
  prerelease: S.Boolean,

  /** Address of the release page. */
  html_url: S.String,
});

/** One decoded release. */
type GitHubRelease = typeof GitHubRelease.Type;

/** Reject misspelled fields instead of ignoring them. */
const decodeRequest = S.decodeUnknownSync(ReleaseRequest, {
  onExcessProperty: "error",
});

/** Reject added fields, because the digest would not cover them. */
const decodePreview = S.decodeUnknownSync(S.fromJsonString(SavedPreview), {
  onExcessProperty: "error",
});

const decodeResult = S.decodeUnknownSync(S.fromJsonString(Published));

const decodeReport = S.decodeUnknownSync(S.fromJsonString(TestReport));

const decodeRepository = S.decodeUnknownSync(GitHubRepository);

const decodeReference = S.decodeUnknownSync(GitHubReference);

const decodeReleases = S.decodeUnknownSync(S.Array(GitHubRelease));

const mainRef = "refs/heads/main";

const tagPrefix = "refs/tags/";

const changelogFile = "CHANGELOG.md";

/** Largest changelog in bytes that is compared. A larger one counts as different. */
const changelogLimit = 64 * 1024 * 1024;

/** Name under which the saved state keeps the old repository of a clone during its replacement. */
const replacedRepository = "replaced-repository";

/** Lines with which Git starts the signature at the end of a tag, one for each format. */
const signatureStarts: readonly string[] = [
  "-----BEGIN PGP SIGNATURE-----",
  "-----BEGIN PGP MESSAGE-----",
  "-----BEGIN SSH SIGNATURE-----",
  "-----BEGIN SIGNED MESSAGE-----",
];

/** Largest page that the GitHub API offers. */
const pageSize = 100;

/** Time in milliseconds after which a GitHub call counts as failed. */
const requestTimeout = 30_000;

/** Time in milliseconds after which a quick command counts as failed. */
const probeTimeout = 60_000;

/** GitHub addresses for HTTPS and SSH. A user name in an HTTPS address may be a token. */
const githubUrl =
  /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/u;

/** GitHub tokens and the first line of private keys. */
const secretForm = new RegExp(`${tokenForm.source}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----`, "u");

/**
 * Error with which release-it reports that GitHub refused the token. Another line does not count,
 * because the output can also hold the release notes, and these can mention the same status.
 */
const refusedCreation = /ERROR.*(?:Resource not accessible|\b403\b)/u;

/** Every character that some reader treats as the end of a line. */
const lineBreak = /[\n\v\f\r\u0085\p{Zl}\p{Zp}]/u;

/**
 * Characters that show nothing or change how the text around them reads: control and format
 * characters, the line separator, the paragraph separator and all others that no font shows. A
 * surrogate without its partner counts as well, because a file holds U+FFFD in its place. The emoji
 * selector stays allowed directly after an emoji, where it has a visible effect.
 */
const hiddenCharacter =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]|(?!\uFE0F)\p{Default_Ignorable_Code_Point}|(?<!\p{Extended_Pictographic})\uFE0F/u;

/** The same characters for a replacement. With the flag `g`, `test` would remember a position. */
const hiddenCharacters = new RegExp(hiddenCharacter, `${hiddenCharacter.flags}g`);

/**
 * Length in UTF-16 units from which on release-it cuts the body of a GitHub Release. A cut body
 * would never equal the approved notes.
 */
const notesLimit = 124_000;

/** One section of the changelog entry. */
type Section = {
  /** Kind of the listed changes. */
  kind: Change["kind"];

  /** Heading without the marker. */
  title: string;
};

/** All sections in the order in which readers see them. */
const sections: readonly Section[] = [
  {
    kind: "breaking",
    title: "Breaking changes",
  },
  {
    kind: "added",
    title: "Added",
  },
  {
    kind: "changed",
    title: "Changed",
  },
  {
    kind: "removed",
    title: "Removed",
  },
  {
    kind: "fixed",
    title: "Fixed",
  },
  {
    kind: "security",
    title: "Security",
  },
];

/**
 * Delete a file or a directory with everything in it.
 * @param path Path that may be missing.
 * @returns Nothing.
 */
function discard(path: string) {
  rmSync(path, {
    recursive: true,
    force: true,
  });
}

/**
 * Write a file that only its owner can read.
 * @param path File to create or replace.
 * @param content Complete text of the file.
 * @returns Nothing.
 */
function writePrivate(path: string, content: string) {
  writeFileSync(path, content, {
    mode: 0o600,
  });
}

/**
 * Replace a file in one step, so that a crash leaves either the old or the new content.
 * @param path File to create or replace.
 * @param content Complete text of the file.
 * @returns Nothing.
 */
function writeAtomically(path: string, content: string) {
  const draft = `${path}.new`;

  writePrivate(draft, content);

  renameSync(draft, path);
}

/** Flags that replace the content of an existing file. Windows has no flag that refuses a link. */
const overwriteFlags = constants.O_WRONLY | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);

/**
 * Replace the content of an existing file without following a symbolic link in its place.
 * @param path File to replace. A missing file throws, and so does a link except on Windows.
 * @param content Complete new content.
 * @returns Nothing.
 */
function overwriteFile(path: string, content: Uint8Array) {
  const file = openSync(path, overwriteFlags);

  try {
    writeFileSync(file, content);
  } finally {
    closeSync(file);
  }
}

/**
 * Recognize a system error by its code.
 * @param error Anything that a `throw` can carry.
 * @param code Code such as `EEXIST`.
 * @returns Whether the error has exactly this code.
 */
function hasCode(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code;
}

/** Outcome of a finished process. */
type Finished = {
  /** Exit status, or null if the process did not start or was killed. */
  status: number | null;

  /** Complete standard output. */
  stdout: string;

  /** Complete standard error, or the reason why the process did not start. */
  stderr: string;
};

/** Where and how a process runs. */
type Place = {
  /** Working directory. */
  cwd: string;

  /** Complete environment. */
  env: NodeJS.ProcessEnv;

  /** Milliseconds after which the process is stopped. Absent means no limit. */
  timeout?: number;
};

/** Describe an environment without GitHub tokens in which Git never waits for a password. */
function childEnvironment(): NodeJS.ProcessEnv {
  return {
    ...sourceEnvironment(),
    GIT_TERMINAL_PROMPT: "0",
  };
}

/** Describe an environment in which Git reads the settings of the repository alone. */
function isolatedEnvironment(): NodeJS.ProcessEnv {
  return {
    ...childEnvironment(),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "0",
    // Git hands on the settings of `git -c` in this variable, and they would outrank all others.
    GIT_CONFIG_PARAMETERS: undefined,
    // Without a name for the reflog, Git looks up the host name, which can take seconds.
    GIT_COMMITTER_NAME: "Tessera release",
    GIT_COMMITTER_EMAIL: "release@tessera.invalid",
  };
}

/** Describe a short call that needs no token. */
function probeIn(cwd: string): Place {
  return {
    cwd,
    env: childEnvironment(),
    timeout: probeTimeout,
  };
}

/** Start a process and collect its output. A process that cannot start rejects. */
async function collect(command: readonly string[], place: Place): Promise<Finished> {
  const [program = "", ...args] = command;

  const child = spawn(program, args, {
    ...place,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const [[status], stdout, stderr] = await Promise.all([
    once(child, "close"),
    readText(child.stdout),
    readText(child.stderr),
  ]);

  return {
    status,
    stdout,
    stderr,
  };
}

/** Run a command without a shell and leave the judgement of its status to the caller. */
async function run(command: readonly string[], place: Place): Promise<Finished> {
  try {
    return await collect(command, place);
  } catch (error) {
    return {
      status: null,
      stdout: "",
      stderr: messageOf(error),
    };
  }
}

/** Run a long command and send its output straight to a file. */
async function runLogged(command: readonly string[], place: Place, log: string) {
  const [program = "", ...args] = command;

  const output = openSync(log, "w", 0o600);

  try {
    const child = spawn(program, args, {
      ...place,
      stdio: ["ignore", output, output],
    });

    const [status] = await once(child, "close");

    return status === 0;
  } finally {
    closeSync(output);
  }
}

/**
 * Hide a token in the output of a process. A hook or an install script can find the token by itself
 * and print it. `oneLine` does not recognize a token of an unknown form that only `gh auth token`
 * gives. This has to come before it, because a shortened token no longer matches.
 */
function withoutToken({ status, stdout, stderr }: Finished, token: string): Finished {
  return {
    status,
    stdout: hide(stdout, token),
    stderr: hide(stderr, token),
  };
}

/** Explain on one line why a process failed. */
function reasonOf({ status, stdout, stderr }: Finished) {
  // Personal URL rewrites can put credentials into an address that Git then prints.
  const output = `${stderr} ${stdout}`.replace(/\/\/[^\s/@]+@/gu, "//");

  return oneLine(output) || `ended with status ${status}`;
}

/** Stop with a reason unless the process succeeded, and return its output. */
function requireSuccess(result: Finished, problem: string) {
  const isSuccess = result.status === 0;
  if (!isSuccess) {
    throw Error(`${problem}: ${reasonOf(result)}`);
  }

  return result.stdout;
}

/** Paths inside one saved preview. The check and the hooks can write to all of them. */
type Files = {
  /** Clone that holds the release commit and the tag. */
  repository: string;

  /** Exact bytes of the release notes. */
  notes: string;

  /** The preview as it was shown. */
  preview: string;

  /** Output of the check. */
  log: string;

  /** Test report of the check. */
  report: string;

  /** Marker that exists from the first publication attempt on. It holds the approval. */
  approved: string;

  /** Result of the publication. It counts only once the clone is gone. */
  result: string;
};

/** Name the files of a saved preview. */
function filesOf(directory: string): Files {
  return {
    repository: join(directory, "repository"),
    notes: join(directory, "notes.md"),
    preview: join(directory, "preview.json"),
    log: join(directory, "check.log"),
    report: join(directory, "report.json"),
    approved: join(directory, "approved"),
    result: join(directory, "result.json"),
  };
}

/** Saved state of one repository, held under a lock. */
type Store = {
  /** Top directory of the user's checkout. */
  root: string;

  /** Directory that holds everything about this repository. */
  directory: string;

  /** Directory of the only saved preview, which may be missing. */
  current: string;

  /** Settings of this call. */
  settings: Settings;
};

/** Find the user's state directory. A relative setting is invalid and counts as missing. */
function defaultState() {
  const configured = process.env.XDG_STATE_HOME ?? "";

  const base = isAbsolute(configured) ? configured : join(homedir(), ".local", "state");

  return join(base, "tessera", "releases");
}

/** Fill in the defaults. */
function settingsOf(options: Options): Settings {
  return {
    api: options.api ?? "https://api.github.com",
    state: options.state ?? defaultState(),
    tool: options.tool ?? installedTool,
    now: options.now ?? new Date(),
  };
}

/**
 * Follow the links of a path whose last parts may not exist yet.
 * @param path Absolute path.
 * @returns The path with its existing part resolved.
 */
function resolveExisting(path: string): string {
  if (existsSync(path)) {
    return realpathSync(path);
  }

  return join(resolveExisting(dirname(path)), basename(path));
}

/**
 * Check whether one path lies in another.
 * @param parent Absolute directory without links.
 * @param path Absolute path without links.
 * @returns True for the directory itself and everything below it.
 */
function isInside(parent: string, path: string) {
  const [first] = relative(parent, path).split(sep);

  return first !== ".." && !isAbsolute(relative(parent, path));
}

/** Give every checkout its own directory. Saved files inside the checkout would make it unclean. */
function storeDirectory(root: string, state: string) {
  const target = resolveExisting(resolve(state));

  if (isInside(root, target)) {
    throw Error("Invalid state directory: it has to be outside the repository");
  }

  return join(target, sha256(root));
}

/** Create a lock with its owner already inside, or report that another lock exists. */
function claimLock(lock: string) {
  const own = `${lock}-${randomUUID()}`;

  writePrivate(own, String(process.pid));

  try {
    // A link appears with its content, so nobody can read a lock without an owner.
    linkSync(own, lock);

    return true;
  } catch (error) {
    if (hasCode(error, "EEXIST")) {
      return false;
    }

    throw error;
  } finally {
    discard(own);
  }
}

/** Reject numbers that would address a process group instead of a process. */
function isProcessId(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}

/** Check whether a process exists, including one of another user. */
function isRunning(processId: number) {
  if (!isProcessId(processId)) {
    return false;
  }

  try {
    process.kill(processId, 0);

    return true;
  } catch (error) {
    return hasCode(error, "EPERM");
  }
}

/** Read the process ID in a lock, or zero if the lock is gone. */
function lockOwner(lock: string) {
  return existsSync(lock) ? Number(readFileSync(lock, "utf8")) : 0;
}

/** Report a lock that a living process holds. */
function lockedError(lock: string) {
  return Error(`Another release command is running, according to ${lock}`);
}

/** Take the lock, also from a process that died with it. */
function acquireLock(lock: string) {
  if (claimLock(lock)) {
    return;
  }

  if (isRunning(lockOwner(lock))) {
    throw lockedError(lock);
  }

  discard(lock);

  if (!claimLock(lock)) {
    throw lockedError(lock);
  }
}

/** Recognize what an interrupted command or release-it step left behind. */
function isLeftover(name: string) {
  const isReplaced = name === "replaced" || name === replacedRepository;

  return isReplaced || name.startsWith("build-") || name.startsWith("step-");
}

/** Name the repository that belongs to the working files of a directory. */
function repositoryIn(directory: string) {
  return join(directory, ".git");
}

/**
 * Give the saved clone its old repository back. A crash between the two moves of `moveRepository`
 * leaves the clone without one, and its approval would look stale although nothing changed. In all
 * other cases the replaced repository is a leftover.
 */
function restoreRepository(saved: string) {
  const replaced = join(saved, replacedRepository);

  const clone = filesOf(join(saved, "current")).repository;

  const repository = repositoryIn(clone);

  const isInterrupted = existsSync(replaced) && existsSync(clone) && !existsSync(repository);
  if (isInterrupted) {
    renameSync(replaced, repository);
  }
}

/**
 * Delete unfinished builds, directories of single steps, dropped previews, replaced repositories
 * and clones of finished publications. Only the holder of the lock may do this.
 */
function removeLeftovers(directory: string) {
  for (const name of readdirSync(directory).filter(isLeftover)) {
    discard(join(directory, name));
  }
}

/** Run an action on the saved state while no other release command can touch it. */
async function withStore<Result>(
  directory: string,
  options: Options,
  action: (store: Store) => Promise<Result>,
) {
  const root = realpathSync(git(directory, ["rev-parse", "--show-toplevel"]).trim());

  const settings = settingsOf(options);

  const saved = storeDirectory(root, settings.state);

  mkdirSync(saved, {
    recursive: true,
    mode: 0o700,
  });

  const lock = join(saved, "lock");

  acquireLock(lock);

  try {
    restoreRepository(saved);

    removeLeftovers(saved);

    return await action({
      root,
      directory: saved,
      current: join(saved, "current"),
      settings,
    });
  } finally {
    discard(lock);
  }
}

/** Report that something changed after the preview. */
function stalePreview(reason: string, cause?: unknown) {
  return Error(`Stale preview: ${reason}. Preview the release again`, {
    cause,
  });
}

/** Read a preview file. A damaged file is no basis for a publication. */
function readPreview(path: string) {
  try {
    return decodePreview(readFileSync(path, "utf8"));
  } catch (error) {
    throw stalePreview("the saved preview is damaged", error);
  }
}

/**
 * Recognize a finished publication. A hook can write a result during the push, so a result counts
 * only after `finishPublication` has taken the clone away.
 */
function isFinished(files: Files) {
  return existsSync(files.result) && !existsSync(files.repository);
}

/** Recognize a publication that started and did not finish. */
function isUnfinished(files: Files) {
  return existsSync(files.approved) && !isFinished(files);
}

/** Describe the publication that has to be completed, if there is one. */
function findUnfinished({ current }: Store): Unfinished | undefined {
  const files = filesOf(current);

  if (!isUnfinished(files)) {
    return undefined;
  }

  const shown = readPreview(files.preview);

  return {
    state: "unfinished",
    approval: readFileSync(files.approved, "utf8"),
    version: versionOf(shown.tag),
    tag: shown.tag,
    preview: shown,
  };
}

/** Stop unless HEAD is the main branch itself. */
function requireMain(root: string) {
  const branch = findWithGit(root, ["symbolic-ref", "--quiet", "HEAD"])?.trim();

  const isMain = branch === mainRef;
  if (!isMain) {
    throw Error("Not on main: check out the main branch");
  }
}

/** Check for changed, staged and untracked files without refreshing the user's index. */
function hasChanges(root: string) {
  const scope = ["--untracked-files=all", "--ignore-submodules=none"];

  return git(root, ["--no-optional-locks", "status", "--porcelain", ...scope]) !== "";
}

/** Stop if the working files differ from HEAD. */
function requireClean(root: string) {
  if (hasChanges(root)) {
    throw Error("Uncommitted changes: commit, move or delete them");
  }
}

/** Read the address of origin, or an empty string without one. */
function originUrl(root: string) {
  // `git remote get-url` applies personal rewrites and would hide the real address.
  return (findWithGit(root, ["config", "--get-all", "remote.origin.url"]) ?? "").trim();
}

/** Read the owner and name out of a GitHub address. */
function repositoryOf(url: string) {
  const repository = githubUrl.exec(url)?.[1];
  if (!repository) {
    // The address may hold a password, so the message leaves it out.
    throw Error("Unsupported remote: origin has to be one GitHub address without credentials");
  }

  return repository;
}

/** Object names by full reference name. */
type Refs = ReadonlyMap<string, string>;

/**
 * Read a list of references.
 * @param output Lines with an object name, a tab and a full reference name.
 * @returns The object names by reference name.
 */
function parseRefs(output: string): Refs {
  const refs = new Map<string, string>();

  for (const line of output.split("\n").filter(Boolean)) {
    const [object = "", name = ""] = line.split("\t");

    refs.set(name, object);
  }

  return refs;
}

/**
 * Ask `origin` for main and the version tags without fetching anything. A URL rewrite or an SSH
 * alias of the user decides which repository answers.
 */
async function listRemote(root: string) {
  const command = ["git", "ls-remote", "--refs", "origin", mainRef, `${tagPrefix}v*`];

  return parseRefs(requireSuccess(await run(command, probeIn(root)), "git ls-remote failed"));
}

/** List the tags of the checkout. */
function listLocalTags(root: string) {
  return parseRefs(git(root, ["for-each-ref", "--format=%(objectname)%09%(refname)", tagPrefix]));
}

/** Recognize the full name of a release tag. */
function isReleaseRef(name: string) {
  return name.startsWith(tagPrefix) && isReleaseTag(name.slice(tagPrefix.length));
}

/** Name the release tags that are missing on one side or point to different objects. */
function differingTags(local: Refs, remote: Refs) {
  /** Compare the tag objects, because a recreated tag can still name the same commit. */
  function differs(name: string) {
    return local.get(name) !== remote.get(name);
  }

  const names = new Set([...local.keys(), ...remote.keys()]);

  return [...names].filter(isReleaseRef).filter(differs);
}

/** Stop unless the checkout and GitHub agree on main and on every release tag. */
function requireSynchronized(root: string, source: string, remote: Refs) {
  const isSynchronized = remote.get(mainRef) === source;
  if (!isSynchronized) {
    throw Error("Not synchronized: HEAD differs from main at origin. Pull or push first");
  }

  const tags = differingTags(listLocalTags(root), remote).join(", ");
  if (tags) {
    throw Error(`Release tags differ between the checkout and origin: ${tags}`);
  }
}

/** Stop unless a program that the check needs works. */
async function requireProgram(root: string, command: readonly string[]) {
  const problem = `Missing prerequisite: \`${command.join(" ")}\` failed`;

  return requireSuccess(await run(command, probeIn(root)), problem);
}

/** Stop unless the installed OpenCode has the version of its client package. */
async function requireOpenCode(root: string) {
  const expected = manifest.dependencies["@opencode/client"];

  const output = await requireProgram(root, ["opencode", "--version"]);

  const installed = output.trim().split(/\s+/u).at(-1)?.replace(/^v/u, "");

  const isExpected = installed === expected;
  if (!isExpected) {
    throw Error(`Missing prerequisite: OpenCode ${expected}, but found ${oneLine(output)}`);
  }
}

/** Modes that Git gives to a regular file, the second one if it is executable. */
const regularModes: readonly string[] = ["100644", "100755"];

/** Read the Git mode of the changelog in a commit, or an empty string without the file. */
function changelogMode(root: string, source: string) {
  const [mode = ""] = git(root, ["ls-tree", source, "--", changelogFile]).split(" ");

  return mode;
}

/** Stop unless the commit holds the changelog as a regular file. */
function requireRegularChangelog(root: string, source: string) {
  const mode = changelogMode(root, source);

  const hasChangelog = mode !== "";
  if (!hasChangelog) {
    throw Error(`Missing prerequisite: ${changelogFile} is not committed`);
  }

  // Git restores a committed link as a link, and the entry must not land where that leads.
  const isRegular = regularModes.includes(mode);
  if (!isRegular) {
    throw Error(`Missing prerequisite: ${changelogFile} has to be a regular file`);
  }
}

/** Stop unless everything is there that the full check and the changelog need. */
async function requirePrerequisites(root: string, source: string) {
  requireRegularChangelog(root, source);

  await requireProgram(root, ["docker", "info"]);

  await requireProgram(root, ["rg", "--version"]);

  await requireOpenCode(root);
}

/** Recognize the variable that makes Bun print every request of `fetch` with all headers. */
function isVerboseFetch([name, value]: [string, string | undefined]) {
  // Any text counts, so that safety does not depend on which values Bun acts on.
  return name.toUpperCase() === "BUN_CONFIG_VERBOSE_FETCH" && Boolean(value);
}

/** Stop if Bun may print the requests to GitHub. The message leaves out the value. */
function requireQuietFetch() {
  if (Object.entries(process.env).some(isVerboseFetch)) {
    const reason = "because it makes Bun print the token";

    throw Error(
      `Unsafe environment: unset BUN_CONFIG_VERBOSE_FETCH in every letter case, ${reason}`,
    );
  }
}

/** Ask the GitHub command line for its saved token. */
async function savedToken(root: string) {
  const command = ["gh", "auth", "token", "--hostname", "github.com"];

  const { status, stdout } = await run(command, probeIn(root));

  return status === 0 ? stdout.trim() : "";
}

/** Find a token, or stop if no source has one. */
async function requireToken(root: string) {
  const [given] = environmentTokens();

  const token = given ?? (await savedToken(root));
  if (!token) {
    throw Error("Missing credentials: set GITHUB_TOKEN or run `gh auth login`");
  }

  return token;
}

/** Everything that a call to the GitHub API needs. */
type Access = {
  /** Base address of the API. */
  api: string;

  /** Owner and name of the repository. */
  repository: string;

  /** Token that must never reach a message or a file. */
  token: string;
};

/** Request an address below the repository and leave the judgement of the status to the caller. */
function requestGitHub({ api, repository, token }: Access, path: string) {
  return fetch(`${api}/repos/${repository}${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
    },
    // A redirect could carry the token to another host.
    redirect: "error",
    signal: AbortSignal.timeout(requestTimeout),
  });
}

/** Read the JSON of a successful response. Every other status throws. */
async function readJson(response: Response): Promise<unknown> {
  if (!response.ok) {
    throw Error(`status ${response.status}`);
  }

  return await response.json();
}

/** Read JSON from an address below the repository. */
async function fetchAnswer(access: Access, path: string) {
  return readJson(await requestGitHub(access, path));
}

/** Read JSON from an address, or return undefined if GitHub says that nothing is there. */
async function fetchExisting(access: Access, path: string) {
  const response = await requestGitHub(access, path);

  const isMissing = response.status === 404;
  if (isMissing) {
    return undefined;
  }

  return readJson(response);
}

/** Report a failed request without the token. */
function requestError({ repository, token }: Access, path: string, error: unknown) {
  const reason = oneLine(hide(messageOf(error), token));

  // The original error may quote the request headers, so it is not attached as a cause.
  return Error(`GitHub request failed for ${repository}${path}: ${reason}`);
}

/** Read and decode one answer of the GitHub API. */
async function readGitHub<Answer>(
  access: Access,
  path: string,
  decode: (answer: unknown) => Answer,
) {
  try {
    return decode(await fetchAnswer(access, path));
  } catch (error) {
    throw requestError(access, path, error);
  }
}

/** Read the object out of an answer and refuse an answer about another reference. */
function referencedObject(answer: unknown, name: string) {
  const { ref, object } = decodeReference(answer);

  const isRequested = ref === name;
  if (!isRequested) {
    throw Error(`the answer names ${ref}`);
  }

  return object.sha;
}

/**
 * Ask GitHub itself for the object of a reference.
 * @param access Access to the repository.
 * @param name Full name that starts with `refs/`.
 * @returns The full SHA, or undefined if the reference does not exist. Every other failure throws.
 */
async function findReference(access: Access, name: string) {
  const path = `/git/ref/${name.slice("refs/".length)}`;

  try {
    const answer = await fetchExisting(access, path);

    return answer === undefined ? undefined : referencedObject(answer, name);
  } catch (error) {
    throw requestError(access, path, error);
  }
}

/** Find a token and stop unless its account may push to the repository. */
async function openAccess({ root, settings }: Store, repository: string): Promise<Access> {
  // Every request and the release step take their token from here, so this check covers them all.
  requireQuietFetch();

  const access = {
    api: settings.api,
    repository,
    token: await requireToken(root),
  };

  const { permissions } = await readGitHub(access, "", decodeRepository);
  if (!permissions?.push) {
    throw Error(`Missing credentials: the token cannot push to ${repository}`);
  }

  return access;
}

/** Read every page of the releases, including drafts. */
async function listReleases(access: Access) {
  const releases: GitHubRelease[] = [];

  let page = 1;

  let isLast = false;

  while (!isLast) {
    const path = `/releases?per_page=${pageSize}&page=${page}`;

    const batch = await readGitHub(access, path, decodeReleases);

    releases.push(...batch);

    page += 1;

    isLast = batch.length < pageSize;
  }

  return releases;
}

/** Recognize the releases of a tag, drafts included. */
function hasTag(tag: string) {
  /** Compare the exact tag name. */
  function isOfTag(release: GitHubRelease) {
    return release.tag_name === tag;
  }

  return isOfTag;
}

/** Recognize a release that every reader can see. */
function isPublic(release: GitHubRelease) {
  return !release.draft;
}

/** Return the address of a release and stop if it leads away from the repository. */
function addressOf(release: GitHubRelease, repository: string) {
  const expected = `https://github.com/${repository}/`;

  // GitHub ignores letter case in both names and answers with its own spelling.
  const isExpected = release.html_url.toLowerCase().startsWith(expected.toLowerCase());
  if (!isExpected) {
    throw Error(`GitHub request failed: ${release.tag_name} has an unexpected address`);
  }

  return release.html_url;
}

/** Find the first release of a tag that is not a draft. */
function findPublicRelease(releases: readonly GitHubRelease[], tag: string) {
  return releases.filter(hasTag(tag)).find(isPublic);
}

/** Describe the release of the base tag, or return null if GitHub has none. */
function findBaseRelease(
  releases: readonly GitHubRelease[],
  tag: string,
  repository: string,
): BaseRelease | null {
  const release = findPublicRelease(releases, tag);
  if (!release) {
    return null;
  }

  return {
    name: release.name || tag,
    url: addressOf(release, repository),
  };
}

/** Facts about a checkout that may be released. */
type Ready = {
  /** Owner and name of the GitHub repository. */
  repository: string;

  /** Address of origin as the user configured it. */
  url: string;

  /** Full SHA of HEAD. */
  source: string;

  /** Access with a token whose account may push. */
  access: Access;

  /** All releases and drafts. */
  releases: readonly GitHubRelease[];
};

/** Stop unless the checkout, GitHub and this machine are ready for a release. */
async function requireReady(store: Store): Promise<Ready> {
  const { root } = store;

  requireMain(root);

  requireClean(root);

  const url = originUrl(root);

  const repository = repositoryOf(url);

  const source = resolveCommit(root, "HEAD");

  requireSynchronized(root, source, await listRemote(root));

  await requirePrerequisites(root, source);

  const access = await openAccess(store, repository);

  return {
    repository,
    url,
    source,
    access,
    releases: await listReleases(access),
  };
}

/** Combine the facts for the reviewing agent. */
function describeReady({ repository, source, releases }: Ready, proposal: Proposal): Reviewable {
  return {
    state: proposal.state === "no-release" ? "no-release" : "ready",
    repository,
    branch: "main",
    source,
    release: findBaseRelease(releases, proposal.base.tag, repository),
    proposal,
  };
}

/** Report an unfinished publication first, because it blocks every other release. */
async function prepareStore(store: Store): Promise<Preparation> {
  const unfinished = findUnfinished(store);
  if (unfinished) {
    return unfinished;
  }

  const ready = await requireReady(store);

  const proposal = propose(store.root, {
    candidate: ready.source,
    tool: store.settings.tool,
  });

  return describeReady(ready, proposal);
}

/** Look for a secret, either by its form or by comparison with known tokens. */
function holdsSecret(value: string, tokens: readonly string[]) {
  /** Compare with a token whose form is unknown. */
  function isRepeated(token: string) {
    return value.includes(token);
  }

  return secretForm.test(value) || tokens.some(isRepeated);
}

/** Explain a shape error. Its message quotes the request, so it may repeat a secret. */
function shapeProblem(message: string) {
  return holdsSecret(message, environmentTokens()) ? "a field holds a secret" : oneLine(message);
}

/** Check the shape of a request before any work starts. */
function readRequest(input: unknown): ReleaseRequest {
  try {
    return decodeRequest(input);
  } catch (error) {
    throw Error(`Invalid request: ${shapeProblem(messageOf(error))}`);
  }
}

/** List what a change may cite. */
function commitNames(range: readonly RangeCommit[]): ReadonlySet<string> {
  /** Use the full SHA. */
  function nameOf({ commit }: RangeCommit) {
    return commit;
  }

  return new Set(range.map(nameOf));
}

/** Recognize citations that are missing, shortened or outside the range. */
function hasInvalidCitation(commits: readonly string[], range: ReadonlySet<string>) {
  /** Look the full SHA up in the range. */
  function isUnknown(commit: string) {
    return !range.has(commit);
  }

  return commits.length === 0 || commits.some(isUnknown);
}

/** Recognize a breaking change in a release that promises compatibility. */
function isTooSmall(kind: Change["kind"], { policy, increment }: Release) {
  const required = policy === "stable" ? "major" : "minor";

  return kind === "breaking" && increment !== required;
}

/** What the changes are checked against. */
type Rules = {
  /** Checked version decision. */
  release: Release;

  /** Full SHAs of the range. */
  range: ReadonlySet<string>;

  /** Token in use, which no text may repeat. */
  token: string;
};

/** Name the first broken rule without quoting the change, or return undefined. */
function findProblem(change: Change, { release, range, token }: Rules) {
  if (holdsSecret(change.text, [token])) {
    return "the text holds a secret";
  }

  if (lineBreak.test(change.text)) {
    return "the text has to be one line";
  }

  // A person approves what they can see, so nothing hidden may reach the notes.
  if (hiddenCharacter.test(change.text)) {
    return "the text has to hold visible characters only";
  }

  if (hasInvalidCitation(change.commits, range)) {
    return "it has to cite full SHAs of commits in the range";
  }

  if (isTooSmall(change.kind, release)) {
    return `a breaking change needs more than ${release.version}`;
  }

  return undefined;
}

/** Stop at the first change that breaks a rule. */
function requireValidChanges(changes: readonly Change[], rules: Rules) {
  for (const [index, change] of changes.entries()) {
    const problem = findProblem(change, rules);
    if (problem) {
      throw Error(`Invalid changes: in entry ${index + 1}, ${problem}`);
    }
  }
}

/** Stop if the decision repeats the token, because the preview is shown and saved. */
function requireNoToken(decision: ReleaseRequest["decision"], token: string) {
  if (JSON.stringify(decision).includes(token)) {
    throw Error("Invalid request: the decision holds the token in use");
  }
}

/**
 * Read the version out of a changelog heading.
 * @param line One line of the changelog.
 * @returns The version without brackets and a leading `v`, or undefined for any other line.
 */
function headingVersion(line: string) {
  return /^## \[?v?([^\]\s]+)/u.exec(line)?.[1];
}

/** Check whether the changelog already describes a version. */
function hasEntry(changelog: string, version: string) {
  /** Compare the exact version. */
  function isEntry(line: string) {
    return headingVersion(line) === version;
  }

  return changelog.split("\n").some(isEntry);
}

/** Stop if a release, a draft or a changelog entry already uses the version. */
function requireUnreleased(root: string, { source, releases }: Ready, { tag, version }: Release) {
  if (releases.some(hasTag(tag))) {
    throw Error(`Already released: GitHub has a release or a draft for ${tag}`);
  }

  const changelog = git(root, ["cat-file", "blob", `${source}:${changelogFile}`]);

  if (hasEntry(changelog, version)) {
    throw Error(`Already released: ${changelogFile} has an entry for ${version}`);
  }
}

/** Cite a commit by its first seven characters. */
function shortSha(commit: string) {
  return commit.slice(0, 7);
}

/** Write one change with its citations. */
function renderChange({ text: line, commits }: Change) {
  return `- ${line} (${commits.map(shortSha).join(", ")})`;
}

/** Write the changes of one kind in their order, or return an empty string without any. */
function renderChanges(changes: readonly Change[], kind: Change["kind"]) {
  /** Compare the kind of one change. */
  function belongs(change: Change) {
    return change.kind === kind;
  }

  return changes.filter(belongs).map(renderChange).join("\n");
}

/** Write all sections that have changes, separated by one blank line. */
function renderSections(changes: readonly Change[]) {
  /** Write one section, or nothing if no change belongs to it. */
  function renderSection({ kind, title }: Section) {
    const lines = renderChanges(changes, kind);

    return lines === "" ? [] : [`### ${title}\n\n${lines}`];
  }

  return sections.flatMap(renderSection).join("\n\n");
}

/** Write the changelog entry with the UTC date. */
function renderEntry(version: string, now: Date, body: string) {
  return `## ${version} - ${now.toISOString().slice(0, 10)}\n\n${body}\n`;
}

/** Write the release notes without a final line break. */
function renderNotes(repository: string, { base, tag }: Release, body: string) {
  const link = `https://github.com/${repository}/compare/${base.tag}...${tag}`;

  return `${body}\n\nFull changelog: ${link}`;
}

/** Stop if release-it would cut the notes. */
function requireSendableNotes({ length }: string) {
  const isSendable = length < notesLimit;
  if (!isSendable) {
    throw Error(
      `Invalid changes: the release notes have ${length} characters and need fewer than ${notesLimit}`,
    );
  }
}

/**
 * Find the line breaks that leave exactly one blank line after a text.
 * @param before Text that ends with any number of line breaks.
 * @returns The missing line breaks, none for an empty text.
 */
function missingGap(before: string) {
  if (/^$|\n\n$/u.test(before)) {
    return "";
  }

  return before.endsWith("\n") ? "\n" : "\n\n";
}

/** Put an entry above the newest one and keep every existing byte. */
function insertEntry(changelog: Buffer, entry: string) {
  // One character per byte keeps text positions equal to byte positions.
  const characters = changelog.toString("latin1");

  const position = /^## /mu.exec(characters)?.index ?? characters.length;

  const gap = missingGap(characters.slice(0, position));

  const end = position === characters.length ? "" : "\n";

  return Buffer.concat([
    changelog.subarray(0, position),
    Buffer.from(`${gap}${entry}${end}`),
    changelog.subarray(position),
  ]);
}

/** Collect the commits that the changes cite. */
function citedCommits(changes: readonly Change[]): ReadonlySet<string> {
  /** Read the citations of one change. */
  function citationsOf({ commits }: Change) {
    return commits;
  }

  return new Set(changes.flatMap(citationsOf));
}

/** Write a character as its code point, for example `\u{202e}`. */
function codePointText(character: string) {
  const codePoint = character.codePointAt(0) ?? 0;

  return `\\u{${codePoint.toString(16)}}`;
}

/** Show every hidden character of a text as its code point. */
function showHidden(value: string) {
  return value.replace(hiddenCharacters, codePointText);
}

/** Show the hidden characters of a subject, which nobody checked before the commit. */
function withVisibleSubject({ commit, subject }: RangeCommit): RangeCommit {
  return {
    commit,
    subject: showHidden(subject),
  };
}

/** Select the commits that no change mentions and make their subjects safe to show. */
function listUncited(range: readonly RangeCommit[], changes: readonly Change[]) {
  const cited = citedCommits(changes);

  /** Look the commit up among all citations. */
  function isUncited({ commit }: RangeCommit) {
    return !cited.has(commit);
  }

  return range.filter(isUncited).map(withVisibleSubject);
}

/** Clone the checkout with borrowed objects and without its tags. */
function cloneCheckout(root: string, clone: string) {
  const scope = ["--no-tags", "--single-branch", "--branch", "main", "--origin", "origin"];

  git(dirname(clone), ["clone", "--quiet", "--shared", ...scope, root, clone]);
}

/** Run Git without any setting of the user and return its output. */
function gitIsolated(directory: string, args: readonly string[]) {
  return git(directory, args, isolatedEnvironment());
}

/** Create an empty repository without hooks. */
function createRepository(directory: string) {
  // An empty template keeps out the hooks of a template directory that the user has set.
  const options = ["--quiet", "--initial-branch=main", "--template="];

  gitIsolated(dirname(directory), ["init", ...options, directory]);
}

/** What a new repository receives from the clone. */
type Contents = {
  /** Full SHA for main, which one of the refspecs has to bring along. */
  main: string;

  /**
   * Refspecs whose sources are full IDs. A fetch takes a full ID as an ID, whatever names the
   * install, the check or a hook gave to other objects in the clone.
   */
  refspecs: readonly string[];
};

/** Store the source under the name that Git gives to main at GitHub. */
function sourceRefspec(source: string) {
  return `${source}:refs/remotes/origin/main`;
}

/** Store the approved tag, which brings the release commit along. */
function tagRefspec({ tag, tagObject }: SavedPreview) {
  return `${tagObject}:${tagPrefix}${tag}`;
}

/** Create a repository in an empty directory and copy only the given objects from the clone. */
function fillRepository(clone: string, directory: string, { main, refspecs }: Contents) {
  createRepository(directory);

  // Automatic maintenance could still work in the directory while it moves.
  const scope = ["--no-tags", "--no-auto-maintenance"];

  gitIsolated(directory, ["fetch", "--quiet", ...scope, clone, ...refspecs]);

  gitIsolated(directory, ["update-ref", mainRef, main]);
}

/**
 * Put the repository of a directory in the place of the clone's. A crash between the two moves
 * leaves the clone without a repository until `restoreRepository` returns the old one.
 */
function moveRepository({ directory: saved }: Store, directory: string, clone: string) {
  const replaced = join(saved, replacedRepository);

  // Code of the repository could have created something under this name.
  discard(replaced);

  // A rename also moves a link or a file that such code left in place of the repository.
  renameSync(repositoryIn(clone), replaced);

  renameSync(repositoryIn(directory), repositoryIn(clone));

  discard(replaced);
}

/**
 * Replace the clone's repository by a new one and keep the working files. The install, the check
 * and the hooks can leave settings, references, grafts, attributes or links in the old repository,
 * so nothing but the given objects is taken from it.
 */
async function renewRepository(store: Store, clone: string, contents: Contents) {
  /** Complete the new repository before it takes the place of the old one. */
  async function replaceFrom(directory: string) {
    fillRepository(clone, directory, contents);

    // Without an index Git would report every file of the clone as deleted and untracked.
    gitIsolated(directory, ["read-tree", mainRef]);

    // The empty template leaves this directory out, and hook managers expect it.
    mkdirSync(ownHooks(directory));

    moveRepository(store, directory, clone);
  }

  await withNewDirectory(store, replaceFrom);
}

/** One value of a Git setting. A key with several values has several of these. */
type GitSetting = {
  /** Full key. Git prints its section and its last part in lower case. */
  key: string;

  /** Exact value, possibly with line breaks. */
  value: string;
};

/** Sections that decide who commits, how Git signs and which hooks run. */
const copiedSections: readonly string[] = ["user", "author", "committer", "gpg", "hook"];

/** Single settings of other sections that commits, tags and pushes depend on. */
const copiedKeys: readonly string[] = [
  "commit.gpgsign",
  "tag.gpgsign",
  "tag.forcesignannotated",
  "core.sshcommand",
];

/**
 * Read one entry of `git config --list --null`.
 * @param entry Key, a line feed and the value, or only the key if the file gives no value.
 * @returns The setting. Git reads a key without a value as `true`.
 */
function parseSetting(entry: string): GitSetting {
  // A value can hold line feeds as well, so only the first one ends the key.
  const end = entry.indexOf("\n");

  const isKeyOnly = end === -1;
  if (isKeyOnly) {
    return {
      key: entry,
      value: "true",
    };
  }

  return {
    key: entry.slice(0, end),
    value: entry.slice(end + 1),
  };
}

/** Select what the clone takes over. Other settings may hold secrets or describe a repository. */
function isCopied({ key }: GitSetting) {
  const [section = ""] = key.split(".");

  return copiedSections.includes(section) || copiedKeys.includes(key);
}

/**
 * Read the settings of all levels and of the files that they include, with every value and in the
 * order in which Git applies them.
 */
function listSettings(directory: string) {
  const output = git(directory, ["config", "--list", "--null", "--includes"]);

  return output.split("\0").filter(Boolean).map(parseSetting);
}

/** Write settings in the given order into a new file that only its owner can read. */
function writeSettings(clone: string, file: string, settings: readonly GitSetting[]) {
  // Git keeps the private mode of the file.
  writePrivate(file, "");

  for (const { key, value } of settings) {
    git(clone, ["config", "--file", file, "--add", key, value]);
  }
}

/** Copy settings that Git may apply only in the checkout into a file, and return its path. */
function copySettings(root: string, clone: string) {
  const file = join(repositoryIn(clone), "checkout-settings");

  writeSettings(clone, file, listSettings(root).filter(isCopied));

  return file;
}

/** Name the hooks directory of the clone itself. */
function ownHooks(clone: string) {
  return join(repositoryIn(clone), "hooks");
}

/** Find the directory from which Git takes the hooks of the checkout. */
function checkoutHooks(root: string) {
  return resolve(root, git(root, ["rev-parse", "--git-path", "hooks"]).trim());
}

/** Choose the directory from which Git takes the hooks of the clone. */
function selectHooks(clone: string, directory: string) {
  // A hook manager may have added values since, and Git refuses to replace several by one.
  git(clone, ["config", "--replace-all", "core.hooksPath", directory]);
}

/** Read the hooks directory that Git really uses, or an empty string if nothing names one. */
function effectiveHooks(clone: string) {
  const output = findWithGit(clone, ["config", "--get", "core.hooksPath"]) ?? "";

  return output.replace(/\n$/u, "");
}

/**
 * Stop unless Git takes the hooks from the selected directory. Variables of the environment outrank
 * the file of the clone. The hooks of the checkout would then not run, or those of the user would
 * run during the install and the check.
 */
function requireSelectedHooks(clone: string, directory: string) {
  const effective = effectiveHooks(clone);

  const isSelected = effective === directory;
  if (!isSelected) {
    const difference = `${effective || "an unnamed directory"} instead of ${directory}`;

    const variables = "GIT_CONFIG_COUNT and GIT_CONFIG_PARAMETERS (a parent git -c sets it)";

    throw Error(
      `Missing prerequisite: Git takes hooks from ${difference}. ` +
        `Remove core.hooksPath from ${variables} and run the command again`,
    );
  }
}

/** Run an action with the hooks of the checkout and switch back to those of the clone. */
async function withCheckoutHooks<Result>(
  root: string,
  clone: string,
  action: () => Promise<Result>,
) {
  const hooks = checkoutHooks(root);

  selectHooks(clone, hooks);

  try {
    requireSelectedHooks(clone, hooks);

    return await action();
  } finally {
    // A check of this second selection could replace the error of the action.
    selectHooks(clone, ownHooks(clone));
  }
}

/** Connect main of the clone with GitHub and keep the new tag local. */
function connectRemote(clone: string, url: string) {
  const settings = {
    "remote.origin.url": url,
    "remote.origin.fetch": "+refs/heads/*:refs/remotes/origin/*",
    // release-it fetches first. Without these three a fetch could add tags or delete the new one.
    "remote.origin.tagOpt": "--no-tags",
    "remote.origin.prune": "false",
    "remote.origin.pruneTags": "false",
    // Without an upstream release-it would push main by name instead of the selected references.
    "branch.main.remote": "origin",
    "branch.main.merge": mainRef,
  };

  for (const [key, value] of Object.entries(settings)) {
    git(clone, ["config", key, value]);
  }
}

/** Settings that change what Git pushes or where. Only `selectRefs` may add one of them. */
const pushKeys: readonly string[] = [
  "remote.origin.push",
  "remote.origin.pushurl",
  "remote.origin.mirror",
];

/** Name each setting once that would change the push and does not come from `connectRemote`. */
function foreignPushKeys(clone: string, url: string): ReadonlySet<string> {
  /** Accept one address only, because Git pushes to every address of a remote. */
  function isForeign({ key, value }: GitSetting) {
    return pushKeys.includes(key) || (key === "remote.origin.url" && value !== url);
  }

  /** Leave out the value, because an address can hold a password. */
  function keyOf({ key }: GitSetting) {
    return key;
  }

  return new Set(listSettings(clone).filter(isForeign).map(keyOf));
}

/** Stop if the user's own configuration, which the clone inherits, would change the push. */
function requireOwnPush(clone: string, url: string) {
  const keys = [...foreignPushKeys(clone, url)].join(", ");
  if (keys) {
    const reason = "Git would push something else or to another address";

    throw Error(
      `Missing prerequisite: remove ${keys} from your Git configuration, because ${reason}`,
    );
  }
}

/**
 * Point the clone at GitHub alone and use the settings of the checkout. The clone needs a new
 * repository, because this removes no setting that is already there. Git takes no hooks from the
 * hooks directory of the checkout until `withCheckoutHooks` selects it. A setting of the user that
 * would change the push or replace the hooks directory throws.
 */
function configureClone(root: string, clone: string, url: string) {
  connectRemote(clone, url);

  // The clone moves after the preview, so each attempt names the path that the file has now.
  git(clone, ["config", "include.path", copySettings(root, clone)]);

  // The install and the check run code of the repository. A hook manager among it asks Git for the
  // hooks directory and must not get one that belongs to the user.
  selectHooks(clone, ownHooks(clone));

  requireSelectedHooks(clone, ownHooks(clone));

  requireOwnPush(clone, url);
}

/**
 * Lead every push to `origin` or its address back into the clone. The install, the check and the
 * hooks run before anybody has confirmed the release, and one of them can call `git push`. Nothing
 * has to undo this, because each publication starts with a new repository.
 */
function keepPushesLocal(clone: string, url: string) {
  const settings = {
    "remote.origin.pushurl": ".",
    "branch.main.remote": ".",
    // A push can name the address itself. The section is `url` and its subsection is `.`.
    "url...pushInsteadOf": url,
  };

  for (const [key, value] of Object.entries(settings)) {
    git(clone, ["config", key, value]);
  }
}

/** Install the locked dependencies of a repository that has a lockfile. */
async function installDependencies(clone: string, { token }: Access) {
  if (!existsSync(join(clone, "bun.lock"))) {
    return;
  }

  const result = await run([process.execPath, "install", "--frozen-lockfile"], {
    cwd: clone,
    env: childEnvironment(),
  });

  const problem = "Missing prerequisite: `bun install --frozen-lockfile` failed";

  requireSuccess(withoutToken(result, token), problem);
}

/** Add the entry to the changelog of the source in the working files of the clone. */
function writeChangelog(clone: string, entry: string) {
  const path = join(clone, changelogFile);

  // The install can have edited the file or put a link there. Git replaces a link instead of
  // following it.
  git(clone, ["checkout-index", "--force", "--", changelogFile]);

  // A process that the install left behind can put a link there again, so the write refuses one.
  overwriteFile(path, insertEntry(readFileSync(path), entry));
}

// release-it fills in the version itself, so these strings are not template literals.
const tagTemplate = "v${version}";

const messageTemplate = "Release ${version}";

/** Git settings of every step. Its repository is private, so release-it has nothing to guard. */
const commonGit = {
  requireCleanWorkingDir: false,
  requireUpstream: false,
  tagName: tagTemplate,
};

/** Publishers that no step uses. */
const unusedPublishers = {
  npm: false,
  gitlab: {
    release: false,
  },
};

/** Commit the changelog and create the annotated tag, both only in the clone. */
function recordSettings() {
  return {
    ...unusedPublishers,
    git: {
      ...commonGit,
      commit: true,
      commitMessage: messageTemplate,
      tag: true,
      tagAnnotation: messageTemplate,
      push: false,
      // The remote of main is `.` until the publication, where release-it would find no address.
      pushRepo: "origin",
      changelog: false,
    },
    github: {
      release: false,
    },
  };
}

/** Push the selected references together or not at all. */
function pushSettings() {
  return {
    ...unusedPublishers,
    increment: false,
    git: {
      ...commonGit,
      commit: false,
      tag: false,
      push: true,
      // Settings of the user could add other tags that a hook created, or push submodules as well
      // or even instead of the release.
      pushArgs: ["--atomic", "--no-follow-tags", "--no-recurse-submodules"],
      pushRepo: "origin",
      changelog: false,
    },
    github: {
      release: false,
    },
  };
}

/** Name of the notes in the repository of the step that creates the GitHub Release. */
const notesFile = "notes.md";

/** Create the GitHub Release from the tag and the notes in the working directory. */
function releaseSettings() {
  return {
    ...unusedPublishers,
    increment: false,
    git: {
      ...commonGit,
      commit: false,
      tag: false,
      push: false,
      // The remote of main is `.` in this repository, where release-it would find no address.
      pushRepo: "origin",
      // release-it runs this in a shell, so it stays constant and the notes stay in their file.
      changelog: `cat ${notesFile}`,
    },
    github: {
      release: true,
      releaseName: tagTemplate,
      host: "github.com",
      // This is the default, stated so that another one cannot post comments with the token.
      comments: {
        submit: false,
      },
    },
  };
}

/** One start of release-it. */
type Step = {
  /** Working directory, which is the top directory of the repository to work on. */
  directory: string;

  /** Complete settings, which replace those of the repository. */
  settings: object;

  /** Arguments before the flags. */
  args: readonly string[];

  /** Complete environment. */
  env: NodeJS.ProcessEnv;
};

/**
 * Run an action with a new directory and delete the directory afterwards. The check and the hooks
 * can write beside the clone, so nothing that they could prepare may be in the directory of a step
 * or of a new repository.
 */
async function withNewDirectory<Result>(
  store: Store,
  action: (directory: string) => Promise<Result>,
) {
  const directory = mkdtempSync(join(store.directory, "step-"));

  try {
    return await action(directory);
  } finally {
    discard(directory);
  }
}

/**
 * Save the settings of a step in the form in which release-it reads them from a package.json. The
 * file must not lie directly beside the clone, because Bun searches the directories above the clone
 * for a workspace.
 */
function writeStepSettings(directory: string, settings: object) {
  const content = {
    "release-it": settings,
  };

  writePrivate(join(directory, "package.json"), JSON.stringify(content));
}

/** Run release-it with no other settings than those of the step, read from a new directory. */
function runReleaseIt(store: Store, step: Step) {
  /** Write the settings and start release-it with them. */
  function start(directory: string) {
    writeStepSettings(directory, step.settings);

    // With `--config`, release-it would merge the `release-it` key of the clone's package.json into
    // the settings, and hooks or plugins named there would take part in the release.
    const command = [...store.settings.tool, ...step.args, "--ci", "--configDir", directory];

    return run(command, {
      cwd: step.directory,
      env: step.env,
    });
  }

  return withNewDirectory(store, start);
}

/** The two objects that a publication pushes. */
type Recorded = {
  /** Full SHA of the release commit. */
  commit: string;

  /** Full SHA of the annotated tag object. */
  tagObject: string;
};

/** Read what the clone would push now. */
function readRecorded(clone: string, tag: string): Recorded {
  requireMain(clone);

  return {
    commit: resolveCommit(clone, "HEAD"),
    tagObject: git(clone, ["rev-parse", "--verify", `${tagPrefix}${tag}`]).trim(),
  };
}

/**
 * Read the changelog of a commit as bytes, because text would replace those that are not UTF-8. A
 * missing file counts as empty and so never equals a changelog with an entry.
 */
function readChangelog(clone: string, commit: string) {
  const args = ["cat-file", "blob", `${commit}:${changelogFile}`];

  const { status, stdout } = spawnSync("git", args, {
    cwd: clone,
    env: sourceEnvironment(),
    maxBuffer: changelogLimit,
  });

  return status === 0 ? stdout : Buffer.alloc(0);
}

/** Stop unless the commit adds exactly the reviewed entry to the changelog of the source. */
function requireExpectedChangelog(clone: string, source: string, commit: string, entry: string) {
  const expected = insertEntry(readChangelog(clone, source), entry);

  const isExpected = readChangelog(clone, commit).equals(expected);
  if (!isExpected) {
    const problem = `${changelogFile} of the release commit differs from the reviewed entry`;

    throw Error(`release-it failed: ${problem}. Check your commit hooks and clean filters`);
  }
}

/**
 * Stop unless release-it made one child of the source that adds only the reviewed entry to the
 * changelog. Hooks and filters of the user take part in the commit and can change more.
 */
function requireExpectedRelease(
  clone: string,
  source: string,
  { commit, tagObject }: Recorded,
  entry: string,
) {
  // The settings of a submodule can hide its changes from a comparison.
  const scope = ["-r", "--name-only", "--ignore-submodules=none"];

  const facts = [
    git(clone, ["rev-list", "--parents", "--max-count=1", commit]),
    git(clone, ["diff-tree", ...scope, source, commit]),
    git(clone, ["cat-file", "-t", tagObject]),
    resolveCommit(clone, tagObject),
  ];

  const expected = [`${commit} ${source}\n`, `${changelogFile}\n`, "tag\n", commit];

  const isExpected = facts.join("") === expected.join("");
  if (!isExpected) {
    throw Error("release-it failed: the clone does not hold the expected commit and tag");
  }

  requireExpectedChangelog(clone, source, commit, entry);
}

/** Let release-it create the release commit and the tag in the clone. */
async function recordRelease(store: Store, files: Files, { ready, release, entry }: Plan) {
  /** Commit and tag, which run hooks of the user, so this process gets no token. */
  function record() {
    return runReleaseIt(store, {
      directory: files.repository,
      settings: recordSettings(),
      args: [release.version],
      env: childEnvironment(),
    });
  }

  const result = await withCheckoutHooks(store.root, files.repository, record);

  requireSuccess(withoutToken(result, ready.access.token), "release-it failed");

  const recorded = readRecorded(files.repository, release.tag);

  requireExpectedRelease(files.repository, release.candidate, recorded, entry);

  return recorded;
}

/** Count the tests of a report, or return null if the check wrote no readable one. */
function readAccount(report: string) {
  try {
    return accountTests(decodeReport(readFileSync(report, "utf8")));
  } catch {
    return null;
  }
}

/** Check that the clone still holds the recorded release and no other change. */
function isUntouched(clone: string, tag: string, recorded: Recorded) {
  try {
    const isSame = jsonDigest(readRecorded(clone, tag)) === jsonDigest(recorded);

    return isSame && !hasChanges(clone);
  } catch {
    // A check that deletes the tag or leaves the branch changed the clone as well.
    return false;
  }
}

/** Accept only a complete report. */
function isAccepted(account: TestAccount | null) {
  return account !== null && isComplete(account);
}

/** Pass a check only if every condition holds. */
function judgeCheck(conditions: readonly boolean[]): Checks["state"] {
  return conditions.every(Boolean) ? "passed" : "failed";
}

/** Run the full check in the clone and judge it. A failed check is a result. */
async function checkClone(store: Store, files: Files, tag: string, recorded: Recorded) {
  const reporters = ["--reporter=default", "--reporter=json", `--outputFile.json=${files.report}`];

  const command = [process.execPath, "run", "check", ...reporters, "--maxWorkers=4"];

  const place = {
    cwd: files.repository,
    env: {
      ...childEnvironment(),
      TESSERA_TEST_POSTGRES: "1",
    },
  };

  requireSelectedHooks(files.repository, ownHooks(files.repository));

  // The test runner keeps the mode of an existing file. An empty one counts as no report.
  writePrivate(files.report, "");

  const hasSucceeded = await runLogged(command, place, files.log);

  const account = readAccount(files.report);

  const conditions = [
    hasSucceeded,
    isAccepted(account),
    isUntouched(files.repository, tag, recorded),
  ];

  const checks: Checks = {
    state: judgeCheck(conditions),
    account,
    // The build moves to its final place later, and the log moves with it.
    log: filesOf(store.current).log,
  };

  return checks;
}

/**
 * Show what the release commit changes, whatever the user's personal diff settings are. Attributes
 * can mark the file as binary, and without `--text` Git would then hide the change from the
 * approver.
 */
function changelogDiff(clone: string, source: string, commit: string) {
  const format = ["-p", "--abbrev=7", "--no-ext-diff", "--text"];

  return git(clone, ["diff-tree", ...format, source, commit, "--", changelogFile]);
}

/** Read the header lines of a commit or tag object, which end at the first empty line. */
function headersOf(object: string): readonly string[] {
  const [headers = ""] = object.split("\n\n", 1);

  // A name can hold other line separators, so only the line feed ends a header.
  return headers.split("\n");
}

/** Find the first header that starts with the given text, or return an empty string. */
function findHeader(headers: readonly string[], start: string) {
  /** Compare the start of one header. */
  function hasStart(header: string) {
    return header.startsWith(start);
  }

  return headers.find(hasStart) ?? "";
}

/** Header fields that name a person. */
type PersonField =
  /** Name who wrote the change of a commit. */
  | "author"
  /** Name who created the commit object. */
  | "committer"
  /** Name who created the tag object. */
  | "tagger";

/** Read a person as `Name <mail>` without the date, or an empty string without such a header. */
function personOf(headers: readonly string[], field: PersonField) {
  const start = `${field} `;

  const header = findHeader(headers, start);

  // The date follows the last bracket. Nobody checked the name, so it can hold hidden characters.
  return showHidden(header.slice(start.length, header.lastIndexOf(">") + 1));
}

/** Check whether a commit carries a signature. This does not verify it. */
function hasCommitSignature(headers: readonly string[]) {
  return findHeader(headers, "gpgsig") !== "";
}

/** Check whether a tag object carries a signature. This does not verify it. */
function hasTagSignature(object: string) {
  /** Compare a complete line, because a message can mention such a line. */
  function isSignatureStart(line: string) {
    return signatureStarts.includes(line);
  }

  return object.split("\n").some(isSignatureStart);
}

/** Complete text of the two recorded objects, headers and message together. */
type RawObjects = {
  /** The commit object. */
  commit: string;

  /** The tag object. */
  tag: string;
};

/**
 * Read the commit and the tag as Git stores them. This shows neither a mailmap nor the result of
 * `log.showSignature`.
 */
function readObjects(clone: string, { commit, tagObject }: Recorded): RawObjects {
  return {
    commit: git(clone, ["cat-file", "commit", commit]),
    tag: git(clone, ["cat-file", "tag", tagObject]),
  };
}

/**
 * Describe who made the commit and the tag, and whether both carry a signature. Nobody has verified
 * these signatures.
 */
function describeAuthorship({ commit, tag }: RawObjects): Authorship {
  const commitHeaders = headersOf(commit);

  return {
    author: personOf(commitHeaders, "author"),
    committer: personOf(commitHeaders, "committer"),
    tagger: personOf(headersOf(tag), "tagger"),
    isCommitSigned: hasCommitSignature(commitHeaders),
    isTagSigned: hasTagSignature(tag),
  };
}

/** Read everything behind the first empty line of a commit or tag object. */
function rawMessage(object: string) {
  const end = object.indexOf("\n\n");

  const hasMessage = end !== -1;

  return hasMessage ? object.slice(end + 2) : "";
}

/** Show the hidden characters of each line as text and keep the line feeds. */
function showHiddenInLines(value: string) {
  return value.split("\n").map(showHidden).join("\n");
}

/** Describe the complete messages of the commit and the tag, which a hook can have changed. */
function describeMessages({ commit, tag }: RawObjects): Messages {
  return {
    commit: showHiddenInLines(rawMessage(commit)),
    tag: showHiddenInLines(rawMessage(tag)),
  };
}

/** Stop if a message holds a secret, because the preview shows it and the release publishes it. */
function requireSafeMessages({ commit, tag }: RawObjects, token: string) {
  const hasSecret =
    holdsSecret(rawMessage(commit), [token]) || holdsSecret(rawMessage(tag), [token]);
  if (hasSecret) {
    throw Error(
      "Invalid release message: the message of the release commit or the tag holds a secret",
    );
  }
}

/**
 * Compute the digest of everything that a person approves, in a fixed order.
 * @param shown The preview. Fields that are not part of the approval are ignored.
 * @param notes Content of the saved notes file.
 * @returns The digest that `publish` accepts for exactly this preview.
 */
export function approvalDigest(shown: Omit<SavedPreview, "approval">, notes: Uint8Array) {
  return jsonDigest({
    repository: shown.repository,
    branch: shown.branch,
    source: shown.source,
    decision: shown.decision,
    tag: shown.tag,
    title: shown.title,
    commit: shown.commit,
    tagObject: shown.tagObject,
    authorship: {
      author: shown.authorship.author,
      committer: shown.authorship.committer,
      tagger: shown.authorship.tagger,
      isCommitSigned: shown.authorship.isCommitSigned,
      isTagSigned: shown.authorship.isTagSigned,
    },
    messages: {
      commit: shown.messages.commit,
      tag: shown.messages.tag,
    },
    entry: shown.entry,
    changelog: shown.changelog,
    notes: shown.notes,
    notesFile: sha256(notes),
    uncited: shown.uncited,
    checks: {
      state: shown.checks.state,
      account: shown.checks.account,
    },
  });
}

/** Offer an approval only after a passed check. */
function sealPreview(shown: Omit<StoredPreview, "approval">, notes: Uint8Array): StoredPreview {
  const isApprovable = shown.checks.state === "passed";

  return {
    ...shown,
    approval: isApprovable ? approvalDigest(shown, notes) : null,
  };
}

/** Everything that a build needs, already checked. */
type Plan = {
  /** Facts about the checkout and GitHub. */
  ready: Ready;

  /** Checked version decision. */
  release: Release;

  /** Checked changes. */
  changes: readonly Change[];

  /** All commits of the range. */
  range: RangeCommit[];

  /** Exact text of the changelog entry. */
  entry: string;

  /** Exact text of the GitHub Release, short enough for release-it. */
  notes: string;
};

/** Check a request against the checkout and GitHub before anything is built. */
async function planRelease(store: Store, request: ReleaseRequest): Promise<Plan> {
  const { root, settings } = store;

  const ready = await requireReady(store);

  const { token } = ready.access;

  requireNoToken(request.decision, token);

  const release = decide(root, request.decision, {
    candidate: ready.source,
    tool: settings.tool,
  });

  const range = listCommits(root, release.base.commit, release.candidate);

  requireValidChanges(request.changes, {
    release,
    range: commitNames(range),
    token,
  });

  requireUnreleased(root, ready, release);

  const body = renderSections(request.changes);

  const notes = renderNotes(ready.repository, release, body);

  requireSendableNotes(notes);

  return {
    ready,
    release,
    changes: request.changes,
    range,
    entry: renderEntry(release.version, settings.now, body),
    notes,
  };
}

/** Make a clone whose working files hold the dependencies and the new changelog entry. */
async function buildClone(store: Store, clone: string, { ready, entry }: Plan) {
  const { root } = store;

  cloneCheckout(root, clone);

  // This keeps a hook manager that the install runs away from the hooks of the user.
  configureClone(root, clone, ready.url);

  keepPushesLocal(clone, ready.url);

  await installDependencies(clone, ready.access);

  await renewRepository(store, clone, {
    main: ready.source,
    refspecs: [sourceRefspec(ready.source)],
  });

  // The new repository has no settings yet, and the release commit needs the identity and the
  // signing of the checkout.
  configureClone(root, clone, ready.url);

  keepPushesLocal(clone, ready.url);

  writeChangelog(clone, entry);
}

/** Save a preview with its approval and add what is only shown. */
function savePreview(files: Files, content: Omit<StoredPreview, "approval">): Preview {
  const stored = sealPreview(content, readFileSync(files.notes));

  writePrivate(files.preview, JSON.stringify(stored));

  return {
    ...stored,
    writeAccess: "unproven",
  };
}

/** Build the clone, the notes and the preview file in a new directory. */
async function buildPreview(store: Store, directory: string, plan: Plan) {
  const { ready, release, changes, range, entry, notes } = plan;

  const files = filesOf(directory);

  writePrivate(files.notes, notes);

  await buildClone(store, files.repository, plan);

  const recorded = await recordRelease(store, files, plan);

  const objects = readObjects(files.repository, recorded);

  requireSafeMessages(objects, ready.access.token);

  const changelog = changelogDiff(files.repository, ready.source, recorded.commit);

  const checks = await checkClone(store, files, release.tag, recorded);

  return savePreview(files, {
    repository: ready.repository,
    branch: "main",
    source: ready.source,
    decision: release,
    tag: release.tag,
    title: release.tag,
    commit: recorded.commit,
    tagObject: recorded.tagObject,
    authorship: describeAuthorship(objects),
    messages: describeMessages(objects),
    entry,
    changelog,
    notes,
    uncited: listUncited(range, changes),
    checks,
  });
}

/**
 * Move the saved preview or its clone, if it exists, to a name that `removeLeftovers` cleans up. A
 * deletion that stops halfway then leaves nothing damaged in the old place.
 */
function setAside({ directory }: Store, path: string) {
  const replaced = join(directory, "replaced");

  if (existsSync(path)) {
    renameSync(path, replaced);
  }

  return replaced;
}

/** Drop the saved preview with its approval, if there is one. */
function dropPreview(store: Store) {
  discard(setAside(store, store.current));
}

/** Move a complete build into the place of the saved preview, which `dropPreview` has emptied. */
function replaceCurrent({ current }: Store, build: string) {
  renameSync(build, current);
}

/** Stop while an approved release waits for its completion. */
function requireNothingUnfinished(store: Store) {
  const unfinished = findUnfinished(store);
  if (unfinished) {
    throw Error(`Unfinished release: publish or cancel ${unfinished.tag} first`);
  }
}

/** List everything that a preview consists of before its publication starts. */
function previewPaths({ repository, notes, preview, log, report }: Files): readonly string[] {
  return [repository, notes, preview, log, report];
}

/**
 * Delete what the check or a hook wrote beside the clone. A planted approval would otherwise count
 * as a publication that started.
 */
function removeUnknownFiles(build: string) {
  const known = previewPaths(filesOf(build));

  for (const name of readdirSync(build)) {
    const path = join(build, name);

    if (!known.includes(path)) {
      discard(path);
    }
  }
}

/**
 * Build a preview and save it as the only one of this repository. A refused request keeps the
 * earlier preview.
 */
async function createPreview(store: Store, request: ReleaseRequest) {
  requireNothingUnfinished(store);

  const plan = await planRelease(store, request);

  // The accepted request asks for another release, so the earlier approval ends here even if the
  // build fails.
  dropPreview(store);

  const build = mkdtempSync(join(store.directory, "build-"));

  try {
    const shown = await buildPreview(store, build, plan);

    removeUnknownFiles(build);

    // The install, the check and the hooks can write to this place while they run.
    dropPreview(store);

    replaceCurrent(store, build);

    return shown;
  } finally {
    discard(build);
  }
}

/** State of one part of the release at GitHub. */
type Part =
  /** The part has not arrived yet. */
  | "missing"
  /** The part is there exactly as approved. */
  | "equal"
  /** Something else takes its place. */
  | "conflicting";

/** State of all three parts of the release at GitHub. */
type Parts = {
  /** Release commit on the main branch. */
  main: Part;

  /** Annotated tag. */
  tag: Part;

  /** GitHub Release. */
  release: Part;
};

/** What GitHub shows at one moment. */
type Observed = {
  /** Full SHA of main, or undefined without a main branch. */
  main: string | undefined;

  /** Object of the new tag, or undefined without the tag. */
  tag: string | undefined;

  /** Whether main is the release commit or builds on it. */
  isContained: boolean;

  /** All releases and drafts of the new tag. */
  releases: readonly GitHubRelease[];
};

/** Compare the tag objects, which include the message and the date. */
function compareTag({ tag }: Observed, { tagObject }: SavedPreview): Part {
  if (!tag) {
    return "missing";
  }

  return tag === tagObject ? "equal" : "conflicting";
}

/** Accept later work on main only once the tag shows that the release commit was published. */
function hasReached({ main, isContained }: Observed, commit: string, tag: Part) {
  return main === commit || (isContained && tag === "equal");
}

/** Compare the main branch with the release commit and its parent. */
function compareMain(observed: Observed, { source, commit }: SavedPreview, tag: Part): Part {
  const isBefore = observed.main === source;
  if (isBefore) {
    return "missing";
  }

  return hasReached(observed, commit, tag) ? "equal" : "conflicting";
}

/** Compare every release of the tag with the approved title, notes and visibility. */
function compareRelease({ releases }: Observed, { title, notes }: SavedPreview): Part {
  /** Compare everything that readers see. */
  function isApproved({ name, body, draft, prerelease }: GitHubRelease) {
    return name === title && body === notes && !draft && !prerelease;
  }

  const isAbsent = releases.length === 0;
  if (isAbsent) {
    return "missing";
  }

  return releases.every(isApproved) ? "equal" : "conflicting";
}

/** Compare GitHub with the approved preview. */
function compareParts(observed: Observed, shown: SavedPreview): Parts {
  const tag = compareTag(observed, shown);

  return {
    main: compareMain(observed, shown, tag),
    tag,
    release: compareRelease(observed, shown),
  };
}

/** Name of one part of the release at GitHub. */
type PartName = keyof Parts;

/** All parts in the order in which a message names them. */
const allParts: readonly PartName[] = ["main", "tag", "release"];

/** List those of the given parts that are in a state, or return an empty string. */
function describeParts(parts: Parts, names: readonly PartName[], state: Part) {
  /** Compare the state of one part. */
  function isInState(name: PartName) {
    return parts[name] === state;
  }

  return names.filter(isInState).join(", ");
}

/** Stop before anything is added next to a foreign tag, commit or release. */
function requireNoConflict(parts: Parts, tag: string) {
  const conflicts = describeParts(parts, allParts, "conflicting");
  if (conflicts) {
    throw Error(`Conflicting publication of ${tag}: GitHub has something else as ${conflicts}`);
  }
}

/** Everything that the steps of one publication share. */
type Publication = {
  /** Saved state of the repository. */
  store: Store;

  /** Files of the saved preview. */
  files: Files;

  /** The approved preview. */
  shown: SavedPreview;

  /** Address of origin that was compared with the preview. The clone gets no other one. */
  url: string;

  /** Access with a token whose account may push. */
  access: Access;
};

/** Check whether main includes the release commit. */
async function containsRelease(clone: string, main: string, { source, commit }: SavedPreview) {
  const isSettled = [source, commit].includes(main);
  if (isSettled) {
    return main === commit;
  }

  // Only the clone receives the foreign commits. The user's checkout stays as it is.
  const result = await run(["git", "fetch", "--quiet", "--no-tags", "origin", mainRef], {
    cwd: clone,
    env: childEnvironment(),
  });

  requireSuccess(result, "git fetch failed");

  // A URL rewrite can lead the fetch to a repository without the main of GitHub. The comparison
  // then fails, and main counts as conflicting.
  return findWithGit(clone, ["merge-base", "--is-ancestor", commit, main]) !== undefined;
}

/** Read the three parts of the release from GitHub. */
async function observeRemote({ files, shown, access }: Publication): Promise<Observed> {
  // A URL rewrite or an SSH alias leads the push and `git ls-remote` elsewhere, while the GitHub
  // Release always goes to the real repository. So GitHub itself has to show both references.
  const main = await findReference(access, mainRef);

  const tag = await findReference(access, `${tagPrefix}${shown.tag}`);

  const releases = await listReleases(access);

  return {
    main,
    tag,
    isContained: main ? await containsRelease(files.repository, main, shown) : false,
    releases: releases.filter(hasTag(shown.tag)),
  };
}

/** Report an approval that no saved preview has. */
function unknownApproval() {
  return Error("Unknown approval: only the latest preview with a passed check can be published");
}

/**
 * Find the preview that the approval belongs to. A preview with a failed check has none, even if
 * its file names one.
 */
function requireKnown(files: Files, approval: string) {
  if (!existsSync(files.preview)) {
    throw unknownApproval();
  }

  const shown = readPreview(files.preview);

  const isKnown = shown.checks.state === "passed" && shown.approval === approval;
  if (!isKnown) {
    throw unknownApproval();
  }

  return shown;
}

/** Compute the digest again from the clone and the notes, or return undefined if they are gone. */
function recomputeDigest(files: Files, shown: SavedPreview) {
  try {
    const recorded = readRecorded(files.repository, shown.tag);

    const { commit, tagObject } = recorded;

    const source = resolveCommit(files.repository, `${commit}^`);

    const objects = readObjects(files.repository, recorded);

    const actual = {
      ...shown,
      source,
      commit,
      tagObject,
      authorship: describeAuthorship(objects),
      messages: describeMessages(objects),
      changelog: changelogDiff(files.repository, source, commit),
    };

    return approvalDigest(actual, readFileSync(files.notes));
  } catch {
    return undefined;
  }
}

/** Check the clone and the saved fields separately against the approval. */
function isAsApproved(files: Files, shown: SavedPreview, approval: string) {
  // The push takes its objects from the saved fields, so a correct clone alone is not enough.
  return (
    recomputeDigest(files, shown) === approval &&
    approvalDigest(shown, readFileSync(files.notes)) === approval
  );
}

/** Recognize an approval whose publication has started. */
function hasStarted({ approved }: Files, approval: string) {
  return existsSync(approved) && readFileSync(approved, "utf8") === approval;
}

/**
 * Give the notes file its approved text back after an interrupted attempt, in which a hook can have
 * changed it. The approval itself proves the text. Before the first attempt nothing is restored, so
 * that changed notes make the preview stale.
 */
function restoreNotes(files: Files, shown: SavedPreview, approval: string) {
  const isRestorable =
    hasStarted(files, approval) && approvalDigest(shown, Buffer.from(shown.notes)) === approval;
  if (isRestorable) {
    writeAtomically(files.notes, shown.notes);
  }
}

/** Stop unless the clone, the saved fields and the notes are still what was approved. */
function requireUnchanged(files: Files, shown: SavedPreview, approval: string) {
  // The saved digest proves nothing, because an edit could have changed it as well.
  const isUnchanged = isAsApproved(files, shown, approval);
  if (!isUnchanged) {
    throw stalePreview("the saved commit, tag or notes changed");
  }
}

/** Connect a saved preview with GitHub. */
async function openPublication(
  store: Store,
  files: Files,
  shown: SavedPreview,
): Promise<Publication> {
  // Origin can change during the publication, so every later step uses this one reading.
  const url = originUrl(store.root);

  const isSameRepository = repositoryOf(url) === shown.repository;
  if (!isSameRepository) {
    throw stalePreview("origin points to another repository");
  }

  return {
    store,
    files,
    shown,
    url,
    access: await openAccess(store, shown.repository),
  };
}

/** Stop unless the checkout is still the one that was previewed. */
function requireSameCheckout(root: string, source: string) {
  try {
    requireMain(root);

    requireClean(root);
  } catch (error) {
    throw stalePreview(messageOf(error), error);
  }

  const isSame = resolveCommit(root, "HEAD") === source;
  if (!isSame) {
    throw stalePreview("HEAD of the checkout moved");
  }
}

/** Stop the first attempt if the checkout or main at GitHub moved after the preview. */
function requireSameStart({ store, shown }: Publication, { main }: Observed) {
  requireSameCheckout(store.root, shown.source);

  const isSame = main === shown.source;
  if (!isSame) {
    throw stalePreview("main at GitHub moved");
  }
}

/**
 * Report a publication of which a part may be public already.
 * @param tag Tag of the release.
 * @param state What is known about GitHub, without a final period.
 * @param reason Message of the failure.
 * @param cause Original error, if there is one.
 * @returns The error, which advises to publish the same approval again.
 */
function interruptedPublication(tag: string, state: string, reason: string, cause?: unknown) {
  const advice = "Publish the same approval again";

  return Error(`Interrupted publication of ${tag}: ${state}. ${advice}. ${reason}`, {
    cause,
  });
}

/** Report a failure after a step that may already have taken effect. */
function unknownOutcome(tag: string, error: unknown) {
  return interruptedPublication(tag, "the state of GitHub is unknown", messageOf(error), error);
}

/**
 * Read GitHub again after a step. The step may already have taken effect, so a failed reading must
 * not look like a refusal that changed nothing.
 */
async function observeAfterStep(publication: Publication) {
  try {
    return await observeRemote(publication);
  } catch (error) {
    throw unknownOutcome(publication.shown.tag, error);
  }
}

/** Check whether the notes file holds the approved text. A missing file does not. */
function holdsNotes(path: string, notes: string) {
  try {
    return readFileSync(path).equals(Buffer.from(notes));
  } catch {
    // Whatever a hook put in place of the file must not hide why the publication stopped.
    return false;
  }
}

/** Say that the notes file differs from the approved notes, or return an empty string. */
function describeNotes({ notes: path }: Files, { notes }: SavedPreview) {
  const difference = "The saved notes.md differs from the approved notes";

  return holdsNotes(path, notes) ? "" : `${difference}, and publishing again restores it`;
}

/**
 * Explain a step after which GitHub lacks something.
 * @param result Outcome of release-it.
 * @param missing Names of the missing parts. If only the release is missing, it was the step with
 * the token that failed.
 * @returns The output of release-it. If GitHub refused the token, the next step comes before it.
 */
function explainStep(result: Finished, missing: string) {
  const output = `release-it: ${reasonOf(result)}`;

  const isRefused =
    missing === "release" && refusedCreation.test(`${result.stderr}\n${result.stdout}`);
  if (!isRefused) {
    return output;
  }

  const problem = 'the token needs the permission "Contents: write"';

  const advice = "Log in with such a token and publish the same approval again";

  return `GitHub refused to create the release: ${problem}. ${advice}. ${output}`;
}

/** Reread GitHub after a step and stop unless the named parts have arrived. */
async function confirmParts(
  publication: Publication,
  names: readonly PartName[],
  result: Finished,
) {
  const { files, shown } = publication;

  const observed = await observeAfterStep(publication);

  const parts = compareParts(observed, shown);

  requireNoConflict(parts, shown.tag);

  // The exit status proves nothing: a lost reply fails after success, and a missing token does not
  // fail at all.
  const missing = describeParts(parts, names, "missing");
  if (missing) {
    // The output comes last, because the command line shortens a long message at its end.
    const reasons = [describeNotes(files, shown), explainStep(result, missing)];

    const reason = reasons.filter(Boolean).join(". ");

    throw interruptedPublication(shown.tag, `GitHub lacks ${missing}`, reason);
  }

  return observed;
}

/**
 * Map the approved objects to the references that GitHub lacks. For a push Git first looks for a
 * reference with the name of the source, even if the source is a full ID, and a hook or a process
 * left over from the check can create one. No reference name can contain `^`, so Git always reads
 * these sources as objects. Nothing here can force or delete a reference. The repository of each
 * attempt is new and has no other refspecs, and `pushSettings` keeps Git from adding other tags.
 */
function missingRefs({ main, tag }: Parts, shown: SavedPreview) {
  const refs = [
    {
      object: `${shown.commit}^{commit}`,
      name: mainRef,
      part: main,
    },
    {
      object: `${shown.tagObject}^{tag}`,
      name: `${tagPrefix}${shown.tag}`,
      part: tag,
    },
  ];

  /** Leave out what GitHub already has. */
  function toRefspec({ object, name, part }: (typeof refs)[number]) {
    return part === "missing" ? [`${object}:${name}`] : [];
  }

  return refs.flatMap(toRefspec);
}

/**
 * Limit the next push to the given references. Values of earlier attempts are gone, because each
 * attempt starts with a new repository.
 */
function selectRefs(clone: string, refspecs: readonly string[]) {
  for (const refspec of refspecs) {
    git(clone, ["config", "--add", "remote.origin.push", refspec]);
  }
}

/** Push the selected references with the hooks of the checkout. */
async function pushSelected({ store, files, shown }: Publication) {
  /** Start the push, which runs hooks of the user, so this process gets no token. */
  function push() {
    return runReleaseIt(store, {
      directory: files.repository,
      settings: pushSettings(),
      args: [],
      env: childEnvironment(),
    });
  }

  /** Push and drop a result that a hook wrote, because only `finishPublication` may report one. */
  async function pushWithoutResult() {
    try {
      return await withCheckoutHooks(store.root, files.repository, push);
    } finally {
      discard(files.result);
    }
  }

  try {
    return await pushWithoutResult();
  } catch (error) {
    // The cleanup can fail after the push arrived, so this is no plain refusal.
    throw unknownOutcome(shown.tag, error);
  }
}

/** Stop if main at GitHub is not the release commit that this attempt has just pushed. */
function requirePushedMain({ tag, commit }: SavedPreview, { main }: Observed) {
  const isPushed = main === commit;
  if (!isPushed) {
    const state = `main at GitHub moved on to ${main} right after the push`;

    const reason = "Check the later commits first, because the next attempt accepts them";

    throw interruptedPublication(tag, state, reason);
  }
}

/** Push the commit and the tag as far as GitHub lacks them. */
async function pushMissing(publication: Publication, observed: Observed) {
  const { files, shown, access } = publication;

  const parts = compareParts(observed, shown);

  const refspecs = missingRefs(parts, shown);

  const hasArrived = refspecs.length === 0;
  if (hasArrived) {
    return observed;
  }

  selectRefs(files.repository, refspecs);

  const result = withoutToken(await pushSelected(publication), access.token);

  const confirmed = await confirmParts(publication, ["main", "tag"], result);

  // Commits that follow the push at once can come from a hook, and nobody has approved them. If
  // main had arrived before this attempt, later work on it is nothing unusual.
  const hasPushedMain = parts.main === "missing";
  if (hasPushedMain) {
    requirePushedMain(shown, confirmed);
  }

  return confirmed;
}

/** Tell release-it which GitHub repository gets the release, and keep its fetch local. */
function configureRelease(directory: string, repository: string) {
  const settings = {
    // release-it fetches first. From this remote it reads only the repository itself.
    "branch.main.remote": ".",
    "remote.origin.url": `https://github.com/${repository}.git`,
  };

  for (const [key, value] of Object.entries(settings)) {
    gitIsolated(directory, ["config", key, value]);
  }
}

/** Fill an empty directory with a repository of the approved commit, tag and notes alone. */
function buildReleaseRepository(clone: string, directory: string, shown: SavedPreview) {
  fillRepository(clone, directory, {
    main: shown.commit,
    refspecs: [tagRefspec(shown)],
  });

  configureRelease(directory, shown.repository);

  writePrivate(join(directory, notesFile), shown.notes);
}

/** Run the only step with the token in a new repository of its own, which is gone afterwards. */
function runReleaseStep({ store, files, shown, access }: Publication) {
  /** Build the repository and create the GitHub Release from it. */
  async function releaseFrom(directory: string) {
    buildReleaseRepository(files.repository, directory, shown);

    return runReleaseIt(store, {
      directory,
      settings: releaseSettings(),
      args: [],
      env: {
        // Git would hand the token to every hook and program that the user's settings name.
        ...isolatedEnvironment(),
        GITHUB_TOKEN: access.token,
      },
    });
  }

  return withNewDirectory(store, releaseFrom);
}

/** Create the GitHub Release and report every failure around that step as an interruption. */
async function createRelease(publication: Publication) {
  try {
    return await runReleaseStep(publication);
  } catch (error) {
    // The commit and the tag are public already, so this is no plain refusal.
    throw unknownOutcome(publication.shown.tag, error);
  }
}

/** Create the GitHub Release from the approved preview unless it exists. */
async function releaseMissing(publication: Publication, observed: Observed) {
  const { shown, access } = publication;

  const isMissing = compareRelease(observed, shown) === "missing";
  if (!isMissing) {
    return observed;
  }

  const result = withoutToken(await createRelease(publication), access.token);

  // Somebody can move the branch or delete the tag while release-it runs.
  return confirmParts(publication, allParts, result);
}

/** Say where main is if it has moved on beyond the release, or add nothing. */
function noticeOf({ commit }: SavedPreview, { main }: Observed): Pick<Published, "notice"> {
  const hasLaterCommits = main !== commit;
  if (!hasLaterCommits) {
    return {};
  }

  const state = `main at GitHub has later commits and is at ${main}`;

  return {
    notice: `${state}. The release contains ${commit}`,
  };
}

/** Describe the published release with the address that GitHub gave it. */
function describePublished(shown: SavedPreview, observed: Observed): Published {
  const [release] = observed.releases;
  if (!release) {
    throw Error(`Interrupted publication of ${shown.tag}: GitHub lacks the release`);
  }

  return {
    state: "published",
    repository: shown.repository,
    version: versionOf(shown.tag),
    tag: shown.tag,
    commit: shown.commit,
    tagObject: shown.tagObject,
    url: addressOf(release, shown.repository),
    ...noticeOf(shown, observed),
  };
}

/**
 * Restore the approved notes, save the result and then take the clone away, which makes the result
 * count. After a crash in between, the same approval is published again, finds all parts at GitHub
 * and adds nothing.
 */
function saveResult({ store, files, shown }: Publication, result: Published) {
  // A hook can have changed the file during the push, and it has to show what is public.
  writeAtomically(files.notes, shown.notes);

  writeAtomically(files.result, JSON.stringify(result));

  // A half-deleted clone in the old place could be neither published again nor cancelled.
  discard(setAside(store, files.repository));
}

/** Report the complete release and save its result, so that a repeat needs no contact to GitHub. */
function finishPublication(publication: Publication, observed: Observed) {
  const { shown } = publication;

  const result = describePublished(shown, observed);

  try {
    saveResult(publication, result);
  } catch (error) {
    // Everything is public already, so this is no plain refusal.
    const state = "GitHub has every part, but the result could not be saved";

    throw interruptedPublication(shown.tag, state, messageOf(error), error);
  }

  return result;
}

/** Return the saved result of a finished publication without contacting GitHub. */
function repeatResult(files: Files) {
  return decodeResult(readFileSync(files.result, "utf8"));
}

/** Check everything that must hold before the first effect of an attempt. */
async function startPublication(publication: Publication) {
  const { store, files, shown, url } = publication;

  // `requireUnchanged` has compared these values with the approval.
  await renewRepository(store, files.repository, {
    main: shown.commit,
    refspecs: [sourceRefspec(shown.source), tagRefspec(shown)],
  });

  // The digest covers the entry and the commit, but it does not show that the two belong together.
  requireExpectedRelease(files.repository, shown.source, shown, shown.entry);

  configureClone(store.root, files.repository, url);

  const observed = await observeRemote(publication);

  if (!existsSync(files.approved)) {
    requireSameStart(publication, observed);
  }

  requireNoConflict(compareParts(observed, shown), shown.tag);

  return observed;
}

/** Publish the approved preview, or complete an earlier attempt. */
async function publishStore(store: Store, approval: string) {
  const files = filesOf(store.current);

  const shown = requireKnown(files, approval);

  if (isFinished(files)) {
    return repeatResult(files);
  }

  restoreNotes(files, shown, approval);

  requireUnchanged(files, shown, approval);

  const publication = await openPublication(store, files, shown);

  const before = await startPublication(publication);

  // A crash during the push may leave parts at GitHub. Without this marker the next preview could
  // replace the only copy of the approved commit and tag.
  writeAtomically(files.approved, approval);

  const pushed = await pushMissing(publication, before);

  const released = await releaseMissing(publication, pushed);

  return finishPublication(publication, released);
}

/** Recognize a release of which readers can already see something. */
function isPartlyPublished({ isContained }: Observed, { tag, release }: Parts) {
  return isContained || tag === "equal" || release === "equal";
}

/** Stop if any part of an interrupted publication has arrived at GitHub. */
async function requireUnpublished(store: Store, files: Files) {
  const shown = readPreview(files.preview);

  const observed = await observeRemote(await openPublication(store, files, shown));

  if (isPartlyPublished(observed, compareParts(observed, shown))) {
    throw Error(`Already published: a part of ${shown.tag} is at GitHub. Publish it again`);
  }
}

/** Recognize a state without a preview that waits for publication. */
function hasNothingToCancel(files: Files) {
  return !existsSync(files.preview) || isFinished(files);
}

/** Drop the saved preview with its approval. */
async function cancelStore(store: Store): Promise<Cancellation> {
  const files = filesOf(store.current);

  if (hasNothingToCancel(files)) {
    return {
      state: "nothing",
    };
  }

  if (existsSync(files.approved)) {
    await requireUnpublished(store, files);
  }

  dropPreview(store);

  return {
    state: "cancelled",
  };
}

/**
 * Check that the checkout can be released and suggest a version. This changes neither the checkout
 * nor GitHub.
 * @param root Any directory inside the repository.
 * @param options Other settings than the defaults.
 * @returns The facts for a decision, or the approved release that has to be completed first. A
 * missing precondition throws.
 */
export async function prepare(root: string, options: Options = {}): Promise<Preparation> {
  return withStore(root, options, prepareStore);
}

/**
 * Build and check the release in a private clone. This changes neither the checkout nor GitHub. An
 * accepted request drops the saved preview of the repository, even if the build then fails.
 * @param root Any directory inside the repository.
 * @param request Parsed JSON with the version decision and the changes.
 * @param options Other settings than the defaults.
 * @returns The exact release. Its approval is null if the check failed. An invalid request, a
 * missing precondition and an unfinished release throw.
 */
export async function preview(
  root: string,
  request: unknown,
  options: Options = {},
): Promise<Preview> {
  const checked = readRequest(request);

  /** Use the request while the saved state is locked. */
  function createFromRequest(store: Store) {
    return createPreview(store, checked);
  }

  return withStore(root, options, createFromRequest);
}

/**
 * Publish exactly the approved preview. After an interruption the same call adds only what GitHub
 * still lacks, and after a success it returns the same result without any effect.
 * @param root Any directory inside the repository.
 * @param approval Digest from the preview.
 * @param options Other settings than the defaults.
 * @returns The release as GitHub shows it. An unknown approval, a changed input, a conflict and an
 * incomplete publication throw.
 */
export async function publish(
  root: string,
  approval: string,
  options: Options = {},
): Promise<Published> {
  /** Use the approval while the saved state is locked. */
  function publishWithApproval(store: Store) {
    return publishStore(store, approval);
  }

  return withStore(root, options, publishWithApproval);
}

/**
 * Drop the saved preview, so that its approval is no longer valid.
 * @param root Any directory inside the repository.
 * @param options Other settings than the defaults.
 * @returns Whether there was anything to drop. A release that is partly at GitHub throws.
 */
export async function cancel(root: string, options: Options = {}): Promise<Cancellation> {
  return withStore(root, options, cancelStore);
}

/** Describe the command line after a mistake. */
function usageError() {
  return Error(
    "Expected `prepare`, `preview <request.json>`, `publish <approval>` or `cancel`, nothing else",
  );
}

/** Stop unless the command has exactly the expected number of arguments. */
function requireCount(args: readonly string[], count: number) {
  const isExpected = args.length === count;
  if (!isExpected) {
    throw usageError();
  }
}

/** Read the request file. A JSON error could quote a secret, so its message is left out. */
function readRequestFile(path: string): unknown {
  const content = readFileSync(path, "utf8");

  try {
    return JSON.parse(content);
  } catch {
    throw Error("Invalid request: the file does not hold valid JSON");
  }
}

/** Handle `prepare` for the current directory. */
async function runPrepare(args: readonly string[]) {
  requireCount(args, 0);

  return prepare(process.cwd());
}

/** Handle `preview <request.json>`. A failed check prints its result and fails the command. */
async function runPreview(args: readonly string[]) {
  requireCount(args, 1);

  const [file = ""] = args;

  const shown = await preview(process.cwd(), readRequestFile(file));

  if (!shown.approval) {
    process.exitCode = 1;
  }

  return shown;
}

/** Handle `publish <approval>` for the current directory. */
async function runPublish(args: readonly string[]) {
  requireCount(args, 1);

  const [approval = ""] = args;

  return publish(process.cwd(), approval);
}

/** Handle `cancel` for the current directory. */
async function runCancel(args: readonly string[]) {
  requireCount(args, 0);

  return cancel(process.cwd());
}

/** Handler of one command, which receives the arguments after the name. */
type Handler = (args: readonly string[]) => Promise<unknown>;

const handlers: ReadonlyMap<string, Handler> = new Map<string, Handler>([
  ["prepare", runPrepare],
  ["preview", runPreview],
  ["publish", runPublish],
  ["cancel", runCancel],
]);

/** Run the requested command. */
async function runCommand([name = "", ...args]: readonly string[]) {
  const handler = handlers.get(name);
  if (!handler) {
    throw usageError();
  }

  return handler(args);
}

/** Print the result as JSON, or the reason for a failure as one line. */
async function main() {
  try {
    console.log(JSON.stringify(await runCommand(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(oneLine(messageOf(error)));

    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
