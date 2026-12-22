import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, onTestFinished, test, vi } from "vitest";
import { decide, propose } from "./release-version.ts";

const project = fileURLToPath(new URL("..", import.meta.url));

const command = fileURLToPath(new URL("release-version.ts", import.meta.url));

/** Public module of the base release, with the export `close` on line 5. */
const api = "export function read() {\n  return 1;\n}\n\nexport function close() {}\n";

/** The module after `close` was removed. It has three lines. */
const withoutClose = "export function read() {\n  return 1;\n}\n";

const writer = "export function write() {}\n";

const notes = "How to use the module.\n";

/** One commit that a scenario records. */
type Change = {
  /** Commit subject, with or without a Conventional Commit prefix. */
  readonly subject: string;

  /** New content for each path, where null removes the file. */
  readonly files: Readonly<Record<string, string | null>>;
};

const fix: Change = {
  subject: "fix: correct the value of read",
  files: {
    "api.ts": api.replace("return 1", "return 2"),
  },
};

const feature: Change = {
  subject: "feat: add write",
  files: {
    "write.ts": writer,
  },
};

const incompatible: Change = {
  subject: "feat!: remove close",
  files: {
    "api.ts": withoutClose,
  },
};

/** A subject that claims a fix while the change removes an export. */
const misleading: Change = {
  subject: "fix: simplify the module",
  files: {
    "api.ts": withoutClose,
  },
};

const freeForm: Change = {
  subject: "Support writing",
  files: {
    "write.ts": writer,
  },
};

/** A rename without a prefix, which the proposal lists as a removal and an addition. */
const renaming: Change = {
  subject: "move the notes",
  files: {
    "notes.md": null,
    "guide.md": notes,
  },
};

const removedClose = evidenceAt("api.ts", 5, "base");

/** Cite one line as the reason for a version. */
function evidenceAt(path: string, line: number, side?: "base" | "candidate") {
  return {
    path,
    line,
    side,
    impact: "Callers of this code have to change.",
  };
}

/** Run Git in a directory and require success. */
function git(directory: string, ...args: string[]) {
  const { status, stdout, stderr } = spawnSync("git", args, {
    cwd: directory,
    encoding: "utf8",
    env: process.env,
  });
  if (status !== 0) {
    throw Error(`git ${args.join(" ")} failed: ${stderr}`);
  }

  return stdout.trim();
}

/** Create a directory that disappears with the test. */
function temporaryDirectory() {
  // Git prints resolved paths, and the macOS temporary directory is a link.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tessera-release-")));

  onTestFinished(
    /** Delete every repository of this test. */
    function removeRepositories() {
      rmSync(root, {
        recursive: true,
        force: true,
      });
    },
  );

  return root;
}

/** Point Git, in this process and in the module under test, at private settings. */
function isolateGit(root: string) {
  const settings = join(root, "gitconfig");

  writeFileSync(
    settings,
    "[user]\n\tname = Test\n\temail = test@example.invalid\n[commit]\n\tgpgSign = false\n",
  );

  vi.stubEnv("HOME", root);

  vi.stubEnv("GIT_CONFIG_GLOBAL", settings);

  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
}

/** Write or remove one file of a change. */
function apply(directory: string, [path, content]: [string, string | null]) {
  const target = join(directory, path);
  if (content === null) {
    rmSync(target);

    return;
  }

  mkdirSync(dirname(target), {
    recursive: true,
  });

  writeFileSync(target, content);
}

/** Commit one change and describe it the way a proposal lists it. */
function commit(directory: string, { subject, files }: Change) {
  for (const entry of Object.entries(files)) {
    apply(directory, entry);
  }

  git(directory, "add", "--all");

  git(directory, "commit", "--quiet", "--message", subject);

  return {
    commit: git(directory, "rev-parse", "HEAD"),
    subject,
  };
}

/** Commit several changes, oldest first. */
function commitAll(directory: string, changes: readonly Change[]) {
  /** Record one change on the current branch. */
  function record(change: Change) {
    return commit(directory, change);
  }

  return changes.map(record);
}

