import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema as S } from "effect";
import { jsonDigest } from "../digest.ts";
import { launchArguments } from "../launch.ts";

/** What release-it could say about the range. */
type State =
  /** The tool suggested a version. */
  | "proposed"
  /** The tool worked but found no commit that calls for a version. */
  | "no-signal"
  /** The candidate is the base release itself, so there is nothing to release. */
  | "no-release";

/** Rules that decide which increments the base allows. */
type Policy =
  /** Below 1.0.0 an incompatible change raises the minor version, any other the patch version. */
  | "pre-1.0"
  /** From 1.0.0 on, plain SemVer applies. */
  | "stable";

/** Part of the version that a release raises by one. */
type Increment =
  /** Raise the last number. */
  | "patch"
  /** Raise the middle number and reset the last one. */
  | "minor"
  /** Raise the first number and reset the others. Never allowed below 1.0.0. */
  | "major";

/** How the final version relates to the suggestion. */
type Outcome =
  /** The agent kept the suggested version. */
  | "accepted"
  /** The agent replaced the suggested version. */
  | "overridden"
  /** The tool had no signal, so the version rests on the agent's evidence alone. */
  | "agent-only";

/** Release that the range starts from. */
type Base = {
  /** Tag name, such as `v1.2.3`. */
  tag: string;

  /** Full SHA of the tagged commit, not of an annotated tag object. */
  commit: string;

  /** Tag name without the leading `v`. */
  version: string;
};

/** A version that is exactly one allowed increment above the base. */
type Suggestion = {
  /** Canonical `MAJOR.MINOR.PATCH`. */
  version: string;

  /** Part of the base version that this version raises. */
  increment: Increment;
};

/** Everything the suggestion rests on. */
type Inputs = {
  /** Installed versions of the packages that make the suggestion. */
  packages: {
    /** Version of the release tool. */
    "release-it": string;

    /** Version of the plugin that reads commit subjects. */
    "@release-it/conventional-changelog": string;
  };

  /** Every commit of the range with merged branches, oldest first and the candidate last. */
  commits: {
    /** Full commit SHA. */
    commit: string;

    /** First paragraph of the message on one line, with or without a prefix. */
    subject: string;
  }[];

  /** Difference between the two trees, ordered by path. A rename is a removal and an addition. */
  files: {
    /** Git status letter: `A`, `M`, `D` or `T`. */
    status: string;

    /** Path from the repository root. */
    path: string;
  }[];
};

/** A suggested version with its inputs. Equal inputs give an equal proposal. */
export type Proposal = {
  /** Tells a suggestion, a missing signal and an empty range apart. */
  state: State;

  /** Highest stable release that the candidate reaches. */
  base: Base;

  /** Full SHA of the commit to release. */
  candidate: string;

  /** Rules that follow from the base version. */
  policy: Policy;

  /** The tool's version, or null unless the state is `proposed`. */
  suggestion: Suggestion | null;

  /** What the reviewing agent has to inspect. */
  inputs: Inputs;

  /** Lowercase SHA-256 over all other fields. A decision names it. */
  digest: string;
};

/** Settings that a caller may leave out. */
type Options = {
  /** Any commit name, `HEAD` by default. */
  candidate?: string;

  /** Command that replaces the installed release-it, placed before the flags. */
  tool?: readonly string[];
};

/** Text with at least one visible character. */
export const text = S.NonEmptyString.check(S.isPattern(/\S/u));

/** One line that the reviewing agent cites as a reason. */
const Citation = S.Struct({
  /** Path exactly as the proposal lists it. */
  path: text,

  /** Line number, counted from one. */
  line: S.Int,

  /** Tree that holds the line. Absent means the candidate. */
  side: S.optionalKey(
    S.Literals([
      /** The line exists after the change. */
      "candidate",
      /** The line existed before the change. */
      "base",
    ]),
  ),

  /** What the change at this line means for users of the code. */
  impact: text,
});

