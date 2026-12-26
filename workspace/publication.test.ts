import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { Effect, Redacted } from "effect";
import { expect, onTestFinished, test, vi } from "vitest";
import type { RefUpdate } from "../policies/branch-publication.ts";
import { hasPrivatePaths, isAncestor, isCommit, isReachable } from "./delivery-git.ts";
import { gitServer, publicationProject, type ServerMode } from "./publication-fixture.ts";
import {
  copyHistory,
  parsePush,
  probePush,
  PublicationFailure,
  pushRef,
  readBranches,
  remoteAddresses,
  withStaging,
  type PushAccess,
  type PushAnswer,
  type Staging,
} from "./publication.ts";

const repository = "acme/widgets";

const secondRepository = "acme/other";

const main = "refs/heads/main";

const feature = "refs/heads/feature";

const absentId = "1111111111111111111111111111111111111111";

const wrongToken = "synthetic-wrong-token";

/** Limit one copy of a test, in milliseconds. */
const copyDeadline = 30_000;

/** Run Git without the settings of this machine and return its trimmed output. */
function runGit(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

/** Create a temporary directory that is removed when the test ends. */
function ownedDirectory() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "publication-test-")));

  /** Remove the directory with everything in it. */
  function remove() {
    rmSync(path, {
      recursive: true,
      force: true,
    });
  }

  onTestFinished(remove);

  return path;
}

/** Create a registered project with local edits. */
async function openProject() {
  const root = ownedDirectory();

  const project = await publicationProject(root);

  return {
    ...project,
    root,
  };
}

/** Receive the project of one test. */
type LocalProject = Awaited<ReturnType<typeof openProject>>;

/** Start a server with one empty repository. It closes when the test ends. */
async function openServer() {
  const server = await gitServer();

  onTestFinished(server.close);

  server.create(repository);

  return server;
}

/** Name the address and the credential of a repository on a server. */
function accessTo(origin: string, token: string, path = repository): PushAccess {
  return {
    address: `${origin}/${path}.git`,
    token: Redacted.make(token),
  };
}

/** Open a project and a destination of its own. */
async function openPublication() {
  const local = await openProject();

  const server = await openServer();

  return {
    local,
    server,
    access: accessTo(server.origin, server.token),
  };
}

/** Receive the project and the destination of one test. */
type Publication = Awaited<ReturnType<typeof openPublication>>;

/** Push one update from a fresh staging repository. */
function push({ local, access }: Publication, update: RefUpdate) {
  /** Copy the commit, then push from the private repository. */
  function use(staging: Staging) {
    const copied = copyHistory(local.project, staging, [update.revision], copyDeadline);

    return Effect.andThen(copied, pushRef(staging, access, update));
  }

  return withStaging(local.project, use);
}

/** Try one push without an update from a fresh staging repository. */
function probe({ local }: Publication, access: PushAccess, update: RefUpdate) {
  /** Copy the commit, then probe from the private repository. */
  function use(staging: Staging) {
    const copied = copyHistory(local.project, staging, [update.revision], copyDeadline);

    return Effect.andThen(copied, probePush(staging, access, update));
  }

  return withStaging(local.project, use);
}

/** Read the branches of a destination from a fresh staging repository. */
function branches({ local }: Publication, access: PushAccess) {
  /** Read from the private repository. */
  function use(staging: Staging) {
    return readBranches(staging, access);
  }

  return withStaging(local.project, use);
}

/** Describe one push output and what it proves. */
type ParseCase = {
  /** Name the output. */
  readonly output: string;

  /** Supply the exit code. */
  readonly exitCode:
    /** The process ended by itself. */
    | number
    /** A signal ended the process. */
    | null;

  /** Supply the standard output. */
  readonly text: string;

  /** Supply the expected answer. */
  readonly answer: PushAnswer;
};

const parsedUpdate: RefUpdate = {
  ref: feature,
  expected: "1111111111111111111111111111111111111111",
  revision: "2222222222222222222222222222222222222222",
};

const pair = "2222222222222222222222222222222222222222:refs/heads/feature";

const header = "To http://127.0.0.1/acme/widgets.git\n";

const created = `*\t${pair}\t[new branch]\n`;

/** Surround status lines with the header and the trailer of Git. */
function porcelain(...lines: string[]) {
  return header + lines.join("") + "Done\n";
}

/** Describe one output. */
function parseCase(
  output: string,
  exitCode: ParseCase["exitCode"],
  text: string,
  answer: PushAnswer,
): ParseCase {
  return {
    output,
    exitCode,
    text,
    answer,
  };
}