/** Create a repository whose first commit carries the given tag. */
function repository(tag = "v1.2.3") {
  const root = temporaryDirectory();

  isolateGit(root);

  const directory = join(root, "repository");

  mkdirSync(directory);

  git(directory, "init", "--quiet", "--initial-branch=main");

  const first = commit(directory, {
    subject: "chore: publish the module",
    files: {
      "api.ts": api,
      "notes.md": notes,
    },
  });

  git(directory, "tag", tag);

  return {
    root,
    directory,
    base: first.commit,
  };
}

/** Tag a commit that the main branch cannot reach. */
function tagSideBranch(directory: string, tag: string) {
  git(directory, "checkout", "--quiet", "-b", "side");

  commit(directory, {
    subject: "chore: work elsewhere",
    files: {
      "side.ts": writer,
    },
  });

  git(directory, "tag", tag);

  git(directory, "checkout", "--quiet", "main");
}

/** Read the installed version of a package, independently of the module under test. */
function installedVersion(name: string) {
  const manifest = readFileSync(join(project, "node_modules", name, "package.json"), "utf8");

  return String(JSON.parse(manifest).version);
}

/** Name the packages that produce a suggestion. */
function installedPackages() {
  return {
    "release-it": installedVersion("release-it"),
    "@release-it/conventional-changelog": installedVersion("@release-it/conventional-changelog"),
  };
}

/** Replace release-it with a script, or with a program that does not exist. */
function replacementTool(root: string, script: string | null) {
  if (script === null) {
    return [join(root, "missing-tool")];
  }

  const path = join(root, "tool.mjs");

  writeFileSync(path, script);

  return [process.execPath, path];
}

/** Read the path of a changed file. */
function pathOf({ path }: ReturnType<typeof propose>["inputs"]["files"][number]) {
  return path;
}

/** Read the subject of a listed commit. */
function subjectOf({ subject }: Pick<Change, "subject">) {
  return subject;
}

/** Write a decision the way the reviewing agent would, as JSON without absent fields. */
function written(decision: unknown): unknown {
  return JSON.parse(JSON.stringify(decision));
}

/** Build a complete decision about one proposal. */
function decisionFor(proposal: string, version: string, evidence: readonly object[]) {
  return {
    proposal,
    version,
    rationale: "The version matches the changes in the public module.",
    evidence,
  };
}