/** The file that the reviewing agent writes. */
export const Decision = S.Struct({
  /** Digest of the proposal that the agent reviewed. */
  proposal: text,

  /** Final version without a leading `v`. The policy check comes later. */
  version: text,

  /** Why this version fits the actual changes. */
  rationale: text,

  /** Cited lines. Only an accepted suggestion can do without them. */
  evidence: S.Array(Citation),
});

/** A cited line with its side always filled in. */
type Evidence = Required<typeof Citation.Type>;

/** The final version next to the original suggestion and the reasons. */
export type Release = {
  /** How the version relates to the suggestion. */
  outcome: Outcome;

  /** Release that the range starts from. */
  base: Base;

  /** Full SHA of the commit to release. */
  candidate: string;

  /** Rules that the version satisfies. */
  policy: Policy;

  /** The tool's original version, or null when it had no signal. */
  suggestion: Suggestion | null;

  /** Final version, `MAJOR.MINOR.PATCH`. */
  version: string;

  /** Part of the base version that the final version raises. */
  increment: Increment;

  /** Name for the future tag. This module never creates it. */
  tag: string;

  /** The agent's reason in its own words. */
  rationale: string;

  /** Cited lines, each checked against the repository. */
  evidence: Evidence[];

  /** Digest of the reviewed proposal. */
  proposal: string;
};

/** The part of a package manifest that a proposal reports. */
const Manifest = S.Struct({
  /** Installed version. */
  version: text,
});

/** Reject misspelled fields instead of ignoring them. */
const decodeDecision = S.decodeUnknownSync(Decision, {
  onExcessProperty: "error",
});

const decodeManifest = S.decodeUnknownSync(Manifest);

const requireInstalled = createRequire(import.meta.url);

const plugin = "@release-it/conventional-changelog";

/** The installed release-it, started without the settings files of a foreign directory. */
export const installedTool: readonly string[] = [
  process.execPath,
  ...launchArguments,
  fileURLToPath(new URL("../node_modules/release-it/bin/release-it.js", import.meta.url)),
];

/** Time in milliseconds after which a hanging tool counts as failed. */
const toolTimeout = 60_000;

/** Largest Git output in bytes, enough for the file list of a long range. */
const outputLimit = 64 * 1024 * 1024;

/** A tag that marks a stable release. Leading zeros and prerelease parts do not match. */
const releaseTag = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;

/** A complete object name, for SHA-1 and SHA-256 repositories. */
const fullSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/** Forms of the tokens that GitHub issues. */
export const tokenForm = /gh[opsur]_\w{20,}|github_pat_\w{20,}/u;

/** The same forms for a replacement. With the flag `g`, `test` would remember a position. */
const tokenForms = new RegExp(tokenForm, `${tokenForm.flags}g`);

/** Text that a reader sees in the place of a token. */
const tokenMark = "[hidden]";

/**
 * Keep Git from downloading missing objects and from honoring local object replacements and grafts.
 * Without a graft file in the environment Git would read `.git/info/grafts`. The path here lies
 * below a file, so it cannot exist and Git finds no grafts.
 */
const strictGit = {
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_GRAFT_FILE: "/dev/null/none",
};

/**
 * Unset what a Git hook or a shell hands on, because these variables outrank the directory of a
 * call.
 */
const givenRepository = {
  // Without a file option, `git config` reads and writes the file that this variable names.
  GIT_CONFIG: undefined,
  GIT_DIR: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
  GIT_SHALLOW_FILE: undefined,
};

/**
 * Read the reason out of a caught value.
 * @param error Anything that a `throw` can carry.
 * @returns The message of an error, or the value itself as text.
 */
export function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** Turn a missing variable into an empty string, like a blank one. */
function trimmed(value: string | undefined) {
  return value?.trim() ?? "";
}

/** Read the tokens that the environment offers, the preferred one first. */
export function environmentTokens() {
  return [process.env.GITHUB_TOKEN, process.env.GH_TOKEN].map(trimmed).filter(Boolean);
}

/**
 * Remove a token from text that may be shown or saved.
 * @param value Output or message of another program.
 * @param token Token to hide, not empty.
 * @returns The text with every copy of the token replaced.
 */