const parseCases: readonly ParseCase[] = [
  parseCase("a new branch", 0, porcelain(created), "updated"),
  parseCase("a fast-forward", 0, porcelain(` \t${pair}\t1111111..2222222\n`), "updated"),
  parseCase("an up-to-date branch", 0, porcelain(`=\t${pair}\t[up to date]\n`), "present"),
  parseCase("a stale lease", 1, porcelain(`!\t${pair}\t[rejected] (stale info)\n`), "stale"),
  parseCase(
    "a refused old value",
    1,
    porcelain(`!\t${pair}\t[remote rejected] (incorrect old value provided)\n`),
    "rejected",
  ),
  parseCase(
    "a declining hook",
    1,
    porcelain(`!\t${pair}\t[remote rejected] (hook declined)\n`),
    "rejected",
  ),
  parseCase("a remote failure", 1, porcelain(`!\t${pair}\t[remote failure]\n`), "unknown"),
  parseCase(
    "a forced update",
    0,
    porcelain(`+\t${pair}\t1111111...2222222 (forced update)\n`),
    "unknown",
  ),
  parseCase("no status line", 1, "Done\n", "unknown"),
  parseCase("two status lines", 0, porcelain(created, created), "unknown"),
  parseCase(
    "a line of another ref",
    0,
    porcelain("*\t2222222222222222222222222222222222222222:refs/heads/other\t[new branch]\n"),
    "unknown",
  ),
  parseCase(
    "a line of another revision",
    0,
    porcelain("*\t3333333333333333333333333333333333333333:refs/heads/feature\t[new branch]\n"),
    "unknown",
  ),
  parseCase("a new branch with exit 1", 1, porcelain(created), "unknown"),
  parseCase("a repeat with exit 1", 1, porcelain(`=\t${pair}\t[up to date]\n`), "unknown"),
  parseCase(
    "a rejection quoted by the remote",
    1,
    porcelain(`remote: !\t${pair}\t[remote rejected] (hook declined)\n`),
    "unknown",
  ),
  parseCase("a missing exit code", null, porcelain(created), "unknown"),
];

/** Expect what one output proves. */
function expectParsed({ exitCode, text, answer }: ParseCase) {
  expect(parsePush(parsedUpdate, exitCode, text)).toBe(answer);
}

test.for(parseCases)("reads $output as $answer", expectParsed);

/** Copy commits into a fresh private repository and name those that arrived. */
function copy(local: LocalProject, commits: readonly string[]) {
  /** Copy into the private repository. */
  function use(staging: Staging) {
    return copyHistory(local.project, staging, commits, copyDeadline);
  }

  return withStaging(local.project, use);
}

/** Copy commits into the bare staging repository of a project, then run a check in it. */
function inStaging<A>(
  local: LocalProject,
  commits: readonly string[],
  check: (directory: string, arrived: ReadonlySet<string>) => Promise<A>,
) {
  /** Copy and check while the staging repository exists. */
  function use(staging: Staging) {
    /** Run the check in the bare repository. */
    function inspectCopy(arrived: ReadonlySet<string>) {
      /** Hand over the repository and the commits that arrived. */
      function run() {
        return check(join(staging.directory, "repo.git"), arrived);
      }

      return Effect.promise(run);
    }

    const copied = copyHistory(local.project, staging, commits, copyDeadline);

    return Effect.flatMap(copied, inspectCopy);
  }

  return Effect.runPromise(withStaging(local.project, use));
}

/** Expect commits to be told apart from absent objects and from trees. */
async function expectCommits() {
  const local = await openProject();

  const tree = runGit(local.root, "rev-parse", `${local.revision}^{tree}`);

  /** Ask about a commit, an absent object and a tree. */
  async function check(directory: string) {
    return [
      await isCommit(directory, local.revision),
      await isCommit(directory, absentId),
      await isCommit(directory, tree),
    ];
  }

  expect(await inStaging(local, [local.revision], check)).toEqual([true, false, false]);
}

test("recognizes only a held commit as a commit", expectCommits);

/** Expect ancestry in one direction only, and a rejection for an unreadable commit. */
async function expectAncestry() {
  const local = await openProject();

  const { base, revision, other } = local;

  /** Ask in both directions and about a commit that is absent. */
  async function expectAnswers(directory: string) {
    expect(await isAncestor(directory, base, revision)).toBe(true);

    expect(await isAncestor(directory, revision, revision)).toBe(true);

    expect(await isAncestor(directory, revision, base)).toBe(false);

    expect(await isAncestor(directory, other, revision)).toBe(false);

    await expect(isAncestor(directory, absentId, revision)).rejects.toThrow();
  }

  await inStaging(local, [revision, other], expectAnswers);
}

test("reports ancestry and rejects an unreadable commit", expectAncestry);

/** Expect reachability from held tips only. */
async function expectReachability() {
  const local = await openProject();

  const { base, revision } = local;

  /** Ask with held, absent and no tips. */
  async function expectAnswers(directory: string) {
    expect(await isReachable(directory, base, [revision])).toBe(true);

    expect(await isReachable(directory, revision, [revision])).toBe(true);

    expect(await isReachable(directory, base, [absentId, revision])).toBe(true);

    expect(await isReachable(directory, revision, [base])).toBe(false);

    expect(await isReachable(directory, revision, [absentId])).toBe(false);

    expect(await isReachable(directory, base, [])).toBe(false);
  }

  await inStaging(local, [revision], expectAnswers);
}

test("finds a commit only below a held tip", expectReachability);