/** Compare two observations of the same state. */
function expectSame(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Require two observations that must not match. */
function expectDifferent(observed: unknown, other: unknown) {
  expect(observed).not.toEqual(other);
}

/** Require a refusal that names its reason. */
function expectRefusal(action: () => unknown, words: string | RegExp, label?: string) {
  expect(action, label).toThrow(words);
}

/** Require the whole proposal, with a digest and the changed files in any order. */
function expectProposal(
  observed: ReturnType<typeof propose>,
  expected: object,
  commits: readonly object[],
  files: readonly object[],
) {
  expect(observed).toEqual({
    ...expected,
    inputs: {
      packages: installedPackages(),
      commits,
      files: expect.arrayContaining([...files]),
    },
    digest: expect.stringMatching(/^[0-9a-f]{64}$/),
  });

  expect(observed.inputs.files).toHaveLength(files.length);
}

/** Require a release whose evidence keeps what the agent cited. */
function expectRelease(
  observed: ReturnType<typeof decide>,
  expected: object,
  evidence: readonly object[],
) {
  /** Allow the module to fill in the side that a citation left out. */
  function expectCitation(citation: object) {
    return expect.objectContaining(written(citation) as object);
  }

  expect(observed).toEqual({
    ...expected,
    evidence: evidence.map(expectCitation),
  });
}

const recommendations = [
  {
    name: "a patch from a fix",
    tag: "v1.2.3",
    policy: "stable",
    changes: [fix],
    version: "1.2.4",
    increment: "patch",
    files: [["M", "api.ts"]],
  },
  {
    name: "a minor version from a feature",
    tag: "v1.2.3",
    policy: "stable",
    changes: [feature],
    version: "1.3.0",
    increment: "minor",
    files: [["A", "write.ts"]],
  },
  {
    name: "a major version from an incompatible fix",
    tag: "v1.2.3",
    policy: "stable",
    changes: [
      {
        ...incompatible,
        subject: "fix!: remove close",
      },
    ],
    version: "2.0.0",
    increment: "major",
    files: [["M", "api.ts"]],
  },
  {
    name: "the one signal among free-form commits",
    tag: "v1.2.3",
    policy: "stable",
    changes: [
      renaming,
      feature,
      {
        subject: "Explain what write is for",
        files: {
          "write.ts": `// Kept for callers of the first release.\n${writer}`,
        },
      },
    ],
    version: "1.3.0",
    increment: "minor",
    files: [
      ["A", "guide.md"],
      ["D", "notes.md"],
      ["A", "write.ts"],
    ],
  },
  {
    name: "a patch from a fix before 1.0",
    tag: "v0.1.0",
    policy: "pre-1.0",
    changes: [fix],
    version: "0.1.1",
    increment: "patch",
    files: [["M", "api.ts"]],
  },
  {
    name: "a patch from a feature before 1.0",
    tag: "v0.1.0",
    policy: "pre-1.0",
    changes: [feature],
    version: "0.1.1",
    increment: "patch",
    files: [["A", "write.ts"]],
  },
  {
    name: "a minor version from an incompatible change before 1.0",
    tag: "v0.1.0",
    policy: "pre-1.0",
    changes: [incompatible],
    version: "0.2.0",
    increment: "minor",
    files: [["M", "api.ts"]],
  },
] as const;

/** Describe a changed file from a row of the recommendation table. */
function changedFile([status, path]: readonly [string, string]) {
  return {
    status,
    path,
  };
}

for (const row of recommendations) {
  test(
    `propose ${row.name}`,
    /** The installed packages read the whole range and suggest one increment. */
    function proposeRecommendation() {
      const { directory, base } = repository(row.tag);

      const commits = commitAll(directory, row.changes);

      const proposal = propose(directory);

      const expected = {
        state: "proposed",
        base: {
          tag: row.tag,
          commit: base,
          version: row.tag.slice(1),
        },
        candidate: commits.at(-1)?.commit,
        policy: row.policy,
        suggestion: {
          version: row.version,
          increment: row.increment,
        },
      };

      expectProposal(proposal, expected, commits, row.files.map(changedFile));
    },
  );
}

const silentRanges = [
  {
    name: "free-form subjects",
    changes: [renaming, freeForm],
    state: "no-signal",
    paths: ["guide.md", "notes.md", "write.ts"],
  },
  {
    name: "maintenance prefixes",
    changes: [
      {
        ...feature,
        subject: "chore: add a helper",
      },
      {
        ...renaming,
        subject: "docs: move the notes",
      },
    ],
    state: "no-signal",
    paths: ["guide.md", "notes.md", "write.ts"],
  },
  {
    name: "an empty range",
    changes: [],
    state: "no-release",
    paths: [],
  },
] as const;

for (const row of silentRanges) {
  test(
    `suggest nothing for ${row.name}`,
    /** A missing signal and a missing change are results, not errors. */
    function suggestNothing() {
      const { directory, base } = repository();

      const commits = commitAll(directory, row.changes);

      const proposal = propose(directory);

      expectSame(proposal.state, row.state);

      expectSame(proposal.suggestion, null);

      expectSame(proposal.candidate, commits.at(-1)?.commit ?? base);

      expectSame(proposal.inputs.commits, commits);

      expectSame(proposal.inputs.files.map(pathOf).sort(), row.paths);
    },
  );
}

test(
  "leave the tool alone when the range is empty",
  /** A tool that cannot start proves that nothing ran it. */
  function skipToolForEmptyRange() {
    const { root, directory } = repository();

    const proposal = propose(directory, {
      tool: replacementTool(root, null),
    });

    expectSame(proposal.state, "no-release");
  },
);

test(
  "read the given repository when a hook points Git at another one",
  /** Git sets GIT_DIR for its hooks, and that variable outranks the directory. */
  function ignoreHookRepository() {
    const { directory, base } = repository();

    const other = repository();

    vi.stubEnv("GIT_DIR", join(other.directory, ".git"));

    commit(other.directory, feature);

    expectSame(propose(directory).candidate, base);
  },
);

for (const [problem, script, words] of [
  ["exits with a failure", "process.exit(1);", "release-it failed"],
  ["cannot start", null, "release-it failed"],
  ["skips a version", "console.log('3.0.0');", "unexpected output"],
  ["repeats the base", "console.log('1.2.3');", "unexpected output"],
  ["prints no version", "console.log('ready');", "unexpected output"],
] as const) {
  test(
    `report an error when the tool ${problem}`,
    /** A broken tool must not look like history without a signal. */
    function reportToolError() {
      const { root, directory } = repository();

      commit(directory, fix);

      /** Ask for a proposal through the broken tool. */
      function proposeWithBrokenTool() {
        return propose(directory, {
          tool: replacementTool(root, script),
        });
      }

      expectRefusal(proposeWithBrokenTool, words);
    },
  );
}

test(
  "start from the highest stable release tag that the candidate reaches",
  /** Version order decides, not tag distance or spelling order. Other tags do not count. */
  function selectBaseTag() {
    const { directory } = repository("v0.9.0");

    const released = commit(directory, feature);

    git(directory, "tag", "--annotate", "--message", "release", "v1.10.0");

    const later = commit(directory, renaming);

    for (const tag of ["v1.9.0", "v1.11.0-rc.1", "v1.11", "1.11.0"]) {
      git(directory, "tag", tag);
    }

    tagSideBranch(directory, "v9.0.0");

    const last = commit(directory, fix);

    const proposal = propose(directory);

    expectSame(proposal.base, {
      tag: "v1.10.0",
      commit: released.commit,
      version: "1.10.0",
    });

    expectSame(proposal.inputs.commits, [later, last]);

    expectSame(proposal.suggestion?.version, "1.10.1");
  },
);

test(
  "collect the commits of a merged branch",
  /** A range that follows only the first parent would miss the feature. */
  function collectMergedCommits() {
    const { directory } = repository();

    git(directory, "checkout", "--quiet", "-b", "side");

    const merged = commit(directory, feature);

    git(directory, "checkout", "--quiet", "main");

    const direct = commit(directory, fix);

    git(directory, "merge", "--quiet", "--no-ff", "--message", "Merge writing", "side");

    const proposal = propose(directory);

    const subjects = [merged.subject, direct.subject, "Merge writing"];

    expectSame(proposal.inputs.commits.map(subjectOf).sort(), subjects.sort());

    expectSame(proposal.inputs.commits.at(-1)?.commit, git(directory, "rev-parse", "HEAD"));

    expectSame(proposal.suggestion?.version, "1.3.0");
  },
);

for (const [problem, tag, candidate, words] of [
  ["a repository without a release tag", "v1.2", "HEAD", "No release tag"],
  ["a name that resolves to no commit", "v1.2.3", "no-such-commit", "Unknown commit"],
] as const) {
  test(
    `refuse ${problem}`,
    /** The base and the candidate have to exist. */
    function refuseMissingCommit() {
      const { directory } = repository(tag);

      commit(directory, fix);

      /** Ask for the impossible proposal. */
      function proposeMissing() {
        return propose(directory, {
          candidate,
        });
      }

      expectRefusal(proposeMissing, words);
    },
  );
}

/** Put a newer commit and tag on a remote that the repository has not fetched. */
function publishElsewhere(root: string, directory: string) {
  const remote = join(root, "remote.git");

  const other = join(root, "other");

  git(root, "clone", "--quiet", "--bare", directory, remote);

  git(directory, "remote", "add", "origin", remote);

  git(root, "clone", "--quiet", remote, other);

  const newer = commit(other, feature);

  git(other, "tag", "v1.3.0");

  git(other, "push", "--quiet", "--tags", "origin", "main");

  return newer.commit;
}

/** Leave one staged, one unstaged and one untracked change behind. */
function leaveUnfinishedWork(directory: string) {
  writeFileSync(join(directory, "staged.ts"), writer);

  git(directory, "add", "staged.ts");

  writeFileSync(join(directory, "notes.md"), "Unfinished.\n");

  writeFileSync(join(directory, "scratch.txt"), "Untracked.\n");
}

/** Capture everything that reading a repository has to leave alone. */
function snapshot(directory: string) {
  return {
    refs: git(directory, "for-each-ref"),
    branch: git(directory, "symbolic-ref", "HEAD"),
    head: git(directory, "rev-parse", "HEAD"),
    configuration: readFileSync(join(directory, ".git/config"), "utf8"),
    status: git(directory, "status", "--porcelain", "--untracked-files=all"),
    staged: git(directory, "ls-files", "--stage"),
    unstaged: git(directory, "diff"),
    files: readdirSync(directory, {
      recursive: true,
      encoding: "utf8",
    }).sort(),
  };
}

/** Check whether the repository holds a commit. */
function hasCommit(directory: string, sha: string) {
  const { status } = spawnSync("git", ["cat-file", "-e", sha], {
    cwd: directory,
    env: process.env,
  });

  return status === 0;
}

test(
  "propose and decide without changing the repository or fetching",
  /** Unfinished work and an unfetched release stay where they are, and repeats are equal. */
  function onlyReadRepository() {
    const { root, directory } = repository();

    commit(directory, fix);

    const newer = publishElsewhere(root, directory);

    leaveUnfinishedWork(directory);

    const before = snapshot(directory);

    const first = propose(directory);

    const second = propose(directory);

    decide(directory, decisionFor(first.digest, "1.2.4", []));

    expectSame(second, first);

    expectSame(snapshot(directory), before);

    expectSame(hasCommit(directory, newer), false);
  },
  60000,
);

const decisions = [
  {
    name: "accept the suggestion for a fix",
    tag: "v1.2.3",
    policy: "stable",
    change: fix,
    suggestion: {
      version: "1.2.4",
      increment: "patch",
    },
    outcome: "accepted",
    version: "1.2.4",
    increment: "patch",
    evidence: [],
  },
  {
    name: "override a fix subject that hides a removed export",
    tag: "v1.2.3",
    policy: "stable",
    change: misleading,
    suggestion: {
      version: "1.2.4",
      increment: "patch",
    },
    outcome: "overridden",
    version: "2.0.0",
    increment: "major",
    evidence: [removedClose],
  },
  {
    name: "override the same mistake before 1.0",
    tag: "v0.1.0",
    policy: "pre-1.0",
    change: misleading,
    suggestion: {
      version: "0.1.1",
      increment: "patch",
    },
    outcome: "overridden",
    version: "0.2.0",
    increment: "minor",
    evidence: [removedClose],
  },
  {
    name: "take an agent-only version for free-form history",
    tag: "v1.2.3",
    policy: "stable",
    change: freeForm,
    suggestion: null,
    outcome: "agent-only",
    version: "1.3.0",
    increment: "minor",
    // No side: the candidate is the default.
    evidence: [evidenceAt("write.ts", 1)],
  },
] as const;

for (const row of decisions) {
  test(
    row.name,
    /** The release shows the suggestion next to the final version and its reasons. */
    function recordDecision() {
      const { directory, base } = repository(row.tag);

      const changed = commit(directory, row.change);

      const proposal = propose(directory);

      const decision = decisionFor(proposal.digest, row.version, row.evidence);

      const release = decide(directory, written(decision));

      const expected = {
        outcome: row.outcome,
        base: {
          tag: row.tag,
          commit: base,
          version: row.tag.slice(1),
        },
        candidate: changed.commit,
        policy: row.policy,
        suggestion: row.suggestion,
        version: row.version,
        increment: row.increment,
        tag: `v${row.version}`,
        rationale: decision.rationale,
        proposal: proposal.digest,
      };

      expectRelease(release, expected, row.evidence);
    },
  );
}

/** Require the same refusal for each decision. */
function refuseEach(directory: string, refused: readonly unknown[], words: string | RegExp) {
  for (const decision of refused) {
    /** Submit one refused decision. */
    function submit() {
      return decide(directory, written(decision));
    }

    expectRefusal(submit, words, JSON.stringify(decision));
  }
}

/** Spoil one field of a valid decision at a time. */
function malformedDecisions(valid: ReturnType<typeof decisionFor>) {
  const changes = [
    {
      proposal: undefined,
    },
    {
      rationale: undefined,
    },
    {
      rationale: "  ",
    },
    {
      approved: true,
    },
    {
      version: 2,
    },
    {
      evidence: undefined,
    },
    {
      evidence: "api.ts",
    },
    {
      evidence: [
        {
          ...removedClose,
          line: "5",
        },
      ],
    },
    {
      evidence: [
        {
          ...removedClose,
          impact: "",
        },
      ],
    },
    {
      evidence: [
        {
          ...removedClose,
          side: "both",
        },
      ],
    },
    {
      evidence: [
        {
          ...removedClose,
          note: "extra",
        },
      ],
    },
  ];

  /** Lay one spoiled field over the valid decision. */
  function spoil(change: object) {
    return {
      ...valid,
      ...change,
    };
  }

  return [null, "2.0.0", ...changes.map(spoil)];
}

test(
  "refuse a decision that is malformed, stale, out of policy or unsupported",
  /** Each decision differs from an accepted one in a single respect. */
  function refuseDecisions() {
    const { directory } = repository();

    commit(directory, misleading);

    // An unreachable tag leaves the base alone but still takes its version.
    tagSideBranch(directory, "v1.3.0");

    const valid = decisionFor(propose(directory).digest, "2.0.0", [removedClose]);

    expectSame(decide(directory, written(valid)).outcome, "overridden");

    /** Keep the decision and ask for another version. */
    function withVersion(version: string) {
      return {
        ...valid,
        version,
      };
    }

    /** Keep the decision and cite other lines. */
    function withEvidence(evidence: readonly object[]) {
      return {
        ...valid,
        evidence,
      };
    }

    refuseEach(directory, malformedDecisions(valid), "Invalid decision");

    const stale = {
      ...valid,
      proposal: "0".repeat(64),
    };

    refuseEach(directory, [stale], "Stale proposal");

    const versions = ["2.0", "v2.0.0", "02.0.0", "2.0.0-rc.1", "3.0.0", "1.4.0", "1.2.3", "1.1.0"];

    refuseEach(directory, versions.map(withVersion), "Invalid version");

    refuseEach(directory, [withVersion("1.3.0")], "already tagged");

    const evidence = [
      // An override without any citation.
      [],
      // A file that the range did not change, and one that does not exist.
      [evidenceAt("notes.md", 1)],
      [evidenceAt("missing.ts", 1)],
      // One line past the end on each side.
      [evidenceAt("api.ts", 4)],
      [evidenceAt("api.ts", 6, "base")],
      // A removed line cited without saying that it is in the base.
      [evidenceAt("api.ts", 5)],
    ];

    refuseEach(directory, evidence.map(withEvidence), "Invalid evidence");
  },
  180000,
);

for (const [problem, tag, changes, version, evidence, words] of [
  ["an agent-only version without evidence", "v1.2.3", [freeForm], "1.3.0", [], "Invalid evidence"],
  [
    "a line on a side that lacks the file",
    "v1.2.3",
    [freeForm],
    "1.3.0",
    [evidenceAt("write.ts", 1, "base")],
    "Invalid evidence",
  ],
  ["a release of an empty range", "v1.2.3", [], "1.2.4", [], /No release(?! tag)/],
  ["1.0.0 from 0.x", "v0.1.0", [incompatible], "1.0.0", [removedClose], "Invalid version"],
  ["a skipped version before 1.0", "v0.1.0", [fix], "0.3.0", [removedClose], "Invalid version"],
] as const) {
  test(
    `refuse ${problem}`,
    /** The policy and the range limit what an agent can decide. */
    function refuseUnsupportedDecision() {
      const { directory } = repository(tag);

      commitAll(directory, changes);

      const decision = decisionFor(propose(directory).digest, version, evidence);

      refuseEach(directory, [decision], words);
    },
  );
}

for (const [problem, limits, repairs, words] of [
  ["a shallow clone", ["--depth", "1"], ["--unshallow"], "Incomplete history"],
  ["a clone without tags", ["--no-tags"], [], "No release tag"],
] as const) {
  test(
    `recover ${problem} once the history arrives`,
    /** The same clone proposes what the complete repository proposes. */
    function recoverHistory() {
      const { root, directory } = repository();

      commitAll(directory, [fix, feature]);

      const clone = join(root, "clone");

      // Git ignores the depth of a clone from a plain path.
      git(root, "clone", "--quiet", ...limits, pathToFileURL(directory).href, clone);

      /** Ask the incomplete clone for a proposal. */
      function proposeIncomplete() {
        return propose(clone);
      }

      expectRefusal(proposeIncomplete, words);

      git(clone, "fetch", "--quiet", "--tags", ...repairs);

      expectSame(propose(clone), propose(directory));
    },
  );
}

test(
  "refuse a decision about an earlier candidate until the proposal is fresh",
  /** A new commit makes the digest stale, while the earlier candidate can still be named. */
  function refreshStaleDecision() {
    const { directory } = repository();

    const first = commit(directory, fix);

    const earlier = propose(directory);

    const outdated = decisionFor(earlier.digest, "1.2.4", []);

    commit(directory, feature);

    refuseEach(directory, [outdated], "Stale proposal");

    const pinned = decide(directory, outdated, {
      candidate: first.commit,
    });

    expectSame(pinned.candidate, first.commit);

    const fresh = propose(directory);

    const release = decide(directory, decisionFor(fresh.digest, "1.3.0", []));

    expectSame(release.outcome, "accepted");

    expectDifferent(fresh.digest, earlier.digest);
  },
  60000,
);

/** Run the command line in a repository and keep its result. */
function runCommand(directory: string, args: readonly string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [command, ...args], {
    cwd: directory,
    encoding: "utf8",
    env: process.env,
  });

  return {
    status,
    stdout,
    stderr,
  };
}