export function hide(value: string, token: string) {
  return value.replaceAll(token, tokenMark);
}

/**
 * Remove the tokens of the environment and everything that has the form of a GitHub token. A hook
 * or a helper of the user can print a token that no variable holds.
 * @param value Complete output of another program. A shortened token would no longer match.
 * @returns The text with every recognized token replaced.
 */
function hideTokens(value: string) {
  return environmentTokens().reduce(hide, value).replace(tokenForms, tokenMark);
}

/**
 * Fold text into one short line without tokens that can follow a reason.
 * @param value Output of another program, possibly with line breaks and control characters.
 * @returns At most 500 characters, with every run of blanks and control characters as one space.
 */
export function oneLine(value: string) {
  return hideTokens(value)
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim()
    .slice(0, 500);
}

/** Explain on one line why a process did not succeed. */
function explainFailure({ error, signal, status, stderr }: SpawnSyncReturns<string>) {
  if (error) {
    return oneLine(error.message);
  }

  // A silent failure still needs a reason that a reader can search for.
  return oneLine(stderr) || `ended with ${signal ?? `status ${status}`}`;
}

/** Read the environment at call time, because callers may change it while the process runs. */
export function sourceEnvironment(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...givenRepository,
    ...strictGit,
    // Even a local Git call can run the user's hooks, which have no use for a token.
    GITHUB_TOKEN: undefined,
    GH_TOKEN: undefined,
  };
}

/** Leave out every variable that could carry a token or personal Git settings. */
function isolatedEnvironment(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    ...strictGit,
  };
}

/** Run Git without a shell and leave the judgement of its status to the caller. */
function runGit(directory: string, args: readonly string[], env: NodeJS.ProcessEnv) {
  return spawnSync("git", args, {
    cwd: directory,
    encoding: "utf8",
    env,
    maxBuffer: outputLimit,
  });
}

/** Run Git and return its exact output. A failure keeps Git's own message. */
export function git(directory: string, args: readonly string[], env = sourceEnvironment()) {
  const result = runGit(directory, args, env);
  if (result.status !== 0) {
    throw Error(`git ${args[0]} failed: ${explainFailure(result)}`);
  }

  return result.stdout;
}

/** Ask Git for something that may not exist. A failure gives undefined. */
export function findWithGit(directory: string, args: readonly string[]) {
  const { status, stdout } = runGit(directory, args, sourceEnvironment());

  return status === 0 ? stdout : undefined;
}

/** Stop on a shallow clone, whose range could silently miss commits and tags. */
function requireCompleteHistory(root: string) {
  const shallow = git(root, ["rev-parse", "--is-shallow-repository"]).trim();
  if (shallow === "true") {
    throw Error("Incomplete history: run `git fetch --unshallow --tags`, then propose again");
  }
}