/** Expect a private file that only one commit of the range holds, and none in a clean range. */
async function expectPrivateHistory() {
  const local = await openProject();

  const added = local.commitOn(local.base, {
    ".env": "SYNTHETIC=1\n",
  });

  const removed = local.commitOn(added, {
    ".env": null,
  });

  const draft = local.commitOn(local.base, {
    draft: "draft\n",
  });

  const dropped = local.commitOn(draft, {
    draft: null,
  });

  /** Ask about both ranges and a single commit. */
  async function expectAnswers(directory: string) {
    expect(await hasPrivatePaths(directory, local.base, added)).toBe(true);

    expect(await hasPrivatePaths(directory, local.base, removed)).toBe(true);

    expect(await hasPrivatePaths(directory, local.base, local.revision)).toBe(false);

    expect(await hasPrivatePaths(directory, local.base, dropped)).toBe(false);
  }

  await inStaging(local, [removed, dropped, local.revision], expectAnswers);
}

test("detects a private file that a later commit removes", expectPrivateHistory);

/** Give the revision another parent with a replace ref. */
function replaceCommit({ root, revision, other }: LocalProject) {
  runGit(root, "replace", "--graft", revision, other);
}

/** Give the revision another parent with a graft file. */
function graftCommit({ root, revision, other }: LocalProject) {
  mkdirSync(join(root, ".git/info"), {
    recursive: true,
  });

  writeFileSync(join(root, ".git/info/grafts"), `${revision} ${other}\n`);
}

/** Hide the parents of the revision behind a shallow border. */
function cutHistory({ root, revision }: LocalProject) {
  writeFileSync(join(root, ".git/shallow"), `${revision}\n`);
}

const alterations = [
  {
    alteration: "a replaced object",
    alter: replaceCommit,
  },
  {
    alteration: "a graft",
    alter: graftCommit,
  },
];

/** Expect the recorded history although the project shows another one. */
async function expectRecordedHistory({ alter }: (typeof alterations)[number]) {
  const local = await openProject();

  alter(local);

  /** Ask about the history that the alteration changes. */
  async function expectAnswers(directory: string) {
    expect(await isCommit(directory, local.revision)).toBe(true);

    expect(await isAncestor(directory, local.base, local.revision)).toBe(true);

    expect(await isAncestor(directory, local.other, local.revision)).toBe(false);

    expect(await isReachable(directory, local.base, [local.revision])).toBe(true);

    expect(await hasPrivatePaths(directory, local.base, local.revision)).toBe(false);
  }

  await inStaging(local, [local.revision, local.other], expectAnswers);
}

test.for(alterations)("ignores $alteration of the project", expectRecordedHistory);

/** Expect a commit that no branch names to arrive with its complete history. */
async function expectCopiedHistory() {
  const local = await openProject();

  const first = local.commitOn(local.base, {
    first: "first\n",
  });

  const second = local.commitOn(first, {
    second: "second\n",
  });

  const recorded = runGit(local.root, "rev-list", "--objects", second);

  /** Describe what the private repository holds after the copy. */
  async function check(directory: string, arrived: ReadonlySet<string>) {
    return {
      arrived,
      commit: await isCommit(directory, second),
      objects: runGit(directory, "rev-list", "--objects", second),
      oldest: runGit(directory, "cat-file", "blob", `${local.base}:specs/req.json`),
    };
  }

  const found = await inStaging(local, [second], check);

  expect(found).toEqual({
    arrived: new Set([second]),
    commit: true,
    objects: recorded,
    oldest: '{"title":"Original"}',
  });
}

test("copies a commit without a branch with its complete history", expectCopiedHistory);

/** Expect no commit from an empty list. */
async function expectEmptyCopy() {
  const local = await openProject();

  const arrived = await Effect.runPromise(copy(local, []));

  expect(arrived).toEqual(new Set());
}

test("copies nothing for an empty list", expectEmptyCopy);

/** Expect a private repository that needs nothing from the project after the copy. */
async function expectIndependentCopy() {
  const local = await openProject();

  /** Remove the objects of the project, then read the copy. */
  async function check(directory: string) {
    const recorded = runGit(directory, "rev-list", "--objects", local.revision);

    rmSync(join(local.root, ".git/objects"), {
      recursive: true,
      force: true,
    });

    expect(existsSync(join(directory, "objects/info/alternates"))).toBe(false);

    expect(runGit(directory, "rev-list", "--objects", local.revision)).toBe(recorded);

    expect(runGit(directory, "cat-file", "blob", `${local.revision}:specs/req.json`)).toBe(
      '{"title":"Verified"}',
    );
  }

  await inStaging(local, [local.revision], check);
}

test("keeps the copy readable without the objects of the project", expectIndependentCopy);

/** Locate the file of a loose object of a project. */
function looseObject(root: string, id: string) {
  return join(root, ".git/objects", id.slice(0, 2), id.slice(2));
}