/** Require a successful command that prints the result as JSON. */
function expectPrinted({ status, stdout, stderr }: ReturnType<typeof runCommand>, result: unknown) {
  expect(status, stderr).toBe(0);

  expect(JSON.parse(stdout)).toEqual(result);
}

/** Require a failed command that explains itself on one line and prints nothing else. */
function expectFailedCommand(
  { status, stdout, stderr }: ReturnType<typeof runCommand>,
  words: string,
) {
  expect(status).toBe(1);

  expect(stdout).toBe("");

  expect(stderr.trim()).not.toBe("");

  expect(stderr.trim().split("\n")).toEqual([expect.stringContaining(words)]);
}

test(
  "propose and decide from the command line, and fail with one line",
  /** Both commands accept a candidate and print what the functions return. */
  function useCommandLine() {
    const { root, directory } = repository();

    commitAll(directory, [fix, feature]);

    const options = {
      candidate: "HEAD~1",
    };

    const proposal = propose(directory, options);

    expectPrinted(runCommand(directory, ["propose", "HEAD~1"]), proposal);

    const decision = decisionFor(proposal.digest, "1.2.4", []);

    const file = join(root, "decision.json");

    writeFileSync(file, JSON.stringify(decision));

    const printed = runCommand(directory, ["decide", file, "HEAD~1"]);

    expectPrinted(printed, decide(directory, decision, options));

    expectFailedCommand(runCommand(directory, ["propose", "no-such-commit"]), "Unknown commit");

    expectFailedCommand(runCommand(directory, ["publish"]), "");
  },
  60000,
);