/** Turn any commit name into its full SHA. */
export function resolveCommit(root: string, name: string) {
  const request = ["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`];

  const sha = findWithGit(root, request)?.trim() ?? "";

  // An exclusion such as `^main` resolves too, but Git prints it with the caret.
  if (!fullSha.test(sha)) {
    throw Error(`Unknown commit: ${name}`);
  }

  return sha;
}

/**
 * Split a canonical version into numbers.
 * @param version Text of the form `MAJOR.MINOR.PATCH`.
 * @returns The three numbers in the same order.
 */
function versionNumbers(version: string) {
  return version.split(".").map(Number);
}

/** Order versions by number, because text order puts 1.9.0 above 1.10.0. */
function compareVersions(left: string, right: string) {
  const [major = 0, minor = 0, patch = 0] = versionNumbers(left);

  const [otherMajor = 0, otherMinor = 0, otherPatch = 0] = versionNumbers(right);

  return major - otherMajor || minor - otherMinor || patch - otherPatch;
}

/** Recognize a stable release among all tag names. */
export function isReleaseTag(name: string) {
  return releaseTag.test(name);
}

/** Drop the leading `v` of a release tag. */
export function versionOf(tag: string) {
  return tag.slice(1);
}

/** Find the highest stable version among the tags that the candidate reaches. */
function highestRelease(root: string, candidate: string) {
  const format = "--format=%(refname:lstrip=2)";

  // Git does not allow line breaks in tag names, so lines are safe to split.
  const tags = git(root, ["for-each-ref", `--merged=${candidate}`, format, "refs/tags"]);

  return tags.split("\n").filter(isReleaseTag).map(versionOf).sort(compareVersions).at(-1);
}

/** Describe the release that the range starts from. */
function findBase(root: string, candidate: string): Base {
  const version = highestRelease(root, candidate);
  if (version === undefined) {
    throw Error(
      `No release tag such as v1.2.3 is reachable from ${candidate}. ` +
        "If the remote has one, run `git fetch --tags`",
    );
  }

  const tag = `v${version}`;

  return {
    tag,
    commit: resolveCommit(root, `refs/tags/${tag}`),
    version,
  };
}

/** Read one record of a SHA, a space and a subject that may be empty. */
function parseCommit(record: string) {
  const end = record.indexOf(" ");

  return {
    commit: record.slice(0, end),
    subject: record.slice(end + 1),
  };
}

/** List the whole range. Following only first parents would hide merged work. */
export function listCommits(root: string, base: string, candidate: string) {
  const order = ["--topo-order", "--reverse"];

  // Personal log settings could otherwise add signatures or change the encoding.
  const output = ["-z", "--no-show-signature", "--encoding=UTF-8", "--format=%H %s"];

  const records = git(root, ["log", ...order, ...output, `${base}..${candidate}`, "--"]);

  return records.split("\0").filter(Boolean).map(parseCommit);
}

/** Order files by code unit, so that the digest does not depend on a locale. */
function compareFiles(left: Inputs["files"][number], right: Inputs["files"][number]) {
  if (left.path === right.path) {
    return 0;
  }

  return left.path < right.path ? -1 : 1;
}

/** Compare the two trees and leave the index and the working files out of it. */
function listFiles(root: string, base: string, candidate: string) {
  // A submodule can ask Git to hide its changes, which would make this list incomplete.
  const scope = ["-r", "--no-renames", "--ignore-submodules=none"];

  const output = git(root, ["diff-tree", "-z", "--name-status", ...scope, base, candidate, "--"]);

  const fields = output.split("\0");

  const files: Inputs["files"] = [];

  // Git ends every field with NUL, so the last part of the split is always empty.
  for (let index = 0; index < fields.length - 1; index += 2) {
    const [status = "", path = ""] = fields.slice(index, index + 2);

    files.push({
      status,
      path,
    });
  }

  return files.sort(compareFiles);
}

/** Read the version of a package from its installed manifest. */
function installedVersion(name: string) {
  return decodeManifest(requireInstalled(`${name}/package.json`)).version;
}

/** Collect what the tool and the reviewing agent look at. */
function collectInputs(root: string, base: string, candidate: string): Inputs {
  return {
    packages: {
      "release-it": installedVersion("release-it"),
      [plugin]: installedVersion(plugin),
    },
    commits: listCommits(root, base, candidate),
    files: listFiles(root, base, candidate),
  };
}

/** Choose the rules for the next version. */
function policyFor(version: string): Policy {
  return version.startsWith("0.") ? "pre-1.0" : "stable";
}

/** List every version that may follow the base. */
function allowedSteps(base: string): Suggestion[] {
  const [major = 0, minor = 0, patch = 0] = versionNumbers(base);

  const withinMajor: Suggestion[] = [
    {
      version: `${major}.${minor}.${patch + 1}`,
      increment: "patch",
    },
    {
      version: `${major}.${minor + 1}.0`,
      increment: "minor",
    },
  ];

  // Leaving 0.x is the owner's own decision, so no step leads to 1.0.0.
  if (policyFor(base) === "pre-1.0") {
    return withinMajor;
  }

  return [
    ...withinMajor,
    {
      version: `${major + 1}.0.0`,
      increment: "major",
    },
  ];
}

/** Find the allowed step to a version, or undefined when the policy has none. */
function stepTo(base: string, version: string) {
  /** Compare the exact text, so `2.0` and `02.0.0` never pass for a canonical version. */
  function isRequested(step: Suggestion) {
    return step.version === version;
  }

  return allowedSteps(base).find(isRequested);
}

/** Choose how the plugin turns commit subjects into an increment. */
function presetFor(policy: Policy) {
  const name = "conventionalcommits";

  if (policy === "stable") {
    return {
      name,
    };
  }

  // Without this option an incompatible change in 0.x would jump to 1.0.0.
  return {
    name,
    preMajor: true,
  };
}

/** Switch off everything in release-it that writes, tags or publishes. */
function toolSettings(policy: Policy) {
  return {
    git: {
      requireCleanWorkingDir: false,
      requireUpstream: false,
      push: false,
      commit: false,
      tag: false,
      changelog: false,
    },
    npm: false,
    github: {
      release: false,
    },
    gitlab: {
      release: false,
    },
    plugins: {
      [plugin]: {
        preset: presetFor(policy),
      },
    },
  };
}

/** Build a bare repository that holds one tag and one branch and borrows all objects. */
function prepareRepository(root: string, workspace: string, base: Base, candidate: string) {
  const repository = join(workspace, "repository.git");

  const env = isolatedEnvironment(workspace);

  git(workspace, ["init", "--quiet", "--bare", "--initial-branch=candidate", repository], env);

  // A clone would bring foreign branches and tags, and a remote that release-it fetches from.
  const objects = git(root, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]);

  writeFileSync(join(repository, "objects/info/alternates"), objects);

  git(repository, ["update-ref", "refs/heads/candidate", candidate], env);

  git(repository, ["update-ref", `refs/tags/${base.tag}`, base.commit], env);

  return repository;
}