/** Store the bytes of another object below the name of an object. Git keeps the name. */
function replaceBytes(root: string, id: string, decoy: string) {
  const path = looseObject(root, id);

  // Git writes its object files without the right to change them.
  chmodSync(path, 0o644);

  writeFileSync(path, readFileSync(looseObject(root, decoy)));
}

const replacedObjects = [
  {
    object: "tip",
    selector: "",
  },
  {
    object: "tree",
    selector: "^{tree}",
  },
  {
    object: "blob",
    selector: ":added",
  },
];

/** Expect a copy to fail once one object holds other bytes than its name promises. */
async function expectReplacedRefused({ selector }: (typeof replacedObjects)[number]) {
  const local = await openProject();

  const tip = local.commitOn(local.base, {
    added: "original\n",
  });

  const decoy = local.commitOn(local.base, {
    added: "decoy\n",
  });

  const whole = await Effect.runPromise(copy(local, [tip]));

  replaceBytes(
    local.root,
    runGit(local.root, "rev-parse", `${tip}${selector}`),
    runGit(local.root, "rev-parse", `${decoy}${selector}`),
  );

  const failure = await Effect.runPromise(Effect.flip(copy(local, [tip])));

  expect(whole).toEqual(new Set([tip]));

  expect(failure).toEqual(
    new PublicationFailure({
      step: "copy",
    }),
  );
}

test.for(replacedObjects)("refuses to copy a replaced $object", expectReplacedRefused);

/** Expect a commit below a shallow border not to arrive, although Git ends without an error. */
async function expectShallowRefused() {
  const local = await openProject();

  const whole = await Effect.runPromise(copy(local, [local.revision]));

  cutHistory(local);

  const cut = await Effect.runPromise(copy(local, [local.revision]));

  expect(whole).toEqual(new Set([local.revision]));

  expect(cut).toEqual(new Set());
}

test("leaves out a commit of a shallow project", expectShallowRefused);

const fetchUrl = "https://git.example.invalid/acme/widgets.git";

const forkUrl = "https://git.example.invalid/fork/widgets.git";

const mirrorUrl = "https://git.example.invalid/mirror/widgets.git";

const addressCases = [
  {
    setup: "one fetch address",
    pushUrls: [],
    remote: "origin",
    addresses: [fetchUrl],
  },
  {
    setup: "a separate push address",
    pushUrls: [forkUrl],
    remote: "origin",
    addresses: [forkUrl],
  },
  {
    setup: "two push addresses",
    pushUrls: [mirrorUrl, forkUrl],
    remote: "origin",
    addresses: [mirrorUrl, forkUrl],
  },
  {
    setup: "an unknown remote",
    pushUrls: [],
    remote: "upstream",
    addresses: [],
  },
];

/** Expect the push addresses of one remote. */
async function expectAddresses({ pushUrls, remote, addresses }: (typeof addressCases)[number]) {
  const local = await openProject();

  local.addRemote("origin", fetchUrl, pushUrls);

  const found = await Effect.runPromise(remoteAddresses(local.project, remote));

  expect(found).toEqual(addresses);
}

test.for(addressCases)("lists the push addresses for $setup", expectAddresses);

/** Expect the address after the rewrite of the project. */
async function expectRewrittenAddress() {
  const local = await openProject();

  local.addRemote("origin", fetchUrl, []);

  runGit(
    local.root,
    "config",
    "url.https://git.example.invalid/fork/.pushInsteadOf",
    "https://git.example.invalid/acme/",
  );

  const found = await Effect.runPromise(remoteAddresses(local.project, "origin"));

  expect(found).toEqual([forkUrl]);
}

test("applies pushInsteadOf of the project to the address", expectRewrittenAddress);

/** Expect a refusal of a name that Git could read as an option or a path, although configured. */
async function expectRefusedName({ name }: Record<"name", string>) {
  const local = await openProject();

  local.addRemote("origin", fetchUrl, []);

  runGit(local.root, "config", `remote.${name}.url`, forkUrl);

  const accepted = await Effect.runPromise(remoteAddresses(local.project, "origin"));

  const failure = await Effect.runPromise(Effect.flip(remoteAddresses(local.project, name)));

  expect(accepted).toEqual([fetchUrl]);

  expect(failure).toEqual(
    new PublicationFailure({
      step: "remote",
    }),
  );
}

const refusedNames = [
  {
    name: "--all",
  },
  {
    name: "../x",
  },
];

test.for(refusedNames)("refuses the remote name $name", expectRefusedName);

/** Expect the staging directory during successful work only, and an untouched project. */
async function expectRemovalAfterSuccess() {
  const local = await openProject();

  const before = local.snapshot();

  /** Report whether the directory exists during the work. */
  function use({ directory }: Staging) {
    return Effect.succeed({
      directory,
      existed: existsSync(directory),
    });
  }

  const seen = await Effect.runPromise(withStaging(local.project, use));

  expect(seen.existed).toBe(true);

  expect(existsSync(seen.directory)).toBe(false);

  expect(local.snapshot()).toBe(before);
}

test("removes the staging directory after success", expectRemovalAfterSuccess);