/** Run the tool away from the user's files, settings and tokens, and return what it prints. */
function runTool(command: readonly string[], repository: string, home: string) {
  const [program = "", ...args] = command;

  const result = spawnSync(program, args, {
    cwd: repository,
    encoding: "utf8",
    env: isolatedEnvironment(home),
    stdio: ["ignore", "pipe", "pipe"],
    timeout: toolTimeout,
    killSignal: "SIGKILL",
  });
  if (result.status !== 0) {
    throw Error(`release-it failed: ${explainFailure(result)}`);
  }

  return result.stdout;
}

/** Read the printed version. Blank output means that no commit gave a signal. */
function readSuggestion(output: string, base: string) {
  const printed = output.trim();
  if (printed === "") {
    return null;
  }

  const step = stepTo(base, printed);
  if (!step) {
    throw Error(`release-it gave unexpected output after ${base}: ${oneLine(printed)}`);
  }

  return step;
}

/** Ask the tool for a version inside a directory that disappears afterwards. */
function suggest(root: string, base: Base, candidate: string, tool = installedTool) {
  const workspace = mkdtempSync(join(realpathSync(tmpdir()), "tessera-version-"));

  try {
    const repository = prepareRepository(root, workspace, base, candidate);

    const settings = join(workspace, "release-it.json");

    writeFileSync(settings, JSON.stringify(toolSettings(policyFor(base.version))));

    const command = [...tool, "--ci", "--release-version", "--config", settings];

    return readSuggestion(runTool(command, repository, workspace), base.version);
  } finally {
    rmSync(workspace, {
      recursive: true,
      force: true,
    });
  }
}

/** The facts that every proposal states, whatever the tool says. */
type Range = Pick<Proposal, "base" | "candidate" | "policy" | "inputs">;

/** Add the digest that a decision has to name. */
function seal(content: Omit<Proposal, "digest">): Proposal {
  return {
    ...content,
    digest: jsonDigest(content),
  };
}

/** Report that the candidate adds nothing to the base release. */
function noRelease(range: Range) {
  return seal({
    state: "no-release",
    ...range,
    suggestion: null,
  });
}