/** Expect the staging directory to be gone after failed work. */
async function expectRemovalAfterFailure() {
  const local = await openProject();

  const before = local.snapshot();

  let seen = "";

  /** Fail while the directory exists. */
  function use({ directory }: Staging) {
    seen = directory;

    return Effect.fail("planned");
  }

  const failure = await Effect.runPromise(Effect.flip(withStaging(local.project, use)));

  expect(failure).toBe("planned");

  expect(existsSync(seen)).toBe(false);

  expect(local.snapshot()).toBe(before);
}

test("removes the staging directory after a failure", expectRemovalAfterFailure);

/** Name how an effect that was run with an abort signal ended. */
function settlement(running: Promise<unknown>) {
  /** The effect completed by itself. */
  function completed() {
    return "completed";
  }

  /** The effect was stopped or failed. */
  function rejected() {
    return "rejected";
  }

  return running.then(completed, rejected);
}

/** Expect the staging directory to be gone after an interruption. */
async function expectRemovalAfterInterruption() {
  const local = await openProject();

  const before = local.snapshot();

  const entered = Promise.withResolvers<string>();

  const controller = new AbortController();

  /** Report the directory, then wait without end. */
  function use({ directory }: Staging) {
    /** Announce that the work started. */
    function announce() {
      entered.resolve(directory);
    }

    return Effect.andThen(Effect.sync(announce), Effect.never);
  }

  const running = Effect.runPromise(withStaging(local.project, use), {
    signal: controller.signal,
  });

  // A failure before the work starts would otherwise leave the test waiting.
  await Promise.race([entered.promise, running]);

  const directory = await entered.promise;

  const existed = existsSync(directory);

  controller.abort();

  expect(await settlement(running)).toBe("rejected");

  expect(existed).toBe(true);

  expect(existsSync(directory)).toBe(false);

  expect(local.snapshot()).toBe(before);
}

test("removes the staging directory after an interruption", expectRemovalAfterInterruption);

/** Expect every branch with its commit and no tag. */
async function expectBranches() {
  const publication = await openPublication();

  const { local, server, access } = publication;

  server.seed(repository, local.root, local.base, main);

  server.seed(repository, local.root, local.revision, "refs/heads/feature/one");

  server.move(repository, "refs/tags/v1", local.base);

  const found = await Effect.runPromise(branches(publication, access));

  expect(found).toEqual(
    new Map([
      [main, local.base],
      ["refs/heads/feature/one", local.revision],
    ]),
  );
}

test("reads the branches without tags", expectBranches);

/** Expect an empty map for a repository without commits. */
async function expectNoBranches() {
  const publication = await openPublication();

  const found = await Effect.runPromise(branches(publication, publication.access));

  expect(found).toEqual(new Map());
}

test("reads an empty repository as no branches", expectNoBranches);

/** Expect a read failure that quotes neither the server nor the token. */
function expectQuietFailure(failure: PublicationFailure, origin: string, token: string) {
  const shown = inspect(failure, {
    depth: 10,
  });

  const encoded = Buffer.from(`x-access-token:${token}`).toString("base64");

  expect(failure).toEqual(
    new PublicationFailure({
      step: "read",
    }),
  );

  expect(shown).not.toContain(origin);

  expect(shown).not.toContain(token);

  expect(shown).not.toContain(encoded);

  expect(shown).not.toContain("fatal:");
}

/** Expect a wrong token and a missing repository to fail beside a successful read. */
async function expectRefusedReads() {
  const publication = await openPublication();

  const { server, access } = publication;

  const accepted = await Effect.runPromise(branches(publication, access));

  const denied = await Effect.runPromise(
    Effect.flip(branches(publication, accessTo(server.origin, wrongToken))),
  );

  const missing = await Effect.runPromise(
    Effect.flip(branches(publication, accessTo(server.origin, server.token, "acme/missing"))),
  );

  expect(accepted).toEqual(new Map());

  expectQuietFailure(denied, server.origin, wrongToken);

  expectQuietFailure(missing, server.origin, server.token);
}

test("fails to read with a wrong token or a missing repository", expectRefusedReads);

/** Expect a redirect to fail without a request to its target. */
async function expectRefusedRedirect() {
  const publication = await openPublication();

  const { server, access } = publication;

  const target = await openServer();

  const accepted = await Effect.runPromise(branches(publication, access));

  server.control(
    "redirect",
    `${target.origin}/${repository}.git/info/refs?service=git-upload-pack`,
  );

  const failure = await Effect.runPromise(Effect.flip(branches(publication, access)));

  expect(accepted).toEqual(new Map());

  expectQuietFailure(failure, server.origin, server.token);

  expect(target.requests()).toEqual([]);
}

test("does not follow a redirect while reading", expectRefusedRedirect);

/** Expect a creation that changes only its ref and carries the history. */
async function expectCreation() {
  const publication = await openPublication();

  const { local, server } = publication;

  const before = local.snapshot();

  const answer = await Effect.runPromise(
    push(publication, {
      ref: feature,
      expected: null,
      revision: local.revision,
    }),
  );

  expect(answer).toBe("updated");

  expect(server.refs(repository)).toEqual(new Map([[feature, local.revision]]));

  // The server can only point a ref at an object that it holds.
  server.move(repository, "refs/heads/history", local.base);

  expect(server.tip(repository, "refs/heads/history")).toBe(local.base);

  expect(local.snapshot()).toBe(before);
}

test("creates an absent branch with its history", expectCreation);

/** Expect an update from the expected tip that changes only its ref. */
async function expectFastForward() {
  const publication = await openPublication();

  const { local, server } = publication;

  server.seed(repository, local.root, local.base, main);

  server.seed(repository, local.root, local.base, feature);

  const before = local.snapshot();

  const answer = await Effect.runPromise(
    push(publication, {
      ref: feature,
      expected: local.base,
      revision: local.revision,
    }),
  );

  expect(answer).toBe("updated");

  expect(server.refs(repository)).toEqual(
    new Map([
      [main, local.base],
      [feature, local.revision],
    ]),
  );

  expect(local.snapshot()).toBe(before);
}

test("moves a branch from the expected tip", expectFastForward);

/** Expect a newer tip to survive although it is an ancestor, and the true expectation to pass. */
async function expectNewerTipKept() {
  const publication = await openPublication();

  const { local, server } = publication;

  const ahead = local.commitOn(local.base, {
    ahead: "ahead\n",
  });

  const further = local.commitOn(ahead, {
    further: "further\n",
  });

  server.seed(repository, local.root, ahead, feature);

  const stale = await Effect.runPromise(
    push(publication, {
      ref: feature,
      expected: local.base,
      revision: further,
    }),
  );

  expect(stale).toBe("stale");

  expect(server.tip(repository, feature)).toBe(ahead);

  const updated = await Effect.runPromise(
    push(publication, {
      ref: feature,
      expected: ahead,
      revision: further,
    }),
  );

  expect(updated).toBe("updated");

  expect(server.tip(repository, feature)).toBe(further);
}

test("keeps a newer tip that is an ancestor of the commit", expectNewerTipKept);

/** Expect an existing branch to survive a creation, and an absent one to be created. */
async function expectExistingBranchKept() {
  const publication = await openPublication();

  const { local, server } = publication;

  server.seed(repository, local.root, local.base, feature);

  const stale = await Effect.runPromise(
    push(publication, {
      ref: feature,
      expected: null,
      revision: local.revision,
    }),
  );

  const updated = await Effect.runPromise(
    push(publication, {
      ref: "refs/heads/absent",
      expected: null,
      revision: local.revision,
    }),
  );

  expect(stale).toBe("stale");

  expect(updated).toBe("updated");

  expect(server.tip(repository, feature)).toBe(local.base);
}

test("keeps an existing branch when absence is expected", expectExistingBranchKept);

/** Describe a push with or without a competing writer. */
type RaceCase = {
  /** Name the situation. */
  readonly situation: string;

  /** Say whether the branch exists before the push. */
  readonly exists: boolean;

  /** Say whether a competitor writes right before the update. */
  readonly competed: boolean;

  /** Supply the expected answer. */
  readonly answer: PushAnswer;
};

const raceCases: readonly RaceCase[] = [
  {
    situation: "a creation without a competitor",
    exists: false,
    competed: false,
    answer: "updated",
  },
  {
    situation: "a competing creation",
    exists: false,
    competed: true,
    answer: "rejected",
  },
  {
    situation: "an update without a competitor",
    exists: true,
    competed: false,
    answer: "updated",
  },
  {
    situation: "a competing update",
    exists: true,
    competed: true,
    answer: "rejected",
  },
];

/** Expect the host to keep the tip of a competitor that wrote after the refs were read. */
async function expectRace({ exists, competed, answer }: RaceCase) {
  const publication = await openPublication();

  const { local, server } = publication;

  const ahead = local.commitOn(local.base, {
    ahead: "ahead\n",
  });

  const further = local.commitOn(ahead, {
    further: "further\n",
  });

  server.seed(repository, local.root, ahead, "refs/heads/spare");

  if (exists) {
    server.move(repository, feature, local.base);
  }

  /** Write the competing value. */
  function compete() {
    server.move(repository, feature, ahead);
  }

  if (competed) {
    server.beforePush(compete);
  }

  const found = await Effect.runPromise(
    push(publication, {
      ref: feature,
      expected: exists ? local.base : null,
      revision: further,
    }),
  );

  expect(found).toBe(answer);

  expect(server.tip(repository, feature)).toBe(competed ? ahead : further);
}

test.for(raceCases)("answers $answer for $situation", expectRace);

/** Expect a branch that already is at the commit to be reported as present. */
async function expectPresent() {
  const publication = await openPublication();

  const { local, server } = publication;

  server.seed(repository, local.root, local.revision, feature);

  const answer = await Effect.runPromise(
    push(publication, {
      ref: feature,
      expected: local.base,
      revision: local.revision,
    }),
  );

  expect(answer).toBe("present");

  expect(server.tip(repository, feature)).toBe(local.revision);
}