/** Report that the version is up to the reviewing agent. */
function noSignal(range: Range) {
  return seal({
    state: "no-signal",
    ...range,
    suggestion: null,
  });
}

/** Report the version that the tool suggests. */
function proposed(range: Range, suggestion: Suggestion) {
  return seal({
    state: "proposed",
    ...range,
    suggestion,
  });
}

/**
 * Suggest the next version from the commits since the last release. This only reads the repository:
 * it creates no tag, contacts no remote and publishes nothing.
 * @param root Any directory inside the repository.
 * @param options Another candidate than `HEAD`, or another tool.
 * @returns The suggestion with its inputs. A missing signal and an empty range are results. An
 * incomplete history, a missing tag or commit and a failing tool throw.
 */
export function propose(root: string, options: Options = {}): Proposal {
  requireCompleteHistory(root);

  const candidate = resolveCommit(root, options.candidate ?? "HEAD");

  const base = findBase(root, candidate);

  const range: Range = {
    base,
    candidate,
    policy: policyFor(base.version),
    inputs: collectInputs(root, base.commit, candidate),
  };

  if (range.inputs.commits.length === 0) {
    return noRelease(range);
  }

  const suggestion = suggest(root, base, candidate, options.tool);

  return suggestion ? proposed(range, suggestion) : noSignal(range);
}

/** Check the shape of a decision before any work starts. */
function readDecision(input: unknown) {
  try {
    return decodeDecision(input);
  } catch (error) {
    throw Error(`Invalid decision: ${oneLine(messageOf(error))}`, {
      cause: error,
    });
  }
}

/** Stop unless the agent reviewed exactly this proposal and it has something to release. */
function requireReviewed(proposal: Proposal, digest: string) {
  if (proposal.digest !== digest) {
    throw Error("Stale proposal: the repository or the tools changed. Propose and review again");
  }

  if (proposal.state === "no-release") {
    throw Error(`No release: ${proposal.candidate} is already ${proposal.base.tag}`);
  }
}

/** Stop unless the version is one allowed step above the base. */
function requireStep(base: string, version: string) {
  const step = stepTo(base, version);
  if (!step) {
    throw Error(`Invalid version: ${version} is not one allowed increment above ${base}`);
  }

  return step;
}

/** Stop if any tag takes the name, including one that the candidate cannot reach. */
function requireFreeTag(root: string, tag: string) {
  const taken = git(root, ["for-each-ref", "--format=%(refname)", `refs/tags/${tag}`]);
  if (taken !== "") {
    throw Error(`${tag} is already tagged in this repository`);
  }
}

/** Compare the final version with the suggestion. */
function outcomeOf(suggestion: Suggestion | null, version: string): Outcome {
  if (suggestion === null) {
    return "agent-only";
  }

  return suggestion.version === version ? "accepted" : "overridden";
}

/** A version that differs from the tool's answer has to rest on cited code. */
function lacksEvidence(outcome: Outcome, evidence: readonly Evidence[]) {
  return outcome !== "accepted" && evidence.length === 0;
}

/** Check whether the range changes a path. */
function changesPath(files: Inputs["files"], path: string) {
  /** Compare exact paths, without resolving `./` or links. */
  function isCited(file: Inputs["files"][number]) {
    return file.path === path;
  }

  return files.some(isCited);
}

/**
 * Count lines the way an editor numbers them.
 * @param content Complete text of a file.
 * @returns The number of lines, where a final line break does not start another one.
 */
function countLines(content: string) {
  const lines = content.split("\n");

  return lines.at(-1) === "" ? lines.length - 1 : lines.length;
}

/** Check a line in a commit. A file that is missing there has no lines. */
function hasLine(root: string, commit: string, { path, line }: Evidence) {
  const content = findWithGit(root, ["cat-file", "blob", `${commit}:${path}`]) ?? "";

  return line >= 1 && line <= countLines(content);
}