test("reports a branch that already has the commit as present", expectPresent);

/** Expect a protected branch to stay, and an unprotected one to move. */
async function expectProtection() {
  const publication = await openPublication();

  const { local, server } = publication;

  server.seed(repository, local.root, local.base, feature);

  server.seed(repository, local.root, local.base, main);

  server.protect(repository, feature);

  const rejected = await Effect.runPromise(
    push(publication, {
      ref: feature,
      expected: local.base,
      revision: local.revision,
    }),
  );

  const updated = await Effect.runPromise(
    push(publication, {
      ref: main,
      expected: local.base,
      revision: local.revision,
    }),
  );

  expect(rejected).toBe("rejected");

  expect(updated).toBe("updated");

  expect(server.tip(repository, feature)).toBe(local.base);
}

test("answers rejected for a protected branch", expectProtection);

/** Describe how the server answers one push. */
type ReplyCase = {
  /** Select the answer of the server. */
  readonly mode: ServerMode;

  /** Supply the expected answer. */
  readonly answer: PushAnswer;

  /** Say whether the server applies the update. */
  readonly applied: boolean;
};

/** Describe one mode of the server. */
function replyCase(mode: ServerMode, answer: PushAnswer, applied: boolean): ReplyCase {
  return {
    mode,
    answer,
    applied,
  };
}

const replyCases: readonly ReplyCase[] = [
  replyCase("answer", "updated", true),
  replyCase("lose", "unknown", true),
  replyCase("empty", "unknown", true),
  replyCase("tear", "unknown", true),
  replyCase("fail", "unknown", true),
  replyCase("forbid", "unknown", false),
];

/** Expect one request and the answer that the reply proves. */
async function expectReply({ mode, answer, applied }: ReplyCase) {
  const publication = await openPublication();

  const { local, server } = publication;

  server.control(mode);

  const found = await Effect.runPromise(
    push(publication, {
      ref: feature,
      expected: null,
      revision: local.revision,
    }),
  );

  expect(found).toBe(answer);

  expect(server.tip(repository, feature)).toBe(applied ? local.revision : null);

  expect(server.pushes()).toBe(1);
}

test.for(replyCases)("answers $answer after the server mode $mode", expectReply);

/** Expect no second request that would make a lost answer look like a refusal. */
async function expectNoResend() {
  const publication = await openPublication();

  const { local, server } = publication;

  /** Lose the answer of the first push. */
  function loseFirst() {
    server.control("lose");
  }

  /** Answer a second push normally. A correct client never reaches this step. */
  function answerSecond() {
    server.control("answer");
  }

  server.beforePush(loseFirst);

  server.beforePush(answerSecond);

  const answer = await Effect.runPromise(
    push(publication, {
      ref: feature,
      expected: null,
      revision: local.revision,
    }),
  );

  expect(answer).toBe("unknown");

  expect(server.tip(repository, feature)).toBe(local.revision);

  expect(server.pushes()).toBe(1);
}

test("does not send a push again after a lost answer", expectNoResend);

/** Describe one probe and its answer. */
type ProbeCase = {
  /** Name the situation. */
  readonly situation: string;

  /** Say whether the branch exists. */
  readonly exists: boolean;

  /** Say whether the update expects the branch to exist. */
  readonly expects: boolean;

  /** Supply the expected answer. */
  readonly answer: PushAnswer;
};

const probeCases: readonly ProbeCase[] = [
  {
    situation: "a possible creation",
    exists: false,
    expects: false,
    answer: "updated",
  },
  {
    situation: "a possible update",
    exists: true,
    expects: true,
    answer: "updated",
  },
  {
    situation: "an existing branch with an expected absence",
    exists: true,
    expects: false,
    answer: "stale",
  },
];

/** Expect the answer of a probe without any update. */
async function expectProbe({ exists, expects, answer }: ProbeCase) {
  const publication = await openPublication();

  const { local, server, access } = publication;

  server.seed(repository, local.root, local.base, main);

  if (exists) {
    server.move(repository, feature, local.base);
  }

  const before = server.refs(repository);

  const found = await Effect.runPromise(
    probe(publication, access, {
      ref: feature,
      expected: expects ? local.base : null,
      revision: local.revision,
    }),
  );

  expect(found).toBe(answer);

  expect(server.refs(repository)).toEqual(before);

  expect(server.pushes()).toBe(0);
}

test.for(probeCases)("probes $situation as $answer without an update", expectProbe);

/** Expect a probe with a wrong token to fail beside an accepted one. */
async function expectRefusedProbe() {
  const publication = await openPublication();

  const { local, server, access } = publication;

  const update = {
    ref: feature,
    expected: null,
    revision: local.revision,
  };

  const accepted = await Effect.runPromise(probe(publication, access, update));

  const failure = await Effect.runPromise(
    Effect.flip(probe(publication, accessTo(server.origin, wrongToken), update)),
  );

  expect(accepted).toBe("updated");

  expect(failure).toEqual(
    new PublicationFailure({
      step: "probe",
    }),
  );

  expect(server.refs(repository)).toEqual(new Map());

  expect(server.pushes()).toBe(0);
}

test("fails to probe with a wrong token", expectRefusedProbe);

/** Restore the variables that a test replaced. */
function restoreEnvironment() {
  vi.unstubAllEnvs();
}

/** Put settings into the project and the environment that would each change a push. */
function addHostileSettings({ local, server, access }: Publication) {
  const markers = ownedDirectory();

  const hookMarker = join(markers, "hook");

  const helperMarker = join(markers, "helper");

  const second = `${server.origin}/${secondRepository}.git`;

  server.create(secondRepository);

  local.addRemote("origin", access.address, [second]);

  runGit(local.root, "config", `url.${second}.pushInsteadOf`, access.address);

  runGit(local.root, "config", "push.followTags", "true");

  runGit(local.root, "tag", "-a", "v1", "-m", "Synthetic tag", local.revision);

  writeFileSync(join(markers, "pre-push"), `#!/bin/sh\necho ran > '${hookMarker}'\n`, {
    mode: 0o755,
  });

  runGit(local.root, "config", "core.hooksPath", markers);

  runGit(local.root, "config", "credential.helper", `!echo ran > '${helperMarker}'`);

  runGit(
    local.root,
    "config",
    `http.${server.origin}/.extraHeader`,
    "Authorization: Basic c3ludGhldGljOndyb25n",
  );

  onTestFinished(restoreEnvironment);

  vi.stubEnv("GIT_CONFIG_COUNT", "1");

  vi.stubEnv("GIT_CONFIG_KEY_0", `url.${second}.insteadOf`);

  vi.stubEnv("GIT_CONFIG_VALUE_0", access.address);

  return {
    hookMarker,
    helperMarker,
  };
}

/** Expect only the named ref at the given address, whatever the project and process hold. */
async function expectIsolation() {
  const publication = await openPublication();

  const { local, server } = publication;

  server.seed(repository, local.root, local.base, main);

  const { hookMarker, helperMarker } = addHostileSettings(publication);

  const before = local.snapshot();

  const answer = await Effect.runPromise(
    push(publication, {
      ref: feature,
      expected: null,
      revision: local.revision,
    }),
  );

  expect(answer).toBe("updated");

  expect(server.refs(repository)).toEqual(
    new Map([
      [main, local.base],
      [feature, local.revision],
    ]),
  );

  expect(server.refs(secondRepository)).toEqual(new Map());

  expect(existsSync(hookMarker)).toBe(false);

  expect(existsSync(helperMarker)).toBe(false);

  expect(local.snapshot()).toBe(before);
}

test("pushes without the settings of the project and the process", expectIsolation);

/** Start a push that the server never answers, and wait until its request arrived. */
async function startHungPush() {
  const publication = await openPublication();

  const { local, server } = publication;

  const arrived = Promise.withResolvers<void>();

  const controller = new AbortController();

  /** Announce the request of the push. */
  function announce() {
    arrived.resolve();
  }

  server.control("hang");

  server.beforePush(announce);

  const running = Effect.runPromise(
    push(publication, {
      ref: feature,
      expected: null,
      revision: local.revision,
    }),
    {
      signal: controller.signal,
    },
  );

  /** Stop the push if an assertion left it running. */
  function stop() {
    controller.abort();
  }

  onTestFinished(stop);

  // A push that ends early would otherwise leave the test waiting.
  await Promise.race([arrived.promise, running]);

  return {
    server,
    controller,
    ended: settlement(running),
  };
}

/** List the processes of Git whose arguments contain the text. */
function gitProcesses(text: string) {
  const commands = execFileSync("ps", ["-axo", "command"], {
    encoding: "utf8",
  });

  /** Match a process of Git that names the text. */
  function namesText(command: string) {
    return command.includes("git") && command.includes(text);
  }

  return commands.split("\n").filter(namesText);
}

/** Expect no process of Git for the server. Windows has no comparable listing. */
function expectNoProcess(origin: string) {
  if (process.platform === "win32") {
    return;
  }

  expect(gitProcesses(origin)).toEqual([]);
}

/** Expect an interruption to end the push with all its processes. */
async function expectStopped() {
  const { server, controller, ended } = await startHungPush();

  controller.abort();

  expect(await ended).toBe("rejected");

  expectNoProcess(server.origin);
}

test("stops every process of an interrupted push", expectStopped, 10_000);

/** Expect the address in the arguments of a waiting push, but never the token. */
async function expectHiddenToken() {
  const { server, controller, ended } = await startHungPush();

  const processes = gitProcesses(server.origin).join("\n");

  const encoded = Buffer.from(`x-access-token:${server.token}`).toString("base64");

  controller.abort();

  await ended;

  expect(processes).toContain(server.origin);

  expect(processes).not.toContain(server.token);

  expect(processes).not.toContain(encoded);
}

test.skipIf(process.platform === "win32")(
  "keeps the token out of process arguments",
  expectHiddenToken,
  10_000,
);