/** Stop unless the citation points into the reviewed change. */
function requireCitedLine(root: string, proposal: Proposal, evidence: Evidence) {
  const { path, line, side } = evidence;

  if (!changesPath(proposal.inputs.files, path)) {
    throw Error(`Invalid evidence: the range does not change ${path}`);
  }

  const commit = side === "base" ? proposal.base.commit : proposal.candidate;

  if (!hasLine(root, commit, evidence)) {
    throw Error(`Invalid evidence: ${path} has no line ${line} in the ${side}`);
  }
}

/** Fill in the default side, so that the release states it. */
function withSide({ path, line, side = "candidate", impact }: typeof Citation.Type): Evidence {
  return {
    path,
    line,
    side,
    impact,
  };
}

/** Check every citation, including the optional ones of an accepted version. */
function resolveEvidence(
  root: string,
  proposal: Proposal,
  citations: readonly (typeof Citation.Type)[],
) {
  /** Complete one citation and look up its line. */
  function resolveCitation(citation: typeof Citation.Type) {
    const evidence = withSide(citation);

    requireCitedLine(root, proposal, evidence);

    return evidence;
  }

  return citations.map(resolveCitation);
}

/**
 * Check an agent's decision against the current repository. This creates no tag and publishes
 * nothing.
 * @param root Any directory inside the repository.
 * @param decision Parsed JSON with the proposal digest, version, rationale and evidence.
 * @param options The same options that produced the reviewed proposal.
 * @returns The final version next to the original suggestion. A malformed, stale, disallowed or
 * unsupported decision throws.
 */
export function decide(root: string, decision: unknown, options: Options = {}): Release {
  const request = readDecision(decision);

  const proposal = propose(root, options);

  requireReviewed(proposal, request.proposal);

  const { version, increment } = requireStep(proposal.base.version, request.version);

  const tag = `v${version}`;

  requireFreeTag(root, tag);

  const outcome = outcomeOf(proposal.suggestion, version);

  const evidence = resolveEvidence(root, proposal, request.evidence);
  if (lacksEvidence(outcome, evidence)) {
    throw Error(`Invalid evidence: an ${outcome} version has to cite at least one changed file`);
  }

  return {
    outcome,
    base: proposal.base,
    candidate: proposal.candidate,
    policy: proposal.policy,
    suggestion: proposal.suggestion,
    version,
    increment,
    tag,
    rationale: request.rationale,
    evidence,
    proposal: proposal.digest,
  };
}

/** Describe the command line after a mistake. */
function usageError() {
  return Error("Expected `propose [commit]` or `decide <file> [commit]`");
}

/** Stop on arguments that the command would otherwise ignore. */
function requireNoMore(rest: readonly string[]) {
  if (rest.length > 0) {
    throw usageError();
  }
}

/** Read the decision file. Broken JSON counts as a malformed decision. */
function readDecisionFile(path: string): unknown {
  const content = readFileSync(path, "utf8");

  try {
    return JSON.parse(content);
  } catch (error) {
    throw Error(`Invalid decision: ${oneLine(messageOf(error))}`, {
      cause: error,
    });
  }
}

/** Handle `propose [commit]` for the current directory. */
function runPropose([candidate = "HEAD", ...rest]: readonly string[]) {
  requireNoMore(rest);

  return propose(process.cwd(), {
    candidate,
  });
}

/** Handle `decide <file> [commit]` for the current directory. */
function runDecide([file, candidate = "HEAD", ...rest]: readonly string[]) {
  requireNoMore(rest);

  if (file === undefined) {
    throw usageError();
  }

  return decide(process.cwd(), readDecisionFile(file), {
    candidate,
  });
}

/** Choose the requested command. */
function runCommand([name, ...args]: readonly string[]) {
  if (name === "propose") {
    return runPropose(args);
  }

  if (name === "decide") {
    return runDecide(args);
  }

  throw usageError();
}

/** Print the result as JSON, or the reason for a failure as one line. */
function main() {
  try {
    console.log(JSON.stringify(runCommand(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(oneLine(messageOf(error)));

    process.exitCode = 1;
  }
}

if (import.meta.main) {
  main();
}
