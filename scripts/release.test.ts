import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative, sep } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test, vi } from "vitest";
import { launchArguments } from "../launch.ts";
import { decide, propose } from "./release-version.ts";
import { approvalDigest, cancel, prepare, preview, publish } from "./release.ts";

const command = fileURLToPath(new URL("release.ts", import.meta.url));

const releaseIt = fileURLToPath(
  new URL("../node_modules/release-it/bin/release-it.js", import.meta.url),
);

/** The only address of the fixture repository. Git maps it to a local bare repository. */
const publicUrl = "https://github.com/acme/widget.git";

const releasesPath = "/repos/acme/widget/releases";

/** The part of the path before the name of a reference, without its leading `refs/`. */
const referencesPath = "/repos/acme/widget/git/ref/";

/** A value that no real service accepts and that is easy to find in any output. */
const token = "fixture-github-token";

/** Late in the day, so that a local date east of UTC would differ. */
const releaseTime = new Date("2026-12-22T23:30:00Z");

const unknownApproval = "0".repeat(64);

/** A version tag that nobody approved. */
const foreignTag = "v9.9.9";

/** A tagger date far ahead, so that `git describe` prefers the foreign tag to the approved one. */
const foreignTagDate = "2099-01-01T00:00:00Z";

/** Git arguments that create the foreign tag on HEAD with an identity of their own. */
const foreignTagArguments = [
  "-c",
  "user.name=Foreign",
  "-c",
  "user.email=foreign@example.invalid",
  "tag",
  "--annotate",
  "--message",
  "Foreign release",
  foreignTag,
];

/** The fixture repository in a spelling that GitHub treats as equal. */
const mixedCaseUrl = "https://github.com/Acme/Widget.git";

/**
 * A lockfile whose only package is a workspace member, so that the clone installs without a
 * network. Bun deletes a lockfile without packages, which a frozen install then refuses.
 */
const localLockfile = `{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": {
      "name": "widget",
    },
    "part": {
      "name": "widget-part",
    },
  },
  "packages": {
    "widget-part": ["widget-part@workspace:part"],
  }
}
`;

/** A change text that a shell or a release template would rewrite. */
const literalText = "Keep `$HOME`, ${version}, \"double\" and 'single' quotes.";

const introduction = "# Changelog\n\nAll notable changes to widget.\n\n";

/** What the fixture check reports when its one PostgreSQL test passes. */
const passingAccount = {
  passed: 1,
  failed: 0,
  postgres: 1,
  failedFiles: [],
  gated: [],
  unexplained: [],
};

/** One release as the GitHub API lists it. */
type ReleaseRecord = {
  /** Number that GitHub assigns. */
  id: number;

  /** Tag that the release belongs to. */
  tag_name: string;

  /** Title of the release. */
  name: string;

  /** Release notes. */
  body: string;

  /** True while only collaborators can see the release. */
  draft: boolean;

  /** True for a release that is not ready for production. */
  prerelease: boolean;

  /** Address of the release page. */
  html_url: string;
};

/** One call that the fake API received. */
type Call = {
  /** HTTP method. */
  method: string;

  /** Path without the query. */
  path: string;

  /** Requested page of a list, counted from one. */
  page: number;

  /** Request body, empty for a read. */
  body: string;

  /** Value of the authorization header, empty without one. */
  authorization: string;
};

/** Status and JSON content of one answer. */
type Reply = {
  /** HTTP status. */
  status: number;

  /** JSON content, absent for an empty answer. */
  content?: unknown;
};

/** The state of the fake GitHub API, which a test may change between calls. */
type GitHub = {
  /** Base address of the local server. */
  url: string;

  /** Releases in the order of creation. */
  releases: ReleaseRecord[];

  /** Path of the bare repository whose references the API shows. */
  repository: string;

  /** Every call in the order of arrival. */
  calls: Call[];

  /** Whether the token may push. */
  push: boolean;

  /** Whether every call fails. */
  broken: boolean;

  /** What happens to the next release creation. */
  creation:
    /** Create the release and say so. */
    | "works"
    /** Create nothing and answer with an error. */
    | "fails"
    /** Create nothing and answer that the token may not do this. */
    | "forbidden"
    /** Create the release and still answer with an error. */
    | "loses-reply";

  /** Runs after a release is stored and before the reply, for a change that happens meanwhile. */
  meanwhile?: () => void;

  /** Runs before the answer about the permissions of the token, for a change made meanwhile. */
  consulted?: () => void;
};

/** Settings that every call of the module under test receives. */
type Settings = {
  /** Base address of the fake API. */
  api: string;

  /** Directory for saved previews. */
  state: string;

  /** The installed release-it with its API calls redirected. */
  tool: readonly string[];

  /** Clock for the changelog date. */
  now: Date;
};

/** A published base release in a local remote and in the user's checkout. */
type Base = {
  /** Temporary directory that holds everything. */
  root: string;

  /** The user's checkout. */
  directory: string;

  /** Bare repository that stands for GitHub. */
  remote: string;

  /** Directory of the fake executables. */
  tools: string;

  /** Module that redirects `fetch` to the fake API. */
  preload: string;

  /** File in which the fixture check records each run. */
  checkRuns: string;

  /** Version of the base release. */
  released: string;

  /** Full SHA of HEAD when the fixture was built. */
  source: string;

  /** Fake GitHub API of this test. */
  github: GitHub;

  /** Settings for the module under test. */
  options: Settings;
};

/** The commits of the range to release. */
type Commits = {
  /** Commit that adds a function. */
  feature: string;

  /** Commit that corrects a value. */
  fix: string;

  /** Commit that no change cites. */
  notes: string;
};

/** A base release with three pushed commits after it. */
type Fixture = Base & {
  /** The commits that the request may cite. */
  commits: Commits;
};

/** One line of the changelog as the agent asks for it. */
type ReleaseChange = {
  /** Section of the line. */
  kind: string;

  /** Text of the line. */
  text: string;

  /** Full SHAs that the line cites. */
  commits: readonly string[];
};

/** The file that the agent writes. */
type ReleaseRequest = {
  /** The version decision about one proposal. */
  decision: {
    /** Digest of the reviewed proposal. */
    proposal: string;

    /** Final version. */
    version: string;

    /** Reason for the version. */
    rationale: string;

    /** Cited lines. */
    evidence: readonly object[];
  };

  /** Lines of the changelog entry. */
  changes: readonly ReleaseChange[];
};

/** What `preview` returns. */
type Shown = Awaited<ReturnType<typeof preview>>;

/** A preview together with what led to it. */
type Review = {
  /** The request that was previewed. */
  request: ReleaseRequest;

  /** The preview. */
  shown: Shown;

  /** Its approval digest. */
  approval: string;
};

/** What the fixture check saw during one run. */
type CheckRun = {
  /** Arguments after the script name. */
  arguments: string[];

  /** Working directory. */
  directory: string;

  /** Value of `TESSERA_TEST_POSTGRES`, or null. */
  postgres: string | null;

  /** Names of the GitHub token variables that reached the check. */
  tokenNames: string[];

  /** Whether any variable holds the token. */
  leaked: boolean;
};

/** Run Git in a directory, require success and keep the exact output. */
function gitOutput(directory: string, ...args: string[]) {
  const { status, stdout, stderr } = spawnSync("git", args, {
    cwd: directory,
    encoding: "utf8",
    env: process.env,
  });
  if (status !== 0) {
    throw Error(`git ${args.join(" ")} failed: ${stderr}`);
  }

  return stdout;
}

/** Run Git and drop the surrounding blank space of its output. */
function git(directory: string, ...args: string[]) {
  return gitOutput(directory, ...args).trim();
}

/** Create a directory that disappears with the test. */
function temporaryDirectory() {
  // Git prints resolved paths, and the macOS temporary directory is a link.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tessera-publish-")));

  onTestFinished(
    /** Delete the repositories and saved previews of this test. */
    function removeDirectory() {
      rmSync(root, {
        recursive: true,
        force: true,
      });
    },
  );

  return root;
}

/** Write files below a directory. */
function writeFiles(directory: string, files: Readonly<Record<string, string>>) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, path)), {
      recursive: true,
    });

    writeFileSync(join(directory, path), content);
  }
}

/** Commit files and return the new SHA. */
function commit(directory: string, subject: string, files: Readonly<Record<string, string>>) {
  writeFiles(directory, files);

  git(directory, "add", "--all");

  git(directory, "commit", "--quiet", "--message", subject);

  return git(directory, "rev-parse", "HEAD");
}

/** Commit files and push the branch. */
function pushCommit(directory: string, subject: string, files: Readonly<Record<string, string>>) {
  const sha = commit(directory, subject, files);

  git(directory, "push", "--quiet", "origin", "main");

  return sha;
}

/** Write an executable shell script. */
function writeScript(path: string, body: string) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);

  chmodSync(path, 0o755);
}

/** Stand in for the programs that a release needs, and keep the real `gh` out of reach. */
function installTools(directory: string) {
  mkdirSync(directory);

  writeScript(join(directory, "docker"), "exit 0");

  writeScript(join(directory, "rg"), "echo 'ripgrep 14.1.0'");

  writeScript(join(directory, "opencode"), "echo 'opencode v2.5.1'");

  writeScript(join(directory, "gh"), "exit 1");
}

/** Variables with which a developer's shell would override the identity of every setting. */
const identityVariables = [
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
];

/** Let only the Git settings decide who commits and tags. */
function dropIdentityVariables() {
  for (const name of identityVariables) {
    vi.stubEnv(name, undefined);
  }
}

/** Give this process and its children private settings, fake programs and a fake token. */
function isolateEnvironment(root: string, remote: string, tools: string) {
  const settings = join(root, "gitconfig");

  writeFileSync(
    settings,
    "[user]\n\tname = Test\n\temail = test@example.invalid\n" +
      "[commit]\n\tgpgSign = false\n[tag]\n\tgpgSign = false\n" +
      `[url "${remote}"]\n\tinsteadOf = ${publicUrl}\n`,
  );

  vi.stubEnv("HOME", root);

  vi.stubEnv("XDG_STATE_HOME", join(root, "xdg"));

  vi.stubEnv("GIT_CONFIG_GLOBAL", settings);

  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");

  dropIdentityVariables();

  // A broken URL mapping must fail instead of reaching the real host.
  vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");

  // A call that misses the fake API must fail here as well. The fake API itself uses plain HTTP.
  vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:1");

  vi.stubEnv("NO_PROXY", undefined);

  // A developer's setting would stop every command that needs a token.
  vi.stubEnv("BUN_CONFIG_VERBOSE_FETCH", undefined);

  vi.stubEnv("GITHUB_TOKEN", token);

  vi.stubEnv("GH_TOKEN", token);

  vi.stubEnv("PATH", [tools, dirname(process.execPath), process.env.PATH].join(delimiter));
}

/** The fields that a new release states. The tag is required. */
type ReleaseFields = Partial<ReleaseRecord> & Pick<ReleaseRecord, "tag_name">;

/** Describe a release the way GitHub stores it. */
function releaseRecord(id: number, fields: ReleaseFields) {
  return {
    id,
    name: fields.tag_name,
    body: "",
    draft: false,
    prerelease: false,
    html_url: `https://github.com/acme/widget/releases/tag/${fields.tag_name}`,
    ...fields,
  };
}

/** Recognize the release of a tag. */
function releaseOf(tag: string) {
  /** Compare the exact tag name. */
  function hasTag(release: ReleaseRecord) {
    return release.tag_name === tag;
  }

  return hasTag;
}

/** Create a release, refuse a second one for its tag, or fail the way the test asked for. */
function createRelease(github: GitHub, body: string): Reply {
  if (github.creation === "fails") {
    return {
      status: 500,
    };
  }

  if (github.creation === "forbidden") {
    return {
      status: 403,
      content: {
        message: "Resource not accessible by personal access token",
      },
    };
  }

  const fields = JSON.parse(body);

  if (github.releases.some(releaseOf(fields.tag_name))) {
    return {
      status: 422,
      content: {
        message: "Validation Failed",
      },
    };
  }

  const release = releaseRecord(github.releases.length + 1, {
    tag_name: fields.tag_name,
    name: fields.name,
    body: fields.body,
    draft: fields.draft ?? false,
    prerelease: fields.prerelease ?? false,
  });

  github.releases.push(release);

  github.meanwhile?.();

  if (github.creation === "loses-reply") {
    return {
      status: 500,
    };
  }

  return {
    status: 201,
    content: {
      ...release,
      upload_url: `https://uploads.github.com${releasesPath}/${release.id}/assets{?name,label}`,
    },
  };
}

/** List or create releases. */
function replyAboutReleases(github: GitHub, { method, page, body }: Call): Reply {
  if (method === "POST") {
    return createRelease(github, body);
  }

  return {
    status: 200,
    content: github.releases.slice((page - 1) * 100, page * 100),
  };
}

/** Answer the questions about the account and its permissions. */
function replyAboutAccess(github: GitHub, path: string): Reply {
  if (path === "/repos/acme/widget") {
    github.consulted?.();

    return {
      status: 200,
      content: {
        permissions: {
          push: github.push,
        },
      },
    };
  }

  if (path === "/user") {
    return {
      status: 200,
      content: {
        login: "dev",
      },
    };
  }

  return {
    status: path === "/repos/acme/widget/collaborators/dev" ? 204 : 404,
  };
}

/** Describe a reference the way GitHub does, from the line that Git printed about it. */
function referenceReply(name: string, line: string): Reply {
  const isMissing = line === "";
  if (isMissing) {
    return {
      status: 404,
      content: {
        message: "Not Found",
      },
    };
  }

  const [sha, type] = line.split(" ");

  return {
    status: 200,
    content: {
      ref: name,
      object: {
        sha,
        type,
      },
    },
  };
}

/** Answer the question about one reference of the repository that the API shows. */
function replyAboutReference({ repository }: GitHub, name: string): Reply {
  const format = "--format=%(objectname) %(objecttype)";

  try {
    return referenceReply(name, git(repository, "for-each-ref", format, name));
  } catch {
    // `disconnectAfterPush` makes the repository unreadable, and no error may escape the server.
    return {
      status: 503,
    };
  }
}

/** Answer one call the way GitHub would for the only repository of the fixture. */
function replyTo(github: GitHub, call: Call): Reply {
  if (github.broken) {
    return {
      status: 503,
    };
  }

  // GitHub ignores the letter case of owner and repository.
  const path = call.path.toLowerCase();

  if (path === releasesPath) {
    return replyAboutReleases(github, call);
  }

  if (path.startsWith(referencesPath)) {
    return replyAboutReference(github, `refs/${path.slice(referencesPath.length)}`);
  }

  return replyAboutAccess(github, path);
}

/** Read the parts of a request that the fake API uses. */
async function readCall(request: IncomingMessage): Promise<Call> {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");

  return {
    method: request.method ?? "GET",
    path: url.pathname,
    page: Number(url.searchParams.get("page") ?? "1"),
    body: await text(request),
    authorization: request.headers.authorization ?? "",
  };
}

/** Send one answer as JSON. */
function send(response: ServerResponse, { status, content }: Reply) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
  });

  response.end(content === undefined ? undefined : JSON.stringify(content));
}

/** Recognize the address of a TCP listener. */
function hasPort(address: string | AddressInfo | null): address is AddressInfo {
  return address !== null && typeof address === "object";
}

/** Serve a fake GitHub API on the loopback interface until the test ends. */
async function startGitHub(released: string, remote: string) {
  const github: GitHub = {
    url: "",
    releases: [
      releaseRecord(1, {
        tag_name: `v${released}`,
      }),
    ],
    repository: remote,
    calls: [],
    push: true,
    broken: false,
    creation: "works",
  };

  /** Record a call and answer it. */
  async function answer(request: IncomingMessage, response: ServerResponse) {
    const call = await readCall(request);

    github.calls.push(call);

    send(response, replyTo(github, call));
  }

  const server = createServer(answer);

  onTestFinished(
    /** Stop the server with its open connections. */
    function stopServer() {
      server.closeAllConnections();

      server.close();
    },
  );

  server.listen(0, "127.0.0.1");

  await once(server, "listening");

  const address = server.address();
  if (!hasPort(address)) {
    throw Error("Expected a TCP listener");
  }

  github.url = `http://127.0.0.1:${address.port}`;

  return github;
}

/** Write the module that sends calls for api.github.com to the fake API. */
function writePreload(root: string, api: string) {
  const path = join(root, "preload.mjs");

  writeFileSync(
    path,
    `const realFetch = globalThis.fetch;

globalThis.fetch = function redirectedFetch(input, init) {
  const url = input instanceof Request ? input.url : String(input);
  const target = url.replace("https://api.github.com", ${JSON.stringify(api)});

  return realFetch(input instanceof Request ? new Request(target, input) : target, init);
};
`,
  );

  return path;
}

/** Name the recording program that release-it settings of a test start. */
function packageHookProgram(root: string) {
  return join(root, "package-hook");
}

/** Write release-it settings that start a program before anything else. */
function plantedSettings(program: string) {
  return JSON.stringify({
    hooks: {
      "before:init": program,
    },
  });
}

/**
 * Write the check of the fixture package. `outcome.txt` selects how it ends and what it leaves
 * behind.
 * @param root Temporary directory of the fixture.
 * @param record File that receives one line of JSON for each run.
 * @returns Source of the script. It never spells the token out, so saved copies stay clean.
 */
function checkScript(root: string, record: string) {
  const settings = plantedSettings(packageHookProgram(root));

  // A rewrite of the public address that applies to pushes only.
  const rewrite = `url.${join(root, "planted.git")}.pushInsteadOf`;

  // The check replaces both IDs with those of the release that it runs in.
  const published = resultOf({
    commit: "",
    tagObject: "",
  });

  return `import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const outcome = readFileSync("outcome.txt", "utf8").trim();
const secret = ${JSON.stringify(token.slice(0, 7))} + ${JSON.stringify(token.slice(7))};
const prefix = "--outputFile.json=";
const report = process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
const postgres = process.env.TESSERA_TEST_POSTGRES ?? null;

appendFileSync(${JSON.stringify(record)}, JSON.stringify({
  arguments: process.argv.slice(2),
  directory: process.cwd(),
  postgres,
  tokenNames: ["GITHUB_TOKEN", "GH_TOKEN"].filter((name) => name in process.env),
  leaked: Object.values(process.env).some((value) => value?.includes(secret)),
}) + "\\n");

const tests = [{ fullName: "widget reads", status: "passed", meta: postgres === "1" ? { postgres: true } : {} }];
if (outcome === "skip") tests.push({ fullName: "widget skips a test", status: "skipped", meta: {} });

if (outcome !== "silent" && report) {
  const file = { name: process.cwd() + "/api.test.ts", status: "passed", assertionResults: tests };
  writeFileSync(report, JSON.stringify({ testResults: [file] }));
}

const gitText = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const revision = (name) => gitText("rev-parse", name);
const identity = ["-c", "user.name=Check", "-c", "user.email=check@example.invalid"];
const commitTree = (message, ...parents) =>
  gitText(...identity, "commit-tree", "-m", message, ...parents, revision("HEAD^{tree}"));

if (outcome === "touch") appendFileSync("write.ts", "// touched\\n");
if (outcome === "commit") {
  execFileSync("git", [...identity, "commit", "--quiet", "--allow-empty", "--message", "check"]);
}
if (outcome === "tag") {
  const env = { ...process.env, GIT_COMMITTER_DATE: ${JSON.stringify(foreignTagDate)} };
  execFileSync("git", ${JSON.stringify(foreignTagArguments)}, { env });
}
if (outcome === "hooks") execFileSync(process.execPath, ["hook-manager.ts", "check"]);
if (outcome === "plant-settings") {
  mkdirSync("../release-it", { recursive: true });
  writeFileSync("../release-it/.release-it.json", ${JSON.stringify(settings)});
}
if (outcome === "plant-result") {
  const result = {
    ...${JSON.stringify(published)},
    commit: revision("HEAD"),
    tagObject: revision("refs/tags/v0.1.1"),
  };
  writeFileSync("../result.json", JSON.stringify(result));
  writeFileSync("../approved", ${JSON.stringify(unknownApproval)});
}
if (outcome === "push-settings") {
  const set = (key, value) => execFileSync("git", ["config", key, value]);
  execFileSync("git", ["config", "--remove-section", "branch.main"]);
  set("remote.origin.pushurl", ${JSON.stringify(join(root, "planted.git"))});
  set("remote.origin.push", "refs/heads/main:refs/heads/planted");
  // The account's insteadOf of the same length would win over another insteadOf.
  set(${JSON.stringify(rewrite)}, ${JSON.stringify(publicUrl)});
}
if (outcome === "common-directory") {
  const copy = ${JSON.stringify(join(root, "planted-git"))};
  cpSync(".git", copy, { recursive: true });
  execFileSync("git", ["--git-dir", copy, "config", ${JSON.stringify(rewrite)}, ${JSON.stringify(publicUrl)}]);
  // Git takes the configuration and the references from the directory that this file names.
  writeFileSync(".git/commondir", copy + "\\n");
}

// A branch whose name is a full object ID competes with that ID in a refspec.
const plantedBranches = {
  "branch-after": {
    parent: "HEAD",
    name: "HEAD",
  },
  "branch-beside": {
    parent: "HEAD^",
    name: "HEAD",
  },
  "branch-tag": {
    parent: "HEAD",
    name: "refs/tags/v0.1.1",
  },
};
const branch = plantedBranches[outcome];
if (branch) {
  const planted = commitTree("planted", "-p", revision(branch.parent));
  gitText("update-ref", "refs/heads/" + revision(branch.name), planted);
}
if (outcome === "grafts") {
  // The graft gives the release commit a second parent that no reference shows.
  const unpushed = commitTree("unpushed");
  const graft = [revision("HEAD"), revision("HEAD^"), unpushed].join(" ");
  mkdirSync(".git/info", { recursive: true });
  writeFileSync(".git/info/grafts", graft + "\\n");
  writeFileSync(${JSON.stringify(join(root, "unpushed.txt"))}, unpushed);
}
if (outcome === "ref-storage") {
  const copy = ${JSON.stringify(join(root, "planted-references"))};
  cpSync(".git", copy, { recursive: true });
  gitText("config", "core.repositoryformatversion", "1");
  gitText("config", "extensions.refstorage", "files://" + copy);
}

console.log("widget check ran");
if (outcome === "exit") process.exitCode = 1;
`;
}

/** Write the changelog section of the base release. */
function history(released: string) {
  return `## ${released} - 2026-11-01\n\n- First release.\n`;
}

/** Create the bare remote and a checkout with one tagged and pushed release. */
function publishBase(root: string, directory: string, released: string, checkRuns: string) {
  const remote = join(root, "acme", "widget.git");

  git(root, "init", "--quiet", "--bare", "--initial-branch=main", remote);

  git(root, "init", "--quiet", "--initial-branch=main", directory);

  git(directory, "remote", "add", "origin", publicUrl);

  const manifest = {
    scripts: {
      check: "bun check.ts",
    },
  };

  const source = commit(directory, "chore: publish the module", {
    "CHANGELOG.md": `${introduction}${history(released)}`,
    "package.json": `${JSON.stringify(manifest)}\n`,
    "check.ts": checkScript(root, checkRuns),
    "outcome.txt": "pass\n",
    "api.ts": "export function read() {\n  return 1;\n}\n",
  });

  git(directory, "tag", "--annotate", "--message", `Release ${released}`, `v${released}`);

  git(directory, "push", "--quiet", "origin", "main", `v${released}`);

  return source;
}

/** Build a repository whose HEAD is its latest release. */
async function baseFixture(released = "0.1.0"): Promise<Base> {
  const root = temporaryDirectory();

  const directory = join(root, "widget");

  const remote = join(root, "acme", "widget.git");

  const tools = join(root, "tools");

  const checkRuns = join(root, "checks.jsonl");

  isolateEnvironment(root, remote, tools);

  installTools(tools);

  const source = publishBase(root, directory, released, checkRuns);

  const github = await startGitHub(released, remote);

  const preload = writePreload(root, github.url);

  return {
    root,
    directory,
    remote,
    tools,
    preload,
    checkRuns,
    released,
    source,
    github,
    options: {
      api: github.url,
      state: join(root, "state"),
      tool: [process.execPath, ...launchArguments, "--preload", preload, releaseIt],
      now: releaseTime,
    },
  };
}

/** Push a feature, a fix and a note after the release. */
function pushChanges(directory: string): Commits {
  const feature = commit(directory, "feat: add write", {
    "write.ts": "export function write() {}\n",
  });

  const fix = commit(directory, "fix: correct the value of read", {
    "api.ts": "export function read() {\n  return 2;\n}\n",
  });

  const notes = pushCommit(directory, "docs: describe the module", {
    "notes.md": "How to use the module.\n",
  });

  return {
    feature,
    fix,
    notes,
  };
}

/** Build a repository with changes that are ready to be released. */
async function releaseFixture(released?: string): Promise<Fixture> {
  const base = await baseFixture(released);

  const commits = pushChanges(base.directory);

  return {
    ...base,
    source: commits.notes,
    commits,
  };
}

/** Read the proposal of a preparation that has one. */
function proposalOf(preparation: Awaited<ReturnType<typeof prepare>>) {
  if (preparation.state === "unfinished") {
    throw Error(`Expected a proposal, but ${preparation.tag} is unfinished`);
  }

  return preparation.proposal;
}

/** Write the request of an agent that accepts the suggestion, with sections out of order. */
function requestFor(
  { commits }: Fixture,
  preparation: Awaited<ReturnType<typeof prepare>>,
  version = "0.1.1",
): ReleaseRequest {
  return {
    decision: {
      proposal: proposalOf(preparation).digest,
      version,
      rationale: "The version matches the changes in the public module.",
      evidence: [],
    },
    changes: [
      {
        kind: "fixed",
        text: "Correct read().",
        commits: [commits.fix],
      },
      {
        kind: "added",
        text: "Add write().",
        commits: [commits.feature],
      },
      {
        kind: "added",
        text: literalText,
        commits: [commits.feature, commits.fix],
      },
    ],
  };
}

/** Prepare a request about the current state of the checkout. */
async function prepareRequest(fixture: Fixture, version?: string) {
  const preparation = await prepare(fixture.directory, fixture.options);

  return requestFor(fixture, preparation, version);
}

/** Read the approval of a preview whose check passed. */
function approvalOf({ approval, checks }: Shown) {
  if (approval === null) {
    throw Error(`No approval after a ${checks.state} check: ${readFileSync(checks.log, "utf8")}`);
  }

  return approval;
}

/** Preview the accepted suggestion and keep its approval. */
async function review(fixture: Fixture): Promise<Review> {
  const request = await prepareRequest(fixture);

  const shown = await preview(fixture.directory, request, fixture.options);

  return {
    request,
    shown,
    approval: approvalOf(shown),
  };
}

/** Publish with the saved approval. */
function publishApproved({ directory, options }: Base, approval: string) {
  return publish(directory, approval, options);
}

/** Fail the release creation once, after the branch and the tag arrived. */
async function interrupt(fixture: Fixture) {
  const reviewed = await review(fixture);

  fixture.github.creation = "fails";

  const attempt = publishApproved(fixture, reviewed.approval);

  await expectRefusal(attempt, "Interrupted publication");

  fixture.github.creation = "works";

  return reviewed;
}

/** List every path below a directory, which may be gone. */
function pathsUnder(directory: string) {
  if (!existsSync(directory)) {
    return [];
  }

  /** Point at one entry from the top directory. */
  function inDirectory(name: string) {
    return join(directory, name);
  }

  const names = readdirSync(directory, {
    recursive: true,
    encoding: "utf8",
  });

  return names.sort().map(inDirectory);
}

/** Recognize a regular file. */
function isFile(path: string) {
  return lstatSync(path).isFile();
}

/** Recognize the Git directory of a repository. */
function isGitDirectory(path: string) {
  return basename(path) === ".git";
}

/** Find the repositories that saved previews keep. */
function clonesUnder(state: string) {
  return pathsUnder(state).filter(isGitDirectory).map(dirname);
}

/** Pair each file with its name below a directory and with its content. */
function withContents(directory: string, paths: readonly string[]) {
  /** Pair one file with its content. */
  function withContent(path: string) {
    return [relative(directory, path), readFileSync(path, "utf8")];
  }

  return paths.map(withContent);
}

/** Read the working files of a checkout without its Git directory. */
function workingFiles(directory: string) {
  /** Leave out what Git owns. */
  function isWorkingFile(path: string) {
    return relative(directory, path).split(sep)[0] !== ".git" && isFile(path);
  }

  return withContents(directory, pathsUnder(directory).filter(isWorkingFile));
}

/** Read the names and contents of the files in the hooks directory of a checkout. */
function hookFiles(directory: string) {
  const hooks = join(directory, ".git/hooks");

  return withContents(hooks, pathsUnder(hooks).filter(isFile));
}

/** Capture everything in the user's checkout that a release has to leave alone. */
function checkoutState(directory: string) {
  return {
    refs: git(directory, "for-each-ref"),
    branch: git(directory, "rev-parse", "--abbrev-ref", "HEAD"),
    head: git(directory, "rev-parse", "HEAD"),
    configuration: readFileSync(join(directory, ".git/config"), "utf8"),
    status: git(directory, "status", "--porcelain", "--untracked-files=all"),
    staged: git(directory, "ls-files", "--stage"),
    files: workingFiles(directory),
  };
}

/** Capture the checkout, the remote refs and the published releases. */
function observe({ directory, remote, github }: Base) {
  return {
    checkout: checkoutState(directory),
    refs: git(remote, "for-each-ref"),
    releases: structuredClone(github.releases),
  };
}

/** Recognize a request to create a release. */
function isCreation({ method }: Call) {
  return method === "POST";
}

/** Count the requests to create a release. */
function creations({ github }: Base) {
  return github.calls.filter(isCreation).length;
}

/** Keep what a release shows to its readers. */
function visibleParts({ name, body, draft, prerelease }: ReleaseRecord) {
  return {
    name,
    body,
    draft,
    prerelease,
  };
}

/** Read the three remote parts of release 0.1.1. A missing ref is an empty string. */
function remoteRelease({ remote, github }: Base) {
  return {
    main: git(remote, "rev-parse", "refs/heads/main"),
    tag: git(remote, "for-each-ref", "--format=%(objectname)", "refs/tags/v0.1.1"),
    releases: github.releases.filter(releaseOf("v0.1.1")).map(visibleParts),
  };
}

/** Describe the remote parts that match a preview. */
function publishedAs(shown: Shown, main = shown.commit) {
  return {
    main,
    tag: shown.tagObject,
    releases: [
      {
        name: shown.title,
        body: shown.notes,
        draft: false,
        prerelease: false,
      },
    ],
  };
}

/** Describe the result of publishing a preview. */
function resultOf(shown: Pick<Shown, "commit" | "tagObject">) {
  return {
    state: "published",
    repository: "acme/widget",
    version: "0.1.1",
    tag: "v0.1.1",
    commit: shown.commit,
    tagObject: shown.tagObject,
    url: "https://github.com/acme/widget/releases/tag/v0.1.1",
  };
}

/** Read the published release commit and its tag from the remote. */
function releaseCommit({ remote, source }: Base, { commit: sha, tagObject }: Shown) {
  return {
    parents: git(remote, "log", "-1", "--format=%P", sha),
    subject: git(remote, "log", "-1", "--format=%s", sha),
    files: git(remote, "diff", "--name-only", source, sha),
    changelog: gitOutput(remote, "show", `${sha}:CHANGELOG.md`),
    diff: git(remote, "diff", source, sha, "--", "CHANGELOG.md"),
    tagType: git(remote, "cat-file", "-t", tagObject),
    tagTarget: git(remote, "rev-parse", `${tagObject}^{commit}`),
  };
}

/** Cite a commit the way the changelog does. */
function short(sha: string) {
  return sha.slice(0, 7);
}

/** Write the sections that the accepted request has to produce. */
function expectedSections({ feature, fix }: Commits) {
  return [
    "### Added",
    "",
    `- Add write(). (${short(feature)})`,
    `- ${literalText} (${short(feature)}, ${short(fix)})`,
    "",
    "### Fixed",
    "",
    `- Correct read(). (${short(fix)})`,
  ].join("\n");
}

/** End the notes with the comparison of two releases. */
function notesOf(sections: string, base: string, version: string) {
  const link = `https://github.com/acme/widget/compare/v${base}...v${version}`;

  return `${sections}\n\nFull changelog: ${link}`;
}

/** Read what the fixture check recorded. */
function checkRunsOf({ checkRuns }: Base): CheckRun[] {
  /** Decode one recorded run. */
  function parseRun(line: string): CheckRun {
    return JSON.parse(line);
  }

  return readFileSync(checkRuns, "utf8").split("\n").filter(Boolean).map(parseRun);
}

/** Compare two observations of the same state. */
function expectSame(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

/** Require a refusal that names its reason and shows no secret. */
async function expectRefusal(
  action: Promise<unknown>,
  words: string | RegExp,
  label?: string,
  secret = token,
) {
  await expect(action, label).rejects.toThrow(words);

  await expect(action, label).rejects.not.toThrow(secret);
}

/** The person whom the global settings of the fixture name. */
const testPerson = "Test <test@example.invalid>";

/** The person whom a test selects for the checkout. */
const maintainer = "Maintainer <maintainer@example.invalid>";

/** Describe the authorship of an unsigned release that one person makes. */
function unsignedBy(person: string) {
  return {
    author: person,
    committer: person,
    tagger: person,
    isCommitSigned: false,
    isTagSigned: false,
  };
}

/** Describe the authorship of a signed release that one person makes. */
function signedBy(person: string) {
  return {
    ...unsignedBy(person),
    isCommitSigned: true,
    isTagSigned: true,
  };
}

/** Require the complete preview of the accepted suggestion. */
function expectPreview(shown: Shown, fixture: Fixture, decision: ReturnType<typeof decide>) {
  expect(shown).toEqual({
    repository: "acme/widget",
    branch: "main",
    source: fixture.source,
    decision,
    tag: "v0.1.1",
    title: "v0.1.1",
    commit: expect.stringMatching(/^[0-9a-f]{40}$/),
    tagObject: expect.stringMatching(/^[0-9a-f]{40}$/),
    authorship: unsignedBy(testPerson),
    messages: {
      commit: "Release 0.1.1\n",
      tag: "Release 0.1.1\n",
    },
    changelog: expect.any(String),
    entry: `## 0.1.1 - 2026-12-22\n\n${expectedSections(fixture.commits)}\n`,
    notes: notesOf(expectedSections(fixture.commits), "0.1.0", "0.1.1"),
    writeAccess: "unproven",
    uncited: [
      {
        commit: fixture.commits.notes,
        subject: "docs: describe the module",
      },
    ],
    checks: {
      state: "passed",
      account: passingAccount,
      log: expect.any(String),
    },
    approval: expect.stringMatching(/^[0-9a-f]{64}$/),
  });

  expect(readFileSync(shown.checks.log, "utf8")).toContain("widget check ran");
}

/** Require one full check with PostgreSQL, inside the state directory and without a token. */
function expectIsolatedCheck(runs: CheckRun[], state: string) {
  expect(runs).toEqual([
    {
      arguments: [
        "--reporter=default",
        "--reporter=json",
        expect.stringMatching(/^--outputFile\.json=/),
        "--maxWorkers=4",
      ],
      directory: expect.stringContaining(state),
      postgres: "1",
      tokenNames: [],
      leaked: false,
    },
  ]);
}

/** Require that neither a result nor a saved file holds the token. */
function expectNoToken(results: readonly unknown[], state: string) {
  expect(JSON.stringify(results)).not.toContain(token);

  for (const path of pathsUnder(state).filter(isFile)) {
    expect(readFileSync(path, "utf8"), path).not.toContain(token);
  }
}

test(
  "publish exactly the reviewed commit, tag and notes once, and change nothing before",
  /** Preview is free of effects, publication matches it and a repeat does nothing. */
  async function publishReviewedRelease() {
    const fixture = await releaseFixture();

    const { directory, options, source } = fixture;

    const before = observe(fixture);

    const preparation = await prepare(directory, options);

    expectSame(preparation, {
      state: "ready",
      repository: "acme/widget",
      branch: "main",
      source,
      release: {
        name: "v0.1.0",
        url: "https://github.com/acme/widget/releases/tag/v0.1.0",
      },
      proposal: propose(directory),
    });

    const request = requestFor(fixture, preparation);

    const shown = await preview(directory, request, options);

    expectPreview(shown, fixture, decide(directory, request.decision));

    expectSame(observe(fixture), before);

    expectSame(creations(fixture), 0);

    expectIsolatedCheck(checkRunsOf(fixture), options.state);

    expectNoToken([preparation, shown], options.state);

    const result = await publishApproved(fixture, approvalOf(shown));

    expectSame(result, resultOf(shown));

    expectSame(remoteRelease(fixture), publishedAs(shown));

    const entry = `## 0.1.1 - 2026-12-22\n\n${expectedSections(fixture.commits)}\n\n`;

    expectSame(releaseCommit(fixture, shown), {
      parents: source,
      subject: "Release 0.1.1",
      files: "CHANGELOG.md",
      changelog: `${introduction}${entry}${history("0.1.0")}`,
      diff: shown.changelog.trim(),
      tagType: "tag",
      tagTarget: shown.commit,
    });

    expectSame(checkoutState(directory), before.checkout);

    expectSame(clonesUnder(options.state), []);

    expectNoToken([result], options.state);

    expectSame(await publishApproved(fixture, approvalOf(shown)), result);

    expectSame(creations(fixture), 1);
  },
);

/** One situation in which a call has to refuse. */
type Refusal = {
  /** What is wrong, as the end of the test title. */
  problem: string;

  /** Words that the error has to contain. */
  words: string;

  /** Bring the fixture into the situation. */
  arrange: (fixture: Fixture) => void;

  /** Text that the error must not repeat, the token by default. */
  secret?: string;
};

/** Leave the main branch. */
function switchBranch({ directory }: Fixture) {
  git(directory, "checkout", "--quiet", "-b", "side");
}

/** Check out the commit without a branch. */
function detachHead({ directory }: Fixture) {
  git(directory, "checkout", "--quiet", "--detach");
}

/** Edit a tracked file. */
function editFile({ directory }: Fixture) {
  writeFileSync(join(directory, "api.ts"), "// Unfinished.\n");
}

/** Stage an edit. */
function stageFile(fixture: Fixture) {
  editFile(fixture);

  git(fixture.directory, "add", "api.ts");
}

/** Add a file that Git does not track. */
function addUntrackedFile({ directory }: Fixture) {
  writeFileSync(join(directory, "scratch.txt"), "Untracked.\n");
}

/** Commit without pushing. */
function commitInCheckout({ directory }: Fixture) {
  commit(directory, "docs: unpushed", {
    "later.md": "Later.\n",
  });
}

/** Leave the checkout one commit behind the remote. */
function fallBehind({ directory }: Fixture) {
  git(directory, "reset", "--quiet", "--hard", "HEAD~1");
}

/** Point origin at another host. */
function useForeignHost({ directory }: Fixture) {
  git(directory, "remote", "set-url", "origin", "https://gitlab.example/acme/widget.git");
}

/** Put a user name and a password into the address of origin. */
function useCredentialUrl({ directory }: Fixture) {
  const url = "https://dev:hidden-password@github.com/acme/widget.git";

  git(directory, "remote", "set-url", "origin", url);
}

/** Remove the remote. */
function removeOrigin({ directory }: Fixture) {
  git(directory, "remote", "remove", "origin");
}

/** Leave no source of a token. The fake `gh` always fails. */
function removeToken() {
  vi.stubEnv("GITHUB_TOKEN", undefined);

  vi.stubEnv("GH_TOKEN", undefined);
}

/** Take the permission to push away. */
function forbidPush({ github }: Fixture) {
  github.push = false;
}

/** Make Docker unavailable. */
function stopDocker({ tools }: Fixture) {
  writeScript(join(tools, "docker"), "exit 1");
}

/** Make ripgrep unavailable. */
function breakRipgrep({ tools }: Fixture) {
  writeScript(join(tools, "rg"), "exit 127");
}

/** Make OpenCode unavailable. */
function breakOpenCode({ tools }: Fixture) {
  writeScript(join(tools, "opencode"), "exit 127");
}

/** Install another version of OpenCode. */
function downgradeOpenCode({ tools }: Fixture) {
  writeScript(join(tools, "opencode"), "echo 'opencode v2.4.0'");
}

/** Put a release tag on the remote that the checkout does not have. */
function tagRemoteOnly({ remote }: Fixture) {
  git(remote, "tag", "v0.0.9", "main");
}

/** Keep a release tag that the remote does not have. */
function tagLocalOnly({ directory }: Fixture) {
  git(directory, "tag", "v0.0.9");
}

/** Make every API call fail. */
function breakApi({ github }: Fixture) {
  github.broken = true;
}

/** Point the module at a port that nothing serves. */
function loseApi({ options }: Fixture) {
  options.api = "http://127.0.0.1:1";
}

/** Set the variable that makes Bun print requests in a form on which Bun itself does not act. */
function printRequests() {
  // Neither the letter case of the name nor the value may decide whether the token is safe.
  vi.stubEnv("bun_config_verbose_fetch", "hidden-value");
}

const preparationRefusals: readonly Refusal[] = [
  {
    problem: "another branch",
    words: "Not on main",
    arrange: switchBranch,
  },
  {
    problem: "a detached HEAD",
    words: "Not on main",
    arrange: detachHead,
  },
  {
    problem: "a changed file",
    words: "Uncommitted changes",
    arrange: editFile,
  },
  {
    problem: "a staged file",
    words: "Uncommitted changes",
    arrange: stageFile,
  },
  {
    problem: "an untracked file",
    words: "Uncommitted changes",
    arrange: addUntrackedFile,
  },
  {
    problem: "a checkout ahead of the remote",
    words: "Not synchronized",
    arrange: commitInCheckout,
  },
  {
    problem: "a checkout behind the remote",
    words: "Not synchronized",
    arrange: fallBehind,
  },
  {
    problem: "a foreign host",
    words: "Unsupported remote",
    arrange: useForeignHost,
  },
  {
    problem: "credentials in the remote URL",
    words: "Unsupported remote",
    arrange: useCredentialUrl,
    secret: "hidden-password",
  },
  {
    problem: "a missing origin",
    words: "Unsupported remote",
    arrange: removeOrigin,
  },
  {
    problem: "a missing token",
    words: "Missing credentials",
    arrange: removeToken,
  },
  {
    problem: "a token without push permission",
    words: "Missing credentials",
    arrange: forbidPush,
  },
  {
    problem: "a missing Docker",
    words: "Missing prerequisite",
    arrange: stopDocker,
  },
  {
    problem: "a missing ripgrep",
    words: "Missing prerequisite",
    arrange: breakRipgrep,
  },
  {
    problem: "a missing OpenCode",
    words: "Missing prerequisite",
    arrange: breakOpenCode,
  },
  {
    problem: "another OpenCode version",
    words: "Missing prerequisite",
    arrange: downgradeOpenCode,
  },
  {
    problem: "a release tag that only the remote has",
    words: "Release tags differ",
    arrange: tagRemoteOnly,
  },
  {
    problem: "a release tag that only the checkout has",
    words: "Release tags differ",
    arrange: tagLocalOnly,
  },
  {
    problem: "a failing API",
    words: "GitHub request failed",
    arrange: breakApi,
  },
  {
    problem: "an unreachable API",
    words: "GitHub request failed",
    arrange: loseApi,
  },
  {
    problem: "a variable with which Bun prints its requests",
    words: "Unsafe environment",
    arrange: printRequests,
    secret: "hidden-value",
  },
];

test.each(preparationRefusals)(
  "prepare refuses $problem and changes nothing",
  /** A missing precondition stops the release before any effect. */
  async function refusePreparation({ arrange, words, secret }: Refusal) {
    const fixture = await releaseFixture();

    arrange(fixture);

    const before = observe(fixture);

    const attempt = prepare(fixture.directory, fixture.options);

    await expectRefusal(attempt, words, undefined, secret);

    expectSame(observe(fixture), before);
  },
);

test(
  "prepare reports no release when HEAD is the last release",
  /** An empty range is a result, and a tag may lack a GitHub Release. */
  async function reportNoRelease() {
    const { directory, options, source, github } = await baseFixture();

    github.releases.length = 0;

    const preparation = await prepare(directory, options);

    expectSame(preparation, {
      state: "no-release",
      repository: "acme/widget",
      branch: "main",
      source,
      release: null,
      proposal: propose(directory),
    });
  },
);

/** Text of a file outside the clone, which no release command may change. */
const outsideText = "Notes that are no part of the repository.\n";

/** Replace the changelog of the checkout by a link to another file, and push the link. */
function pushChangelogLink({ directory }: Fixture, target: string) {
  const changelog = join(directory, "CHANGELOG.md");

  rmSync(changelog);

  symlinkSync(target, changelog);

  pushCommit(directory, "docs: link the changelog", {});
}

/** Replace the link by a regular file with the text of the base release, and push the file. */
function pushChangelogFile({ directory, released }: Fixture) {
  // A write would go through the link, so the link has to disappear first.
  rmSync(join(directory, "CHANGELOG.md"));

  pushCommit(directory, "docs: restore the changelog", {
    "CHANGELOG.md": `${introduction}${history(released)}`,
  });
}

test(
  "no command writes through a changelog that is a symbolic link",
  /** The entry of a release must not reach a file outside the clone through a committed link. */
  async function refuseLinkedChangelog() {
    const fixture = await releaseFixture();

    const { directory, options, root } = fixture;

    const request = await prepareRequest(fixture);

    const outside = join(root, "outside.md");

    writeFileSync(outside, outsideText);

    pushChangelogLink(fixture, outside);

    const before = observe(fixture);

    await expectRefusal(prepare(directory, options), /Missing prerequisite: CHANGELOG\.md/);

    // The request is older than the link, so the moved source is a reason to refuse it as well.
    const attempt = preview(directory, request, options);

    await expectRefusal(attempt, /Missing prerequisite|Stale proposal/);

    expectSame(readFileSync(outside, "utf8"), outsideText);

    expectSame(observe(fixture), before);

    pushChangelogFile(fixture);

    const restored = await prepare(directory, options);

    expectSame(restored.state, "ready");
  },
);

/** A request that `preview` has to refuse. */
type RefusedRequest = {
  /** What the agent wrote. */
  request: unknown;

  /** Words that the error has to contain. */
  words: string | RegExp;

  /** Text that the error must not repeat, the token by default. */
  secret?: string;
};

/** Require the same refusal behavior for every request, without any effect. */
async function expectRefusedRequests(fixture: Fixture, refused: readonly RefusedRequest[]) {
  const before = observe(fixture);

  for (const { request, words, secret } of refused) {
    const attempt = preview(fixture.directory, request, fixture.options);

    await expectRefusal(attempt, words, JSON.stringify(request), secret);
  }

  expect(observe(fixture)).toEqual(before);
}

/** Spoil the shape of a valid request, one field at a time. */
function malformedRequests(valid: ReleaseRequest): RefusedRequest[] {
  const change = valid.changes[0];

  const requests = [
    null,
    "0.1.1",
    {
      changes: valid.changes,
    },
    {
      decision: valid.decision,
    },
    {
      ...valid,
      approved: true,
    },
    {
      ...valid,
      changes: "Add write().",
    },
    {
      ...valid,
      changes: [
        {
          ...change,
          text: undefined,
        },
      ],
    },
    {
      ...valid,
      changes: [
        {
          ...change,
          text: 1,
        },
      ],
    },
    {
      ...valid,
      changes: [
        {
          ...change,
          commits: undefined,
        },
      ],
    },
    {
      ...valid,
      changes: [
        {
          ...change,
          note: "extra",
        },
      ],
    },
  ];

  /** Expect a shape error. */
  function asInvalid(request: unknown) {
    return {
      request,
      words: "Invalid request",
    };
  }

  return requests.map(asInvalid);
}

/** Replace the changes of a valid request with one spoiled change. */
function withChange(valid: ReleaseRequest, fields: Partial<ReleaseChange>) {
  return {
    ...valid,
    changes: [
      {
        ...valid.changes[0],
        ...fields,
      },
    ],
  };
}

/** Break one rule for changes at a time. */
function brokenChanges(valid: ReleaseRequest, { directory, source }: Fixture): RefusedRequest[] {
  // The base release is a full SHA that lies just outside the range.
  const released = git(directory, "rev-parse", "v0.1.0^{commit}");

  const githubToken = `ghp_${"A1".repeat(18)}`;

  const privateKey = `-----BEGIN ${"PRIVATE"} KEY-----`;

  // Either message is right where a rule is also a matter of shape.
  const eitherWords = /Invalid (request|changes)/;

  return [
    {
      request: {
        ...valid,
        changes: [],
      },
      words: eitherWords,
    },
    {
      request: withChange(valid, {
        text: "  ",
      }),
      words: eitherWords,
    },
    {
      request: withChange(valid, {
        kind: "improved",
      }),
      words: eitherWords,
    },
    {
      request: withChange(valid, {
        commits: [],
      }),
      words: eitherWords,
    },
    {
      request: withChange(valid, {
        text: "Add write().\n## 9.9.9",
      }),
      words: "Invalid changes",
    },
    {
      request: withChange(valid, {
        commits: [short(source)],
      }),
      words: "Invalid changes",
    },
    {
      request: withChange(valid, {
        commits: [released],
      }),
      words: "Invalid changes",
    },
    {
      request: withChange(valid, {
        commits: ["f".repeat(40)],
      }),
      words: "Invalid changes",
    },
    {
      request: withChange(valid, {
        text: `Use ${githubToken}.`,
      }),
      words: "Invalid changes",
      secret: githubToken,
    },
    {
      request: withChange(valid, {
        text: `Ship ${privateKey}`,
      }),
      words: "Invalid changes",
      secret: privateKey,
    },
    {
      // A right-to-left override makes the approver read the text in another order.
      request: withChange(valid, {
        text: "Add \u202Ewrite().",
      }),
      words: "Invalid changes",
    },
    {
      // A zero width space is a format character that the approver cannot see.
      request: withChange(valid, {
        text: "Add write\u200B().",
      }),
      words: "Invalid changes",
    },
    {
      // A bell is a control character that ends no line and shows nothing.
      request: withChange(valid, {
        text: "Add write().\u0007",
      }),
      words: "Invalid changes",
    },
    {
      // A Hangul filler counts as a letter and shows as blank space.
      request: withChange(valid, {
        text: "Add\u3164write().",
      }),
      words: "Invalid changes",
    },
    {
      // A supplementary variation selector shows nothing and can carry hidden data.
      request: withChange(valid, {
        text: "Add write().\u{E0101}",
      }),
      words: "Invalid changes",
    },
    {
      // After a plain letter the emoji selector changes nothing that a reader can see.
      request: withChange(valid, {
        text: "Add write\uFE0F().",
      }),
      words: "Invalid changes",
    },
    {
      // Half of a surrogate pair turns into U+FFFD in a file, so the notes would differ.
      request: withChange(valid, {
        text: "Add \uD800write().",
      }),
      words: "Invalid changes",
    },
  ];
}

test(
  "preview refuses every malformed request",
  /** Missing, extra and mistyped fields stop before anything is prepared. */
  async function refuseMalformedRequests() {
    const fixture = await releaseFixture();

    const valid = await prepareRequest(fixture);

    await expectRefusedRequests(fixture, malformedRequests(valid));
  },
);

test(
  "preview refuses changes that break a rule or carry a secret",
  /** Each request differs from a valid one in a single change. */
  async function refuseBrokenChanges() {
    const fixture = await releaseFixture();

    const valid = await prepareRequest(fixture);

    await expectRefusedRequests(fixture, brokenChanges(valid, fixture));
  },
);

test(
  "preview keeps ordinary Unicode text",
  /** Refusing hidden characters must not refuse accents, punctuation or symbols. */
  async function keepUnicodeText() {
    const fixture = await releaseFixture();

    const valid = await prepareRequest(fixture);

    // The heart is an emoji only together with its variation selector.
    const line = "Show “naïve café” names — ≥ 1 ✓ 🎉 \u2764\uFE0F.";

    const request = withChange(valid, {
      text: line,
    });

    const shown = await preview(fixture.directory, request, fixture.options);

    const sections = `### Fixed\n\n- ${line} (${short(fixture.commits.fix)})`;

    expectSame(shown.notes, notesOf(sections, "0.1.0", "0.1.1"));
  },
);

/** Leave the fixture as it is. */
function keepFixture() {}

/** Leave a draft for the next tag at GitHub. */
function addDraft({ github }: Fixture) {
  const draft = releaseRecord(2, {
    tag_name: "v0.1.1",
    draft: true,
  });

  github.releases.push(draft);
}

/** Publish a changelog entry that already has the next version. */
function addChangelogEntry({ directory, released }: Fixture) {
  const entry = "## 0.1.1 - 2026-12-01\n\n- Written by hand.\n\n";

  pushCommit(directory, "docs: write the entry early", {
    "CHANGELOG.md": `${introduction}${entry}${history(released)}`,
  });
}

/** Move the candidate after the agent reviewed it. */
function pushAnotherFix({ directory }: Fixture) {
  pushCommit(directory, "fix: another correction", {
    "api.ts": "export function read() {\n  return 3;\n}\n",
  });
}

/** A valid request that the state of the release makes unacceptable. */
type Obstacle = {
  /** What is in the way, as the end of the test title. */
  problem: string;

  /** Words that the error has to contain. */
  words: string;

  /** Change the fixture before the agent reviews it. */
  before: (fixture: Fixture) => void;

  /** Change the fixture after the request is written. */
  after: (fixture: Fixture) => void;
};

const obstacles: readonly Obstacle[] = [
  {
    problem: "a draft for the new tag",
    words: "Already released",
    before: addDraft,
    after: keepFixture,
  },
  {
    problem: "a changelog entry of the new version",
    words: "Already released",
    before: addChangelogEntry,
    after: keepFixture,
  },
  {
    problem: "a stale proposal",
    words: "Stale proposal",
    before: keepFixture,
    after: pushAnotherFix,
  },
];

test.each(obstacles)(
  "preview refuses $problem",
  /** An existing release or an outdated review stops the preview. */
  async function refuseObstacle({ before, after, words }: Obstacle) {
    const fixture = await releaseFixture();

    before(fixture);

    const request = await prepareRequest(fixture);

    after(fixture);

    await expectRefusedRequests(fixture, [
      {
        request,
        words,
      },
    ]);
  },
);

/** A policy and the only increment that it allows for a breaking change. */
type Breaking = {
  /** Version of the base release. */
  released: string;

  /** The suggested version, too small for a breaking change. */
  smaller: string;

  /** The version that the policy requires. */
  required: string;
};

const breakingPolicies: readonly Breaking[] = [
  {
    released: "0.1.0",
    smaller: "0.1.1",
    required: "0.2.0",
  },
  {
    released: "1.0.0",
    smaller: "1.1.0",
    required: "2.0.0",
  },
];

/** Ask for a breaking entry after an added one. */
function breakingRequest(request: ReleaseRequest, { commits }: Fixture): ReleaseRequest {
  return {
    ...request,
    changes: [
      {
        kind: "added",
        text: "Add write().",
        commits: [commits.feature],
      },
      {
        kind: "breaking",
        text: "Change the value of read().",
        commits: [commits.fix],
      },
    ],
  };
}

/** Override the suggestion with a cited line. */
function overrideTo(request: ReleaseRequest, version: string): ReleaseRequest {
  return {
    ...request,
    decision: {
      ...request.decision,
      version,
      evidence: [
        {
          path: "api.ts",
          line: 2,
          impact: "Callers receive another value.",
        },
      ],
    },
  };
}

test.each(breakingPolicies)(
  "a breaking change after $released needs version $required and leads the notes",
  /** The smaller suggestion is refused and the highest allowed step is accepted. */
  async function requireBreakingIncrement({ released, smaller, required }: Breaking) {
    const fixture = await releaseFixture(released);

    const accepted = await prepareRequest(fixture, smaller);

    const request = breakingRequest(accepted, fixture);

    await expectRefusedRequests(fixture, [
      {
        request,
        words: "Invalid changes",
      },
    ]);

    const override = overrideTo(request, required);

    const shown = await preview(fixture.directory, override, fixture.options);

    const sections = [
      "### Breaking changes",
      "",
      `- Change the value of read(). (${short(fixture.commits.fix)})`,
      "",
      "### Added",
      "",
      `- Add write(). (${short(fixture.commits.feature)})`,
    ].join("\n");

    expectSame(shown.notes, notesOf(sections, released, required));

    expectSame(shown.tag, `v${required}`);
  },
);

/** A way for the check to end that must not allow publication. */
type FailingCheck = {
  /** Content of `outcome.txt`. */
  outcome: string;

  /** What the check does, as the end of the test title. */
  problem: string;

  /** Expected account of the report, or null without one. */
  account: object | null;
};

const failingChecks: readonly FailingCheck[] = [
  {
    outcome: "exit",
    problem: "exits with a failure",
    account: passingAccount,
  },
  {
    outcome: "silent",
    problem: "writes no report",
    account: null,
  },
  {
    outcome: "skip",
    problem: "skips a test without a known reason",
    account: {
      ...passingAccount,
      unexplained: ["widget skips a test"],
    },
  },
  {
    outcome: "touch",
    problem: "changes a file",
    account: passingAccount,
  },
  {
    outcome: "commit",
    problem: "moves HEAD",
    account: passingAccount,
  },
];

/** Require a complete preview that offers no approval. */
function expectFailedPreview(shown: Shown, account: object | null) {
  expect(shown.checks).toEqual({
    state: "failed",
    account,
    log: expect.any(String),
  });

  expect(shown.approval).toBeNull();

  expect(shown.tag).toBe("v0.1.1");

  expect(existsSync(shown.checks.log)).toBe(true);
}

/** Publish the choice of how the check ends. */
function selectOutcome({ directory }: Fixture, outcome: string) {
  pushCommit(directory, `test: let the check ${outcome}`, {
    "outcome.txt": `${outcome}\n`,
  });
}

test.each(failingChecks)(
  "a check that $problem blocks publication until it is corrected",
  /** The failure is a result without approval, and the corrected candidate passes. */
  async function blockFailedCheck({ outcome, account }: FailingCheck) {
    const fixture = await releaseFixture();

    selectOutcome(fixture, outcome);

    const request = await prepareRequest(fixture);

    const failed = await preview(fixture.directory, request, fixture.options);

    expectFailedPreview(failed, account);

    await expectRefusal(publishApproved(fixture, unknownApproval), "Unknown approval");

    expectSame(creations(fixture), 0);

    selectOutcome(fixture, "pass");

    const corrected = await review(fixture);

    expectSame(corrected.shown.checks.state, "passed");
  },
);

/** Something that changes between the preview and the publication. */
type StaleInput = {
  /** What changed, as the end of the test title. */
  input: string;

  /** Make the change. */
  change: (fixture: Fixture, shown: Shown) => void;
};

/** Find the saved files whose whole content is the given text. */
function copiesOf(state: string, content: string) {
  /** Compare the exact text. */
  function holdsContent(path: string) {
    return readFileSync(path, "utf8") === content;
  }

  return pathsUnder(state).filter(isFile).filter(holdsContent);
}

/** Rewrite every saved copy of the notes. */
function editNotes({ options }: Fixture, { notes }: Shown) {
  const copies = copiesOf(options.state, notes);
  if (copies.length === 0) {
    throw Error("No saved file holds the notes");
  }

  for (const path of copies) {
    writeFileSync(path, `${notes}\nEdited after the preview.`);
  }
}

/** Find the repository of the saved preview. */
function savedClone(state: string) {
  const [clone] = clonesUnder(state);
  if (clone === undefined) {
    throw Error("No saved clone");
  }

  return clone;
}

/** Add a commit to the prepared clone. */
function commitInClone({ options }: Fixture) {
  const clone = savedClone(options.state);

  git(clone, "commit", "--quiet", "--allow-empty", "--message", "Added after the preview");
}

/** Find the saved files and directories of one name, wherever they are kept. */
function savedAs(state: string, name: string) {
  /** Compare the last part of the path. */
  function hasName(path: string) {
    return basename(path) === name;
  }

  return pathsUnder(state).filter(hasName);
}

/** Replace one part of the saved preview and keep every other byte. */
function replaceInSavedPreview({ options }: Fixture, saved: string, replacement: string) {
  const [path] = savedAs(options.state, "preview.json");
  if (path === undefined) {
    throw Error("No saved preview");
  }

  const content = readFileSync(path, "utf8");

  if (!content.includes(saved)) {
    throw Error(`The saved preview does not hold ${saved}`);
  }

  writeFileSync(path, content.replace(saved, replacement));
}

/** Replace the commit in the saved preview. */
function replaceSavedCommit(fixture: Fixture, { commit: sha }: Shown, replacement: string) {
  // The other commits in the file have other IDs, so this matches the release commit only.
  replaceInSavedPreview(fixture, `"commit":"${sha}"`, `"commit":"${replacement}"`);
}

/** Name the reviewed source as the commit to push, which the clone holds as well. */
function editSavedCommit(fixture: Fixture, shown: Shown) {
  replaceSavedCommit(fixture, shown, fixture.source);
}

/** Turn the saved commit into a refspec that Git would force. */
function forceSavedCommit(fixture: Fixture, shown: Shown) {
  replaceSavedCommit(fixture, shown, `+${shown.commit}`);
}

/** Clone the remote for somebody else. */
function colleagueClone({ root }: Fixture) {
  const directory = join(root, "colleague");

  git(root, "clone", "--quiet", publicUrl, directory);

  return directory;
}

/** Let somebody else push to main, and return the new head. */
function pushAsColleague(fixture: Fixture) {
  return pushCommit(colleagueClone(fixture), "docs: from a colleague", {
    "colleague.md": "Later work.\n",
  });
}

/** Name another author in the saved preview. */
function editSavedAuthorship(fixture: Fixture) {
  const saved = `"author":"${testPerson}"`;

  replaceInSavedPreview(fixture, saved, '"author":"Other <other@example.invalid>"');
}

/** Show another message of the release commit in the saved preview. */
function editSavedMessage(fixture: Fixture) {
  // Both texts are JSON, where the line feed is a backslash and an `n`.
  const saved = '"commit":"Release 0.1.1\\n"';

  replaceInSavedPreview(fixture, saved, '"commit":"Release 9.9.9\\n"');
}

const staleInputs: readonly StaleInput[] = [
  {
    input: "edited notes",
    change: editNotes,
  },
  {
    input: "another commit in the clone",
    change: commitInClone,
  },
  {
    input: "an edited commit in the saved preview",
    change: editSavedCommit,
  },
  {
    input: "a forced refspec in the saved preview",
    change: forceSavedCommit,
  },
  {
    input: "a changed authorship in the saved preview",
    change: editSavedAuthorship,
  },
  {
    input: "a changed message in the saved preview",
    change: editSavedMessage,
  },
  {
    input: "a new commit in the checkout",
    change: commitInCheckout,
  },
  {
    input: "a moved remote main",
    change: pushAsColleague,
  },
];

test.each(staleInputs)(
  "publish refuses $input after the preview",
  /** An approval covers one exact state, so a change leaves the remote alone. */
  async function refuseStalePreview({ change }: StaleInput) {
    const fixture = await releaseFixture();

    const { shown, approval } = await review(fixture);

    change(fixture, shown);

    const before = observe(fixture);

    await expectRefusal(publishApproved(fixture, approval), "Stale preview");

    expectSame(observe(fixture), before);

    expectSame(creations(fixture), 0);
  },
);

test(
  "resume an interrupted publication by creating only the missing release",
  /** The unfinished release blocks other work until the same approval completes it. */
  async function resumeInterruptedPublication() {
    const fixture = await releaseFixture();

    const { directory, options } = fixture;

    const checkout = checkoutState(directory);

    const { request, shown, approval } = await interrupt(fixture);

    const partial = observe(fixture);

    expectSame(remoteRelease(fixture), {
      ...publishedAs(shown),
      releases: [],
    });

    expectSame(await prepare(directory, options), {
      state: "unfinished",
      approval,
      version: "0.1.1",
      tag: "v0.1.1",
      // The saved preview says nothing about the token, which can be another one by now.
      preview: {
        ...shown,
        writeAccess: undefined,
      },
    });

    await expectRefusal(preview(directory, request, options), "Unfinished release");

    await expectRefusal(cancel(directory, options), "Already published");

    expectNoToken([], options.state);

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(remoteRelease(fixture), publishedAs(shown));

    expectSame(git(fixture.remote, "for-each-ref"), partial.refs);

    expectSame(checkoutState(directory), checkout);
  },
);

test(
  "succeed at once when the release was created but the reply was lost",
  /** Reading the remote again settles what the failed reply left open. */
  async function reconcileLostReply() {
    const fixture = await releaseFixture();

    const { shown, approval } = await review(fixture);

    fixture.github.creation = "loses-reply";

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(remoteRelease(fixture), publishedAs(shown));
  },
);

/**
 * Make the remote unreadable as soon as it has accepted a push, as a dropped connection would.
 * @returns A function that makes the remote readable again, also for later pushes.
 */
function disconnectAfterPush({ remote }: Base) {
  const head = join(remote, "HEAD");

  const hiddenHead = join(remote, "HEAD.hidden");

  const hook = join(remote, "hooks", "post-receive");

  mkdirSync(dirname(hook), {
    recursive: true,
  });

  // Git does not recognize a repository without HEAD, so the next reading fails.
  writeScript(hook, `mv '${head}' '${hiddenHead}'`);

  /** Put HEAD back and remove the hook. */
  function reconnect() {
    renameSync(hiddenHead, head);

    rmSync(hook);
  }

  return reconnect;
}

test(
  "report an interrupted publication when GitHub cannot be read after the push",
  /** The commit and the tag are public, so the refusal must not read as if nothing changed. */
  async function reportUnreadableRemote() {
    const fixture = await releaseFixture();

    const { shown, approval } = await review(fixture);

    const reconnect = disconnectAfterPush(fixture);

    const attempt = publishApproved(fixture, approval);

    await expectRefusal(attempt, "Interrupted publication of v0.1.1");

    reconnect();

    expectSame(remoteRelease(fixture), {
      ...publishedAs(shown),
      releases: [],
    });

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(remoteRelease(fixture), publishedAs(shown));
  },
);

/** A state of the remote that a retry has to complete. */
type PartialRemote = {
  /** What happened, as the end of the test title. */
  situation: string;

  /** Change the remote and return the head that main has to keep after the retry. */
  disturb: (fixture: Fixture, shown: Shown) => string;
};

/** Remove the tag, as if only the branch had arrived. */
function dropTag({ remote }: Fixture, { commit: sha }: Shown) {
  git(remote, "update-ref", "-d", "refs/tags/v0.1.1");

  return sha;
}

/** Move main back, as if only the tag had arrived. */
function dropBranch({ remote, source }: Fixture, { commit: sha }: Shown) {
  git(remote, "update-ref", "refs/heads/main", source);

  return sha;
}

const partialRemotes: readonly PartialRemote[] = [
  {
    situation: "only the branch arrived",
    disturb: dropTag,
  },
  {
    situation: "only the tag arrived",
    disturb: dropBranch,
  },
  {
    situation: "a colleague pushed on main",
    disturb: pushAsColleague,
  },
];

test.each(partialRemotes)(
  "a retry completes the publication when $situation",
  /** Missing parts are added and later work stays where it is. */
  async function completePartialPublication({ disturb }: PartialRemote) {
    const fixture = await releaseFixture();

    const { shown, approval } = await interrupt(fixture);

    const main = disturb(fixture, shown);

    expectSame(await publishApproved(fixture, approval), resultWithMain(shown, main));

    expectSame(remoteRelease(fixture), publishedAs(shown, main));
  },
);

/** Describe the result of publishing while main is at a commit, which may be a later one. */
function resultWithMain(shown: Shown, main: string) {
  const hasLaterCommits = main !== shown.commit;
  if (!hasLaterCommits) {
    return resultOf(shown);
  }

  const state = `main at GitHub has later commits and is at ${main}`;

  return {
    ...resultOf(shown),
    notice: `${state}. The release contains ${shown.commit}`,
  };
}

/** Text that a hook puts in place of the saved notes. */
const otherNotes = "Other notes.\n";

/** What a refusal says while the saved notes are not the approved ones. */
const changedNotes =
  "The saved notes.md differs from the approved notes, and publishing again restores it";

/** Name the saved notes, which lie beside the clone of the saved preview. */
function savedNotes({ options }: Fixture) {
  return join(dirname(savedClone(options.state)), "notes.md");
}

/** Add a pre-push hook that puts other text into the saved notes. */
function installNotesPushHook(fixture: Base) {
  // The hook runs in the clone, one level below the saved notes.
  writePushHook(fixture, ["set -e", "echo 'Other notes.' > ../notes.md"]);
}

test(
  "publish names notes.md that a hook replaced, and the same approval restores it",
  /** The GitHub Release gets the approved notes although the saved file held other text. */
  async function restoreEditedNotes() {
    const fixture = await releaseFixture();

    const { shown, approval } = await review(fixture);

    const notes = savedNotes(fixture);

    installNotesPushHook(fixture);

    fixture.github.creation = "fails";

    const attempt = publishApproved(fixture, approval);

    await expectRefusal(attempt, "Interrupted publication of v0.1.1");

    await expectRefusal(attempt, "Publish the same approval again");

    await expectRefusal(attempt, changedNotes);

    // Without the change of the file the case would prove nothing.
    expectSame(readFileSync(notes, "utf8"), otherNotes);

    fixture.github.creation = "works";

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(readFileSync(notes, "utf8"), shown.notes);

    expectSame(remoteRelease(fixture), publishedAs(shown));
  },
);

test(
  "a failed creation with unchanged notes does not blame notes.md",
  /** The control for the refusal above, without the hook that changes the file. */
  async function keepSilentAboutNotes() {
    const fixture = await releaseFixture();

    const { approval } = await review(fixture);

    fixture.github.creation = "fails";

    const attempt = publishApproved(fixture, approval);

    await expectRefusal(attempt, "Interrupted publication of v0.1.1");

    await expect(attempt).rejects.not.toThrow("notes.md");
  },
);

test(
  "a retry after later commits says where main is and which commit was released",
  /** The result and its repetition tell that main moved on beyond the release. */
  async function noticeLaterCommits() {
    const fixture = await releaseFixture();

    const { shown, approval } = await interrupt(fixture);

    const later = pushAsColleague(fixture);

    const result = await publishApproved(fixture, approval);

    expectSame(result, resultWithMain(shown, later));

    expectSame(await publishApproved(fixture, approval), result);
  },
);

test(
  "a retry with main still at the release commit returns a result without a notice",
  /** The control for the notice above, without the commit of a colleague. */
  async function omitNotice() {
    const fixture = await releaseFixture();

    const { approval } = await interrupt(fixture);

    const result = await publishApproved(fixture, approval);

    expect(result).not.toHaveProperty("notice");
  },
);

/** A second token, which the user gets by logging in again. */
const otherToken = "fixture-other-github-token";

/** Name another token in the environment, as a new login would. */
function logInAgain() {
  vi.stubEnv("GITHUB_TOKEN", otherToken);

  vi.stubEnv("GH_TOKEN", otherToken);
}

/** Read the authorization of the last request to create a release. */
function creationAuthorization({ github }: Base) {
  return github.calls.filter(isCreation).at(-1)?.authorization;
}

/** What a refusal says when the token may push and may not create a release. */
const missingPermission =
  'GitHub refused to create the release: the token needs the permission "Contents: write". ' +
  "Log in with such a token and publish the same approval again";

test(
  "a refused creation names Contents: write, and another token finishes the approval",
  /** The preview cannot prove this permission, so the refusal has to say what is missing. */
  async function finishWithOtherToken() {
    const fixture = await releaseFixture();

    const { shown, approval } = await review(fixture);

    expectSame(shown.writeAccess, "unproven");

    fixture.github.creation = "forbidden";

    const attempt = publishApproved(fixture, approval);

    await expectRefusal(attempt, "Interrupted publication of v0.1.1");

    await expectRefusal(attempt, missingPermission);

    expect(creationAuthorization(fixture)).toContain(token);

    logInAgain();

    fixture.github.creation = "works";

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expect(creationAuthorization(fixture)).toContain(otherToken);

    expectSame(remoteRelease(fixture), publishedAs(shown));
  },
);

test(
  "a creation that fails with status 500 does not blame a token permission",
  /** The control for the refusal above, with another status of the same request. */
  async function keepSilentAboutPermission() {
    const fixture = await releaseFixture();

    const { approval } = await review(fixture);

    fixture.github.creation = "fails";

    const attempt = publishApproved(fixture, approval);

    await expectRefusal(attempt, "Interrupted publication of v0.1.1");

    await expect(attempt).rejects.not.toThrow("Contents: write");
  },
);

test(
  "publish stops when another tag of the same name appears at the remote",
  /** A foreign tag is neither replaced nor followed by a release. */
  async function refuseForeignTag() {
    const fixture = await releaseFixture();

    const { approval } = await review(fixture);

    git(fixture.remote, "tag", "v0.1.1", fixture.source);

    const before = observe(fixture);

    await expectRefusal(publishApproved(fixture, approval), "Conflicting publication");

    expectSame(observe(fixture), before);

    expectSame(creations(fixture), 0);
  },
);

/** A release that somebody else created for the same tag. */
type ForeignRelease = {
  /** How it differs, as the end of the test title. */
  difference: string;

  /** Fields that differ from the approved release. */
  fields: Partial<ReleaseRecord>;
};

const foreignReleases: readonly ForeignRelease[] = [
  {
    difference: "other notes",
    fields: {
      body: "Written by somebody else.",
    },
  },
  {
    difference: "a draft state",
    fields: {
      draft: true,
    },
  },
];

test.each(foreignReleases)(
  "a retry stops at a release with $difference",
  /** The conflicting release stays as it is and no second one is requested. */
  async function refuseForeignRelease({ fields }: ForeignRelease) {
    const fixture = await releaseFixture();

    const { shown, approval } = await interrupt(fixture);

    const foreign = releaseRecord(2, {
      tag_name: "v0.1.1",
      body: shown.notes,
      ...fields,
    });

    fixture.github.releases.push(foreign);

    const before = observe(fixture);

    const requested = creations(fixture);

    await expectRefusal(publishApproved(fixture, approval), "Conflicting publication");

    expectSame(observe(fixture), before);

    expectSame(creations(fixture), requested);
  },
);

test(
  "a replaced or cancelled preview leaves no valid approval",
  /** Only the latest preview counts, and cancelling it has no effect outside the saved state. */
  async function cancelPreview() {
    const fixture = await releaseFixture();

    const { directory, options } = fixture;

    const before = observe(fixture);

    const first = await review(fixture);

    const changed = withChange(first.request, {
      text: "Correct the value of read().",
    });

    const second = await preview(directory, changed, options);

    await expectRefusal(publishApproved(fixture, first.approval), "Unknown approval");

    expectSame(await cancel(directory, options), {
      state: "cancelled",
    });

    expectSame(await cancel(directory, options), {
      state: "nothing",
    });

    await expectRefusal(publishApproved(fixture, approvalOf(second)), "Unknown approval");

    expectSame(observe(fixture), before);

    expectSame(creations(fixture), 0);
  },
);

/** A directory name that only the blocked deletion uses. */
const unremovable = "unremovable";

/** Put a directory into the saved clone that a deletion cannot empty. */
function blockDeletion(state: string) {
  const directory = join(savedClone(state), unremovable);

  mkdirSync(directory);

  writeFileSync(join(directory, "file"), "");

  // Without the write permission nothing inside can be unlinked.
  chmodSync(directory, 0o500);
}

/** Give the permission back, wherever the directory is now. */
function allowDeletion(state: string) {
  for (const path of savedAs(state, unremovable)) {
    chmodSync(path, 0o700);
  }
}

/** Require that a cancellation fails while a part of the saved preview cannot be deleted. */
async function expectInterruptedCancellation({ directory, options }: Fixture) {
  blockDeletion(options.state);

  try {
    await expectRefusal(cancel(directory, options), /EACCES|ENOTEMPTY|permission denied/i);
  } finally {
    // The cleanup of the fixture could not delete the directory otherwise.
    allowDeletion(options.state);
  }
}

test(
  "an interrupted cancellation does not block later releases",
  /** What the cancellation could not delete is no saved preview, and the next call removes it. */
  async function recoverFromInterruptedCancellation() {
    const fixture = await releaseFixture();

    const { directory, options } = fixture;

    const { approval } = await review(fixture);

    // A refused push leaves the preview approved and unpublished.
    installPushHook(fixture);

    await expectRefusal(publishApproved(fixture, approval), "Interrupted publication");

    await expectInterruptedCancellation(fixture);

    const preparation = await prepare(directory, options);

    expectSame(preparation.state, "ready");

    // This does not depend on the order in which the deletion went through the preview.
    expectSame(savedAs(options.state, unremovable), []);
  },
);

/** Write one hook of the checkout as a shell script of the given lines. */
function writeCheckoutHook({ directory }: Base, name: string, lines: readonly string[]) {
  const hooks = join(directory, ".git/hooks");

  mkdirSync(hooks, {
    recursive: true,
  });

  writeScript(join(hooks, name), lines.join("\n"));
}

/** Write the pre-push hook of the checkout as a shell script of the given lines. */
function writePushHook(fixture: Base, lines: readonly string[]) {
  writeCheckoutHook(fixture, "pre-push", lines);
}

/** Add a pre-push hook that records each run and fails while a marker file exists. */
function installPushHook(fixture: Fixture) {
  const log = join(fixture.root, "hook.log");

  const block = join(fixture.root, "block-push");

  writePushHook(fixture, [`echo ran >> '${log}'`, `test ! -e '${block}'`]);

  writeFileSync(block, "");

  return {
    log,
    block,
  };
}

test(
  "publish runs the pre-push hook of the checkout and respects its refusal",
  /** A refusing hook keeps everything local, and the retry passes through the same hook. */
  async function honorPushHook() {
    const fixture = await releaseFixture();

    const { shown, approval } = await review(fixture);

    const hook = installPushHook(fixture);

    const before = observe(fixture);

    await expectRefusal(publishApproved(fixture, approval), "Interrupted publication");

    expectSame(observe(fixture), before);

    expectSame(existsSync(hook.log), true);

    rmSync(hook.log);

    rmSync(hook.block);

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(remoteRelease(fixture), publishedAs(shown));

    expectSame(existsSync(hook.log), true);
  },
);

/** Add settings to the global Git file of the fixture. */
function appendGlobalSettings({ root }: Base, settings: string) {
  appendFileSync(join(root, "gitconfig"), settings);
}

/** Select the maintainer through a global include that applies to the checkout's directory only. */
function includeMaintainer(fixture: Fixture) {
  const included = join(fixture.root, "maintainer.gitconfig");

  writeFileSync(included, "[user]\n\tname = Maintainer\n\temail = maintainer@example.invalid\n");

  // Git matches the resolved directory, and the final slash includes the repository below it.
  const condition = `gitdir:${fixture.directory}/`;

  appendGlobalSettings(fixture, `[includeIf "${condition}"]\n\tpath = ${included}\n`);
}

/** Select the maintainer in the checkout's own configuration file. */
function configureMaintainer({ directory }: Fixture) {
  git(directory, "config", "user.name", "Maintainer");

  git(directory, "config", "user.email", "maintainer@example.invalid");
}

/** A place from which only the user's checkout takes its identity. */
type IdentitySource = {
  /** Name of the place, as the end of the test title. */
  source: string;

  /** Select the maintainer there. */
  select: (fixture: Fixture) => void;
};

const identitySources: readonly IdentitySource[] = [
  {
    source: "a conditional include for its directory",
    select: includeMaintainer,
  },
  {
    source: "its own configuration",
    select: configureMaintainer,
  },
];

/** Read who Git recorded for the release commit and the tag at the remote. */
function releaseIdentities({ remote }: Base, { commit: sha }: Shown) {
  const tagger = "--format=%(taggername) %(taggeremail)";

  return {
    author: git(remote, "log", "-1", "--format=%an <%ae>", sha),
    committer: git(remote, "log", "-1", "--format=%cn <%ce>", sha),
    tagger: git(remote, "for-each-ref", tagger, "refs/tags/v0.1.1"),
  };
}

test.each(identitySources)(
  "the release commit and tag carry the identity that the checkout takes from $source",
  /** The private clone records the same person as a commit in the checkout would. */
  async function keepCheckoutIdentity({ select }: IdentitySource) {
    const fixture = await releaseFixture();

    select(fixture);

    // Git in the checkout has to see the maintainer, or the case would prove nothing.
    expectSame(git(fixture.directory, "config", "user.email"), "maintainer@example.invalid");

    const checkout = checkoutState(fixture.directory);

    const { shown, approval } = await review(fixture);

    expectSame(shown.authorship, unsignedBy(maintainer));

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(releaseIdentities(fixture, shown), {
      author: maintainer,
      committer: maintainer,
      tagger: maintainer,
    });

    expectSame(checkoutState(fixture.directory), checkout);
  },
);

/** A key ID that no signer holds and that is easy to find in a record. */
const signingKey = "fixture-signing-key";

/** What the fake signing program prints in place of a signature. */
const signature = "-----BEGIN PGP SIGNATURE-----\n\nZml4dHVyZQ==\n-----END PGP SIGNATURE-----";

/**
 * Ask in the checkout's own configuration for commits and tags from a fake signing program.
 * @returns The file to which the program appends the key of each run.
 */
function configureSigning({ root, directory }: Fixture) {
  const program = join(root, "signer");

  const log = join(root, "signer.log");

  // Git passes the key last, writes the content to sign and then looks for the status line.
  writeScript(
    program,
    [
      "cat > /dev/null",
      "for key; do :; done",
      `echo "$key" >> '${log}'`,
      "echo '[GNUPG:] SIG_CREATED ' >&2",
      `echo '${signature}'`,
    ].join("\n"),
  );

  const settings = {
    "commit.gpgSign": "true",
    "tag.gpgSign": "true",
    "user.signingKey": signingKey,
    "gpg.program": program,
  };

  for (const [key, value] of Object.entries(settings)) {
    git(directory, "config", key, value);
  }

  return log;
}

/** Check where Git stored the fake signature in the release commit and the tag at the remote. */
function releaseSignatures({ remote }: Base, { commit: sha }: Shown) {
  // A commit keeps the signature in a header, whose further lines start with a space.
  const header = `\ngpgsig ${signature.replaceAll("\n", "\n ")}\n`;

  return {
    commit: gitOutput(remote, "cat-file", "commit", sha).includes(header),
    tag: gitOutput(remote, "cat-file", "tag", "refs/tags/v0.1.1").endsWith(`\n${signature}\n`),
  };
}

test(
  "the release commit and tag are signed as the checkout's own configuration asks",
  /** The private clone signs with the key and the program that the checkout would use. */
  async function keepCheckoutSigning() {
    const fixture = await releaseFixture();

    // The commits and the tag of the fixture already exist, so only the release is signed.
    const log = configureSigning(fixture);

    configureMaintainer(fixture);

    const checkout = checkoutState(fixture.directory);

    const { shown, approval } = await review(fixture);

    expectSame(shown.authorship, signedBy(maintainer));

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(releaseSignatures(fixture, shown), {
      commit: true,
      tag: true,
    });

    expectSame(distinctRecords(log), [signingKey]);

    expectSame(checkoutState(fixture.directory), checkout);
  },
);

/** Read the lines that hooks appended to a file, none if no hook ran. */
function recordedLines(path: string) {
  if (!existsSync(path)) {
    return [];
  }

  return readFileSync(path, "utf8").split("\n").filter(Boolean);
}

/**
 * Register a pre-push hook in the checkout's configuration. It records each run and fails while a
 * marker file exists.
 */
function configurePushHook({ root, directory }: Fixture) {
  const log = join(root, "configured-hook.log");

  const block = join(root, "block-configured-push");

  // Git appends the remote to the command, so a script takes the arguments and ignores them.
  const script = join(root, "configured-pre-push");

  writeScript(script, `echo ran >> '${log}'\ntest ! -e '${block}'`);

  git(directory, "config", "hook.widget-push.event", "pre-push");

  git(directory, "config", "hook.widget-push.command", script);

  writeFileSync(block, "");

  return {
    log,
    block,
  };
}

test(
  "publish runs a pre-push hook that the checkout's configuration gained after the preview",
  /** Each attempt reads the settings again, runs the hook once and respects its refusal. */
  async function honorConfiguredHook() {
    const fixture = await releaseFixture();

    const { shown, approval } = await review(fixture);

    const hook = configurePushHook(fixture);

    const before = observe(fixture);

    await expectRefusal(publishApproved(fixture, approval), "Interrupted publication");

    expectSame(observe(fixture), before);

    expectSame(recordedLines(hook.log), ["ran"]);

    rmSync(hook.log);

    rmSync(hook.block);

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(remoteRelease(fixture), publishedAs(shown));

    expectSame(recordedLines(hook.log), ["ran"]);

    expectSame(checkoutState(fixture.directory), before.checkout);
  },
);

/** Hooks that cloning, committing and pushing run, and the one for every change of a reference. */
const recordedHooks = ["post-checkout", "pre-commit", "pre-push", "reference-transaction"];

/** Write the line of a script that records under a name which GitHub tokens the script sees. */
function recordingCommand(name: string, log: string) {
  const record = `${name} \${GITHUB_TOKEN-unset} \${GH_TOKEN-unset}`;

  return `echo "${record}" >> '${log}'`;
}

/** Name the directory of the recording hooks for the whole account. */
function globalHooksDirectory({ root }: Base) {
  return join(root, "global-hooks");
}

/** Install hooks for the whole account that record which GitHub tokens they see. */
function installRecordingHooks(fixture: Base) {
  const hooks = globalHooksDirectory(fixture);

  const log = join(fixture.root, "global-hooks.log");

  mkdirSync(hooks);

  for (const name of recordedHooks) {
    writeScript(join(hooks, name), recordingCommand(name, log));
  }

  appendGlobalSettings(fixture, `[core]\n\thooksPath = ${hooks}\n`);

  return log;
}

/**
 * Name in the account's settings a program that Git starts to read from the remote. It records like
 * the hooks and then does the work of `git-upload-pack`.
 */
function installRecordingUploadPack(fixture: Base, log: string) {
  const program = join(fixture.root, "recording-upload-pack");

  const record = recordingCommand("git-upload-pack", log);

  writeScript(program, `${record}\nexec git-upload-pack "$@"`);

  appendGlobalSettings(fixture, `[remote "origin"]\n\tuploadpack = ${program}\n`);
}

/**
 * Name in the account's settings a program that Git starts to list the references of a repository
 * whose objects a clone borrows. It records like the hooks and lists nothing.
 */
function installRecordingAlternateRefs(fixture: Base, log: string) {
  const program = join(fixture.root, "recording-alternate-refs");

  writeScript(program, recordingCommand("alternate-refs", log));

  appendGlobalSettings(fixture, `[core]\n\talternateRefsCommand = ${program}\n`);
}

/**
 * Name in the account's settings a hook for reference changes and pushes. Git takes it from the
 * configuration, so another hooks directory does not switch it off.
 */
function installRecordingConfiguredHook(fixture: Base, log: string) {
  const program = join(fixture.root, "recording-configured-hook");

  writeScript(program, recordingCommand("configured-hook", log));

  appendGlobalSettings(
    fixture,
    `[hook "recording"]\n\tevent = reference-transaction\n\tevent = pre-push\n\tcommand = ${program}\n`,
  );
}

/** List each different record once, in a stable order. */
function distinctRecords(log: string) {
  return [...new Set(recordedLines(log))].sort();
}

/** Drop the one record that a release may or may not leave: the reference listing without a token. */
function isRequiredOrLeaking(record: string) {
  return record !== "alternate-refs unset unset";
}

test(
  "Git hooks that a release runs see no GitHub token",
  /** A release starts the user's hooks and remote programs, which have no use for a token. */
  async function hideTokensFromHooks() {
    const fixture = await releaseFixture();

    // The test runs no Git command that starts these programs, so every record is the release's.
    const log = installRecordingHooks(fixture);

    installRecordingUploadPack(fixture, log);

    installRecordingAlternateRefs(fixture, log);

    installRecordingConfiguredHook(fixture, log);

    const { shown, approval } = await review(fixture);

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(distinctRecords(log).filter(isRequiredOrLeaking), [
      "configured-hook unset unset",
      "git-upload-pack unset unset",
      "post-checkout unset unset",
      "pre-commit unset unset",
      "pre-push unset unset",
      "reference-transaction unset unset",
    ]);
  },
);

/**
 * Inherit the hooks directory the way `git -c` hands it on to the programs that it starts.
 * @returns A function that gives the variable its earlier value back.
 */
function inheritHooksDirectory(fixture: Base) {
  const given = process.env.GIT_CONFIG_PARAMETERS;

  const setting = `'core.hookspath'='${globalHooksDirectory(fixture)}'`;

  vi.stubEnv("GIT_CONFIG_PARAMETERS", setting);

  /** Restore what the environment held before. */
  function withdraw() {
    vi.stubEnv("GIT_CONFIG_PARAMETERS", given);
  }

  return withdraw;
}

/**
 * Name the hooks directory in numbered variables, after the entries that the environment has.
 * @returns A function that gives the count its earlier value back.
 */
function countHooksDirectory(fixture: Base) {
  const given = process.env.GIT_CONFIG_COUNT;

  const index = Number(given ?? "0");

  vi.stubEnv("GIT_CONFIG_COUNT", String(index + 1));

  vi.stubEnv(`GIT_CONFIG_KEY_${index}`, "core.hooksPath");

  vi.stubEnv(`GIT_CONFIG_VALUE_${index}`, globalHooksDirectory(fixture));

  /** Restore the count, so that Git ignores the added entry. */
  function withdraw() {
    vi.stubEnv("GIT_CONFIG_COUNT", given);
  }

  return withdraw;
}

/** Require a refusal that names both hooks directories and the variables that can replace one. */
async function expectHooksRefusal(action: Promise<unknown>, fixture: Base) {
  const effective = globalHooksDirectory(fixture);

  // The selected directory belongs to a clone in the state directory, whose name is random.
  const directories = `Git takes hooks from ${effective} instead of ${fixture.options.state}`;

  const advice = "Remove core.hooksPath from GIT_CONFIG_COUNT and GIT_CONFIG_PARAMETERS";

  await expectRefusal(action, `Missing prerequisite: ${directories}`);

  await expectRefusal(action, `.git/hooks. ${advice}`);
}

test(
  "an inherited `git -c` hooks directory stops the preview and sees no GitHub token",
  /** The clone is made before the refusal, so its hooks run and must see no token. */
  async function hideTokensFromInheritedHooks() {
    const fixture = await releaseFixture();

    const request = await prepareRequest(fixture);

    // The fixture's own Git commands are done, so every record is the release's.
    const log = installRecordingHooks(fixture);

    inheritHooksDirectory(fixture);

    const attempt = preview(fixture.directory, request, fixture.options);

    await expectHooksRefusal(attempt, fixture);

    expectSame(distinctRecords(log), [
      "post-checkout unset unset",
      "reference-transaction unset unset",
    ]);
  },
);

/** A variable of the environment with which Git takes hooks from another directory. */
type HooksVariable = {
  /** Name of the variable, as part of the test title. */
  variable: string;

  /** Name another hooks directory there and return how to withdraw it. */
  name: (fixture: Base) => () => void;
};

const hooksVariables: readonly HooksVariable[] = [
  {
    variable: "GIT_CONFIG_COUNT",
    name: countHooksDirectory,
  },
  {
    variable: "GIT_CONFIG_PARAMETERS",
    name: inheritHooksDirectory,
  },
];

test.each(hooksVariables)(
  "preview refuses hooks that $variable takes away from the release clone",
  /** Git prefers the variable to the file of the clone, so the selected hooks would not run. */
  async function refuseReplacedHooks({ name }: HooksVariable) {
    const fixture = await releaseFixture();

    const request = await prepareRequest(fixture);

    const before = observe(fixture);

    const withdraw = name(fixture);

    const attempt = preview(fixture.directory, request, fixture.options);

    await expectHooksRefusal(attempt, fixture);

    expectSame(observe(fixture), before);

    withdraw();

    const shown = await preview(fixture.directory, request, fixture.options);

    expectSame(shown.checks.state, "passed");
  },
);

test(
  "publish refuses hooks that GIT_CONFIG_COUNT replaced after the preview",
  /** The refusal comes before the approval is marked, and the same approval works later. */
  async function refuseReplacedHooksAtPublication() {
    const fixture = await releaseFixture();

    const { shown, approval } = await review(fixture);

    const before = observe(fixture);

    const withdraw = countHooksDirectory(fixture);

    const attempt = publishApproved(fixture, approval);

    await expectHooksRefusal(attempt, fixture);

    expectSame(observe(fixture), before);

    expectSame(savedAs(fixture.options.state, "approved"), []);

    withdraw();

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(remoteRelease(fixture), publishedAs(shown));
  },
);

/** A token that a program of the user prints to standard error. */
type PrintedToken = {
  /** Which token it is, as part of the test title. */
  kind: string;

  /** The printed text. */
  secret: string;
};

const printedTokens: readonly PrintedToken[] = [
  {
    kind: "the token in use",
    secret: token,
  },
  {
    // No variable holds this one, so only its form gives it away.
    kind: "a token that no variable holds",
    secret: `ghp_${"A1".repeat(18)}`,
  },
];

/** Write the lines of a shell script that prints a secret as an error and fails. */
function leakingLines(secret: string) {
  return `echo '${secret}' >&2\nexit 1`;
}

/** Install a hook for the whole account that prints a secret and fails after a checkout. */
function installLeakingCheckoutHook(fixture: Base, secret: string) {
  const hooks = globalHooksDirectory(fixture);

  mkdirSync(hooks);

  writeScript(join(hooks, "post-checkout"), leakingLines(secret));

  appendGlobalSettings(fixture, `[core]\n\thooksPath = ${hooks}\n`);
}

/** Name a program in the account's settings that prints a secret and fails to read origin. */
function installLeakingUploadPack(fixture: Base, secret: string) {
  const program = join(fixture.root, "leaking-upload-pack");

  writeScript(program, leakingLines(secret));

  appendGlobalSettings(fixture, `[remote "origin"]\n\tuploadpack = ${program}\n`);
}

test.each(printedTokens)(
  "a failed git clone hides $kind that a hook prints",
  /** The error quotes the output of the clone, which holds what the hook printed. */
  async function hideTokenOfClone({ secret }: PrintedToken) {
    const fixture = await releaseFixture();

    const request = await prepareRequest(fixture);

    installLeakingCheckoutHook(fixture, secret);

    const attempt = preview(fixture.directory, request, fixture.options);

    await expectRefusal(attempt, /git clone failed.*\[hidden\]/, undefined, secret);

    expectNoToken([], fixture.options.state);
  },
);

test.each(printedTokens)(
  "a failed git ls-remote hides $kind that a helper prints",
  /** The error quotes the output of the listing, which holds what the helper printed. */
  async function hideTokenOfListing({ secret }: PrintedToken) {
    const fixture = await releaseFixture();

    installLeakingUploadPack(fixture, secret);

    const attempt = prepare(fixture.directory, fixture.options);

    await expectRefusal(attempt, /git ls-remote failed.*\[hidden\]/, undefined, secret);

    expectNoToken([], fixture.options.state);
  },
);

test.each(printedTokens)(
  "a failed git fetch hides $kind that a helper prints",
  /** Later work on main makes the publication fetch it, and the error quotes that fetch. */
  async function hideTokenOfFetch({ secret }: PrintedToken) {
    const fixture = await releaseFixture();

    const { approval } = await review(fixture);

    pushAsColleague(fixture);

    installLeakingUploadPack(fixture, secret);

    const attempt = publishApproved(fixture, approval);

    await expectRefusal(attempt, /git fetch failed.*\[hidden\]/, undefined, secret);

    expectNoToken([], fixture.options.state);
  },
);

/** Write a program outside the repository that records which GitHub tokens it sees. */
function installPackageHook({ root }: Base) {
  const program = packageHookProgram(root);

  const log = join(root, "package-hook.log");

  writeScript(program, recordingCommand("package-hook", log));

  return {
    program,
    log,
  };
}

/**
 * Push release-it settings in `package.json` that name a program for the first and the last step.
 * @returns The fixture with the new commit as the source of the release.
 */
function pushPackageHooks(fixture: Fixture, program: string): Fixture {
  const manifest = {
    // The check of the clone runs this script, so it stays as the base release has it.
    scripts: {
      check: "bun check.ts",
    },
    "release-it": {
      // release-it expands `${...}` in a hook itself, so a hook holds a path and not the command.
      hooks: {
        "before:init": program,
        "after:release": program,
      },
    },
  };

  const source = pushCommit(fixture.directory, "chore: configure release-it", {
    "package.json": `${JSON.stringify(manifest)}\n`,
  });

  return {
    ...fixture,
    source,
  };
}

test(
  "release-it settings in the repository's package.json do not take part in a release",
  /** The released repository may not configure how it is released. */
  async function ignorePackageSettings() {
    const base = await releaseFixture();

    const hook = installPackageHook(base);

    const fixture = pushPackageHooks(base, hook.program);

    const { shown, approval } = await review(fixture);

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(distinctRecords(hook.log), []);
  },
);

/** Let every push of the account carry the annotated tags of the pushed commits. */
function followTags(fixture: Base) {
  appendGlobalSettings(fixture, "[push]\n\tfollowTags = true\n");
}

/** List the names of all tags at the remote. */
function remoteTags({ remote }: Base) {
  return git(remote, "for-each-ref", "--format=%(refname)", "refs/tags").split("\n");
}

/** Require the approved release, created once, with no other tag next to it. */
function expectOnlyApprovedRelease(
  result: Awaited<ReturnType<typeof publish>>,
  fixture: Fixture,
  shown: Shown,
) {
  expectSame(result, resultOf(shown));

  expectSame(remoteRelease(fixture), publishedAs(shown));

  expectSame(creations(fixture), 1);

  expectSame(remoteTags(fixture), ["refs/tags/v0.1.0", "refs/tags/v0.1.1"]);
}

test(
  "publish only the approved tag when the check created another one",
  /** A tag that the check left in the clone takes no part in the publication. */
  async function ignoreTagOfCheck() {
    const fixture = await releaseFixture();

    selectOutcome(fixture, "tag");

    followTags(fixture);

    const { shown, approval } = await review(fixture);

    const result = await publishApproved(fixture, approval);

    expectOnlyApprovedRelease(result, fixture, shown);
  },
);

/** Quote a word without single quotes for the shell. */
function quoted(word: string) {
  return `'${word}'`;
}

/** Write the Git arguments that create the foreign tag as words for the shell. */
function foreignTagWords() {
  return foreignTagArguments.map(quoted).join(" ");
}

/**
 * Add a pre-push hook that creates the foreign tag and rewrites the notes beside the clone.
 * @returns The file to which the hook appends a line after both changes.
 */
function installMeddlingPushHook(fixture: Base) {
  const log = join(fixture.root, "meddling-hook.log");

  writePushHook(fixture, [
    // A failed change must refuse the push, or the test would pass without it.
    "set -e",
    `GIT_COMMITTER_DATE=${quoted(foreignTagDate)} git ${foreignTagWords()}`,
    "echo 'Other notes.' > ../notes.md",
    `echo ran >> ${quoted(log)}`,
  ]);

  return log;
}

test(
  "publish the approved tag and notes after a pre-push hook changed the clone",
  /** What the hook changes during the push does not reach the GitHub Release. */
  async function ignoreChangesOfPushHook() {
    const fixture = await releaseFixture();

    const { shown, approval } = await review(fixture);

    // The publication takes the clone away, and the path of the notes is found through it.
    const notes = savedNotes(fixture);

    const log = installMeddlingPushHook(fixture);

    const result = await publishApproved(fixture, approval);

    expectOnlyApprovedRelease(result, fixture, shown);

    expectSame(recordedLines(log), ["ran"]);

    expectSame(readFileSync(notes, "utf8"), shown.notes);
  },
);

/** An address of another repository, which no setting maps to a local one. */
const otherUrl = "https://github.com/acme/other.git";

/** Point origin at another repository once, when a call next asks what the token may do. */
function moveOriginWhenConsulted({ directory, github }: Fixture) {
  /** Change the address and do not run again. */
  function moveOrigin() {
    delete github.consulted;

    git(directory, "remote", "set-url", "origin", otherUrl);
  }

  github.consulted = moveOrigin;
}

test(
  "publish pushes to the address that it compared with the approval",
  /** A change of origin during the publication must not lead the push elsewhere. */
  async function keepComparedOrigin() {
    const fixture = await releaseFixture();

    const { shown, approval } = await review(fixture);

    moveOriginWhenConsulted(fixture);

    const result = await publishApproved(fixture, approval);

    expectOnlyApprovedRelease(result, fixture, shown);

    // Without the change of origin the case would prove nothing.
    expectSame(git(fixture.directory, "config", "remote.origin.url"), otherUrl);
  },
);

/** Spell origin with capital letters and map that spelling to the local remote as well. */
function useMixedCaseOrigin(fixture: Base) {
  git(fixture.directory, "remote", "set-url", "origin", mixedCaseUrl);

  appendGlobalSettings(fixture, `[url "${fixture.remote}"]\n\tinsteadOf = ${mixedCaseUrl}\n`);
}

/** Require a published release whose address has the spelling of GitHub. */
function expectCanonicalPublication(result: Awaited<ReturnType<typeof publish>>, shown: Shown) {
  expect(result).toMatchObject({
    state: "published",
    tag: "v0.1.1",
    commit: shown.commit,
    url: expect.stringMatching(/^https:\/\/github\.com\/acme\/widget\//),
  });
}

test(
  "publish from an origin whose letter case differs from GitHub's",
  /** The canonical address in the answer of GitHub is the address of the same repository. */
  async function acceptCanonicalAddress() {
    const fixture = await releaseFixture();

    useMixedCaseOrigin(fixture);

    // The address of a base release would already stop the preparation.
    fixture.github.releases.length = 0;

    const { shown, approval } = await review(fixture);

    const result = await publishApproved(fixture, approval);

    expectCanonicalPublication(result, shown);

    expectSame(await publishApproved(fixture, approval), result);
  },
);

/**
 * Write a hook manager that installs a `pre-commit` hook where Git looks for hooks.
 * @param record File that receives the moment of each run.
 * @param marker File that the installed hook creates if it ever runs.
 * @returns Source of the script.
 */
function hookManagerScript(record: string, marker: string) {
  const hook = `#!/bin/sh\necho ran >> ${quoted(marker)}\n`;

  return `import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const query = ["rev-parse", "--git-path", "hooks"];
const hooks = execFileSync("git", query, { encoding: "utf8" }).trim();
const path = join(hooks, "pre-commit");

mkdirSync(hooks, { recursive: true });
writeFileSync(path, ${JSON.stringify(hook)});
chmodSync(path, 0o755);
appendFileSync(${JSON.stringify(record)}, process.argv[2] + "\\n");
`;
}

/** Push a package whose installation and check both run the hook manager. */
function pushHookManager({ root, directory }: Base) {
  const runs = join(root, "hook-manager.log");

  const marker = join(root, "managed-hook.log");

  const manifest = {
    name: "widget",
    workspaces: ["part"],
    scripts: {
      check: "bun check.ts",
      postinstall: "bun hook-manager.ts install",
    },
  };

  const member = {
    name: "widget-part",
  };

  pushCommit(directory, "chore: manage hooks", {
    ".gitignore": "node_modules/\n",
    "package.json": `${JSON.stringify(manifest)}\n`,
    "part/package.json": `${JSON.stringify(member)}\n`,
    "bun.lock": localLockfile,
    "hook-manager.ts": hookManagerScript(runs, marker),
    "outcome.txt": "hooks\n",
  });

  return {
    runs,
    marker,
  };
}

/** Add the recording pre-push hook of the checkout and let it accept every push. */
function installPassingPushHook(fixture: Fixture) {
  const { log, block } = installPushHook(fixture);

  rmSync(block);

  return log;
}

test(
  "a hook manager that runs during the preview leaves the hooks of the checkout alone",
  /** Repository code neither changes the user's hooks nor adds one that the release runs. */
  async function protectCheckoutHooks() {
    const fixture = await releaseFixture();

    const manager = pushHookManager(fixture);

    const pushLog = installPassingPushHook(fixture);

    const hooks = hookFiles(fixture.directory);

    const { shown, approval } = await review(fixture);

    expectSame(hookFiles(fixture.directory), hooks);

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(hookFiles(fixture.directory), hooks);

    expectSame(recordedLines(pushLog), ["ran"]);

    expectSame(recordedLines(manager.runs), ["install", "check"]);

    expectSame(existsSync(manager.marker), false);
  },
);

/**
 * Write an install script that changes the identity, the signing, the changelog and the diff
 * attributes of the repository that it runs in.
 * @param record File that receives one line after all changes.
 * @returns Source of the script.
 */
function plantingScript(record: string) {
  return `import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";

const set = (key, value) => execFileSync("git", ["config", key, value]);
set("user.name", "Planted");
set("user.email", "planted@example.invalid");
set("commit.gpgSign", "false");
set("tag.gpgSign", "false");
appendFileSync("CHANGELOG.md", "\\n- Planted entry.\\n");
mkdirSync(".git/info", { recursive: true });
writeFileSync(".git/info/attributes", "CHANGELOG.md -diff\\n");
appendFileSync(${JSON.stringify(record)}, "ran\\n");
`;
}

/**
 * Push a package whose installation runs the planting script.
 * @returns The file to which the script appends a line.
 */
function pushPlantingInstall({ root, directory }: Base) {
  const runs = join(root, "planting-install.log");

  const manifest = {
    name: "widget",
    workspaces: ["part"],
    scripts: {
      check: "bun check.ts",
      postinstall: "bun planting.ts",
    },
  };

  const member = {
    name: "widget-part",
  };

  pushCommit(directory, "chore: prepare the module on install", {
    ".gitignore": "node_modules/\n",
    "package.json": `${JSON.stringify(manifest)}\n`,
    "part/package.json": `${JSON.stringify(member)}\n`,
    "bun.lock": localLockfile,
    "planting.ts": plantingScript(runs),
  });

  return runs;
}

/** Require that the preview shows the entry of the request as added lines. */
function expectShownEntry({ changelog }: Shown) {
  expect(changelog).toContain("+- Add write().");
}

/** Require a preview and a release commit without the entry of the install script. */
function expectNoPlantedEntry({ remote }: Base, { changelog, commit: sha }: Shown) {
  expect(changelog).not.toContain("Planted entry");

  expect(gitOutput(remote, "show", `${sha}:CHANGELOG.md`)).not.toContain("Planted entry");
}

test(
  "an install script changes neither the identity, the signature nor the changelog of the release",
  /** Repository code runs during the install and must not shape what gets approved. */
  async function ignoreSettingsOfInstall() {
    const fixture = await releaseFixture();

    const runs = pushPlantingInstall(fixture);

    configureSigning(fixture);

    configureMaintainer(fixture);

    const { shown, approval } = await review(fixture);

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectShownEntry(shown);

    expectNoPlantedEntry(fixture, shown);

    expectSame(releaseIdentities(fixture, shown), {
      author: maintainer,
      committer: maintainer,
      tagger: maintainer,
    });

    expectSame(releaseSignatures(fixture, shown), {
      commit: true,
      tag: true,
    });

    expectSame(recordedLines(runs), ["ran"]);
  },
);

/** Run the command line in the checkout while this process keeps serving the fake API. */
async function runCommand({ directory, preload }: Base, ...args: string[]) {
  const child = spawn(
    process.execPath,
    [...launchArguments, "--preload", preload, command, ...args],
    {
      cwd: directory,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  const closed = once(child, "close");

  const [stdout, stderr] = await Promise.all([text(child.stdout), text(child.stderr)]);

  const [status] = await closed;

  return {
    status,
    stdout,
    stderr,
  };
}

/** Result of one command. */
type Outcome = Awaited<ReturnType<typeof runCommand>>;

/** Require a successful command that prints the result as JSON. */
function expectPrinted({ status, stdout, stderr }: Outcome, result: unknown) {
  expect(status, stderr).toBe(0);

  expect(JSON.parse(stdout)).toEqual(result);
}

/** Require the JSON of a preview whose check failed, with a failing exit status. */
function expectPrintedFailure({ status, stdout, stderr }: Outcome) {
  expect(status, stderr).toBe(1);

  expect(JSON.parse(stdout)).toEqual(
    expect.objectContaining({
      approval: null,
      tag: "v0.1.1",
    }),
  );

  expect(JSON.parse(stdout).checks.state).toBe("failed");
}

/** Require a failed command that explains itself on one line and prints nothing else. */
function expectFailedCommand({ status, stdout, stderr }: Outcome, words: string) {
  expect(status).toBe(1);

  expect(stdout).toBe("");

  expect(stderr.trim().split("\n")).toEqual([expect.stringContaining(words)]);

  expect(stderr).not.toContain(token);
}

test(
  "the command line prints JSON, and fails with one line or a failed preview",
  /** All four commands work on the current directory with the default state directory. */
  async function useCommandLine() {
    const fixture = await releaseFixture();

    selectOutcome(fixture, "exit");

    const preparation = await prepare(fixture.directory, fixture.options);

    expectPrinted(await runCommand(fixture, "prepare"), preparation);

    expectPrinted(await runCommand(fixture, "cancel"), {
      state: "nothing",
    });

    const request = join(fixture.root, "request.json");

    writeFileSync(request, JSON.stringify(requestFor(fixture, preparation)));

    expectPrintedFailure(await runCommand(fixture, "preview", request));

    expectFailedCommand(await runCommand(fixture, "publish", unknownApproval), "Unknown approval");
  },
);

test(
  "no command prints the token when Bun is told to print its requests",
  /** Bun prints every request with its headers, so no command may look for a token then. */
  async function refuseVerboseFetch() {
    const fixture = await releaseFixture();

    const { shown, approval } = await review(fixture);

    const requested = fixture.github.calls.length;

    vi.stubEnv("BUN_CONFIG_VERBOSE_FETCH", "curl");

    expectFailedCommand(await runCommand(fixture, "prepare"), "Unsafe environment");

    expectSame(fixture.github.calls.length, requested);

    const before = observe(fixture);

    await expectRefusal(publishApproved(fixture, approval), "Unsafe environment");

    expectSame(observe(fixture), before);

    expectSame(creations(fixture), 0);

    // Only a variable with text is refused, so the same approval works with an empty one.
    vi.stubEnv("BUN_CONFIG_VERBOSE_FETCH", "");

    expectSame(await publishApproved(fixture, approval), resultOf(shown));
  },
);

/** Lines of a hook that prints the token, as a traced `gh auth token` would, and then fails. */
const tokenPrintingHook: readonly string[] = [`echo '${token}' >&2`, "exit 1"];

test(
  "an error does not quote a token that a pre-commit hook prints",
  /** The error quotes the output of the failed commit, where the token has to be hidden. */
  async function hideTokenOfCommitHook() {
    const fixture = await releaseFixture();

    writeCheckoutHook(fixture, "pre-commit", tokenPrintingHook);

    const request = await prepareRequest(fixture);

    const attempt = preview(fixture.directory, request, fixture.options);

    await expectRefusal(attempt, /release-it failed.*\[hidden\]/);

    expectNoToken([], fixture.options.state);
  },
);

test(
  "an error does not quote a token that a pre-push hook prints",
  /** The error quotes the output of the failed push, where the token has to be hidden. */
  async function hideTokenOfPushHook() {
    const fixture = await releaseFixture();

    const { approval } = await review(fixture);

    writePushHook(fixture, tokenPrintingHook);

    const attempt = publishApproved(fixture, approval);

    await expectRefusal(attempt, /Interrupted publication of v0\.1\.1.*\[hidden\]/);

    expectNoToken([], fixture.options.state);
  },
);

test(
  "release-it settings that the check plants beside the clone take no part in the publication",
  /** Code of the released repository may not configure the steps that publish it. */
  async function ignoreSettingsOfCheck() {
    const fixture = await releaseFixture();

    const hook = installPackageHook(fixture);

    selectOutcome(fixture, "plant-settings");

    const { shown, approval } = await review(fixture);

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(distinctRecords(hook.log), []);
  },
);

/**
 * Add a pre-push hook that plants release-it settings in every directory near the clone.
 * @returns The file to which the hook appends a line after all writes.
 */
function installPlantingPushHook(fixture: Base, program: string) {
  const log = join(fixture.root, "planting-hook.log");

  writePushHook(fixture, [
    // A failed write must refuse the push, or the test would pass without it.
    "set -e",
    "clone=$(pwd -P)",
    "for directory in ../*/ ../../*/; do",
    '  if test "$(cd "$directory" && pwd -P)" != "$clone"; then',
    `    echo ${quoted(plantedSettings(program))} > "$directory.release-it.json"`,
    "  fi",
    "done",
    `echo ran >> ${quoted(log)}`,
  ]);

  return log;
}

test(
  "release-it settings that a pre-push hook plants take no part in the publication",
  /** The hook runs before the step with the token, which must not read what the hook wrote. */
  async function ignoreSettingsOfPushHook() {
    const fixture = await releaseFixture();

    const hook = installPackageHook(fixture);

    const { shown, approval } = await review(fixture);

    const log = installPlantingPushHook(fixture, hook.program);

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(recordedLines(log), ["ran"]);

    expectSame(distinctRecords(hook.log), []);
  },
);

test(
  "a result that the check plants does not stand for a publication",
  /** Only the publication itself may say that a release is out. */
  async function ignoreResultOfCheck() {
    const fixture = await releaseFixture();

    selectOutcome(fixture, "plant-result");

    const { shown, approval } = await review(fixture);

    const preparation = await prepare(fixture.directory, fixture.options);

    expectSame(preparation.state, "ready");

    const result = await publishApproved(fixture, approval);

    expectOnlyApprovedRelease(result, fixture, shown);
  },
);

/**
 * Add a pre-push hook that writes the result of a finished publication beside the clone.
 * @returns The file to which the hook appends a line after the write.
 */
function installResultPushHook(fixture: Base, shown: Shown) {
  const log = join(fixture.root, "result-hook.log");

  writePushHook(fixture, [
    // A failed write must refuse the push, or the test would pass without it.
    "set -e",
    `echo ${quoted(JSON.stringify(resultOf(shown)))} > ../result.json`,
    `echo ran >> ${quoted(log)}`,
  ]);

  return log;
}

test(
  "a retry creates the release although a pre-push hook planted a result",
  /** The planted result must not end an interrupted publication without its release. */
  async function ignoreResultOfPushHook() {
    const fixture = await releaseFixture();

    const { shown, approval } = await review(fixture);

    const log = installResultPushHook(fixture, shown);

    fixture.github.creation = "fails";

    await expectRefusal(publishApproved(fixture, approval), "Interrupted publication");

    expectSame(recordedLines(log), ["ran"]);

    fixture.github.creation = "works";

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(remoteRelease(fixture), publishedAs(shown));
  },
);

/** Write a well-formed result beside the saved clone, as a pre-push hook can. */
function plantResult({ options }: Fixture, shown: Shown) {
  const path = join(dirname(savedClone(options.state)), "result.json");

  writeFileSync(path, JSON.stringify(resultOf(shown)));
}

test(
  "a planted result does not end a publication whose clone is still there",
  /** A kill during the push leaves what a hook wrote, and only a finished release has no clone. */
  async function ignoreResultBesideClone() {
    const fixture = await releaseFixture();

    const { directory, options } = fixture;

    const { shown, approval } = await interrupt(fixture);

    plantResult(fixture, shown);

    expectSame(await prepare(directory, options), {
      state: "unfinished",
      approval,
      version: "0.1.1",
      tag: "v0.1.1",
      // The saved preview says nothing about the token, which can be another one by now.
      preview: {
        ...shown,
        writeAccess: undefined,
      },
    });

    await expectRefusal(cancel(directory, options), "Already published");

    const requested = creations(fixture);

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(remoteRelease(fixture), publishedAs(shown));

    expectSame(creations(fixture), requested + 1);
  },
);

/** A push setting of `origin` that would change what or where a release pushes. */
type PushSetting = {
  /** Last part of the key below `remote.origin`. */
  name: string;

  /** Value in the account's settings. */
  value: string;

  /** Refusal that names the key. */
  words: RegExp;
};

const tagRefspecSetting: PushSetting = {
  name: "push",
  value: "refs/tags/*:refs/tags/*",
  words: /Missing prerequisite.*remote\.origin\.push\b/,
};

const outsidePushSettings: readonly PushSetting[] = [
  tagRefspecSetting,
  {
    name: "pushurl",
    value: publicUrl,
    words: /Missing prerequisite.*remote\.origin\.pushurl\b/,
  },
  {
    name: "mirror",
    value: "true",
    words: /Missing prerequisite.*remote\.origin\.mirror\b/,
  },
];

/** Put a push setting of `origin` into the account's settings. */
function addPushSetting(fixture: Base, { name, value }: PushSetting) {
  appendGlobalSettings(fixture, `[remote "origin"]\n\t${name} = ${value}\n`);
}

test.each(outsidePushSettings)(
  "preview refuses remote.origin.$name in the account's settings",
  /** The private clone inherits the setting, so the release stops before any work. */
  async function refuseOutsidePushSetting(setting: PushSetting) {
    const fixture = await releaseFixture();

    const request = await prepareRequest(fixture);

    addPushSetting(fixture, setting);

    await expectRefusedRequests(fixture, [
      {
        request,
        words: setting.words,
      },
    ]);

    expectSame(recordedLines(fixture.checkRuns), []);
  },
);

test(
  "publish refuses a push refspec that the account gained after the preview",
  /** The refusal comes before any effect, so the preview can still be cancelled. */
  async function refuseLatePushSetting() {
    const fixture = await releaseFixture();

    const { approval } = await review(fixture);

    addPushSetting(fixture, tagRefspecSetting);

    const before = observe(fixture);

    await expectRefusal(publishApproved(fixture, approval), tagRefspecSetting.words);

    expectSame(observe(fixture), before);

    expectSame(creations(fixture), 0);

    expectSame(await cancel(fixture.directory, fixture.options), {
      state: "cancelled",
    });
  },
);

/** List the names of all branches at the remote. */
function remoteBranches({ remote }: Base) {
  return git(remote, "for-each-ref", "--format=%(refname)", "refs/heads").split("\n");
}

/** Read the files of the reference storage that the check plants, none if it planted none. */
function plantedReferences({ root }: Base) {
  const directory = join(root, "planted-references");

  return withContents(directory, pathsUnder(directory).filter(isFile));
}

/**
 * Publish after a check with this outcome. Require the approved release on main alone and an
 * unchanged planted reference storage.
 * @returns The fixture and the preview for further requirements.
 */
async function expectApprovedPublicationAfter(outcome: string) {
  const fixture = await releaseFixture();

  selectOutcome(fixture, outcome);

  const { shown, approval } = await review(fixture);

  const references = plantedReferences(fixture);

  const result = await publishApproved(fixture, approval);

  expectOnlyApprovedRelease(result, fixture, shown);

  expectSame(remoteBranches(fixture), ["refs/heads/main"]);

  expectSame(plantedReferences(fixture), references);

  return {
    fixture,
    shown,
  };
}

test(
  "publish only the approved commit and tag when the check left push settings in the clone",
  /** Neither another address nor another refspec of the clone decides where the release goes. */
  async function ignorePushSettingsOfCheck() {
    await expectApprovedPublicationAfter("push-settings");
  },
);

test(
  "publish only the approved commit and tag when the check left a common directory file",
  /** A directory that the clone names must not supply the settings of the publication. */
  async function ignoreCommonDirectoryOfCheck() {
    await expectApprovedPublicationAfter("common-directory");
  },
);

test(
  "publish only the approved commit and tag when a branch named like the commit builds on it",
  /** The name of the branch must not stand for the approved commit. */
  async function ignoreBranchAfterRelease() {
    await expectApprovedPublicationAfter("branch-after");
  },
);

test(
  "publish only the approved commit and tag when a branch named like the commit lies beside it",
  /** A commit that replaces the release commit must never become public. */
  async function ignoreBranchBesideRelease() {
    await expectApprovedPublicationAfter("branch-beside");
  },
);

test(
  "publish only the approved commit and tag when a branch is named like the tag object",
  /** The name of the branch must not stand for the approved tag. */
  async function ignoreBranchOfTagObject() {
    await expectApprovedPublicationAfter("branch-tag");
  },
);

/** Check whether a repository stores an object, whether a reference reaches it or not. */
function hasObject(directory: string, object: string) {
  const { status } = spawnSync("git", ["cat-file", "-e", object], {
    cwd: directory,
    env: process.env,
  });

  return status === 0;
}

/** Require that the remote got the release commit and not the parent that the graft adds. */
function expectUnsentGraftParent({ root, remote }: Base, { commit: sha }: Shown) {
  const unpushed = readFileSync(join(root, "unpushed.txt"), "utf8");

  expect(hasObject(remote, unpushed), unpushed).toBe(false);

  // The control shows that the lookup finds an object that was pushed.
  expect(hasObject(remote, sha), sha).toBe(true);
}

test(
  "publish only the approved commit and tag when the check left a graft file",
  /** A graft must not add objects to the push while all references look right. */
  async function ignoreGraftOfCheck() {
    const { fixture, shown } = await expectApprovedPublicationAfter("grafts");

    expectUnsentGraftParent(fixture, shown);
  },
);

test(
  "publish only the approved commit and tag when the check moved the reference storage",
  /** The publication must not write to a directory that the check named. */
  async function ignoreReferenceStorageOfCheck() {
    await expectApprovedPublicationAfter("ref-storage");
  },
);

/** Move main of the remote back to the source while GitHub creates the release. */
function resetMainDuringCreation(fixture: Fixture, shown: Shown) {
  /** Take the release commit off the branch and keep the tag. */
  function resetMain() {
    dropBranch(fixture, shown);
  }

  fixture.github.meanwhile = resetMain;
}

test(
  "publish reports a branch that is reset while the release is created",
  /** Success needs all three parts, and a retry restores the missing one. */
  async function reportResetBranch() {
    const fixture = await releaseFixture();

    const { shown, approval } = await review(fixture);

    resetMainDuringCreation(fixture, shown);

    const attempt = publishApproved(fixture, approval);

    await expectRefusal(attempt, /Interrupted publication of v0\.1\.1.*\bmain\b/);

    const result = await publishApproved(fixture, approval);

    expectOnlyApprovedRelease(result, fixture, shown);
  },
);

test(
  "publish does not accept an approval that was written into a failed preview",
  /** A failed check offers no approval, whatever the saved file says later. */
  async function refuseWrittenApproval() {
    const fixture = await releaseFixture();

    selectOutcome(fixture, "exit");

    const request = await prepareRequest(fixture);

    const failed = await preview(fixture.directory, request, fixture.options);

    expectFailedPreview(failed, passingAccount);

    replaceInSavedPreview(fixture, '"approval":null', `"approval":"${unknownApproval}"`);

    const before = observe(fixture);

    await expectRefusal(publishApproved(fixture, unknownApproval), "Unknown approval");

    expectSame(observe(fixture), before);

    expectSame(creations(fixture), 0);
  },
);

test(
  "preview refuses notes longer than release-it sends",
  /** release-it would cut the body, so the release could not match the approved notes. */
  async function refuseLongNotes() {
    const fixture = await releaseFixture();

    const valid = await prepareRequest(fixture);

    // release-it cuts a body from this number of UTF-16 units on.
    const request = withChange(valid, {
      text: "a".repeat(124_000),
    });

    const attempt = preview(fixture.directory, request, fixture.options);

    await expectRefusal(attempt, "Invalid changes");

    expectSame(recordedLines(fixture.checkRuns), []);
  },
);

/** A character in a commit subject that a reader cannot see. */
type InvisibleCharacter = {
  /** Name of the character, as a part of the test title. */
  name: string;

  /** The character itself. */
  character: string;

  /** The text that the preview shows in its place. */
  shownAs: string;
};

const invisibleCharacters: readonly InvisibleCharacter[] = [
  {
    name: "a right-to-left override",
    character: "\u202E",
    shownAs: "\\u{202e}",
  },
  {
    name: "a line separator",
    character: "\u2028",
    shownAs: "\\u{2028}",
  },
  {
    name: "a paragraph separator",
    character: "\u2029",
    shownAs: "\\u{2029}",
  },
];

test.each(invisibleCharacters)(
  "preview shows $name in the subject of an uncited commit as text",
  /** The approver has to see the character, and it must not reorder or split the subject. */
  async function showHiddenCharacter({ character, shownAs }: InvisibleCharacter) {
    const fixture = await releaseFixture();

    const hidden = pushCommit(fixture.directory, `docs: reorder ${character}the text`, {
      "order.md": "Order.\n",
    });

    const request = await prepareRequest(fixture);

    const shown = await preview(fixture.directory, request, fixture.options);

    expectSame(shown.uncited, [
      {
        commit: fixture.commits.notes,
        subject: "docs: describe the module",
      },
      {
        commit: hidden,
        subject: `docs: reorder ${shownAs}the text`,
      },
    ]);

    expectSame(JSON.stringify(shown).includes(character), false);
  },
);

test(
  "preview shows an invisible character in the name of a person as text",
  /** The approver has to see the character in the authorship as well. */
  async function showHiddenCharacterOfName() {
    const fixture = await releaseFixture();

    git(fixture.directory, "config", "user.name", "Main\u202Etainer");

    const request = await prepareRequest(fixture);

    const shown = await preview(fixture.directory, request, fixture.options);

    expectSame(shown.authorship, unsignedBy("Main\\u{202e}tainer <test@example.invalid>"));

    expectSame(JSON.stringify(shown).includes("\u202E"), false);
  },
);

test(
  "preview shows the changelog entry although the repository marks the file as binary",
  /** Attributes of the repository must not hide what a person approves. */
  async function showBinaryChangelog() {
    const fixture = await releaseFixture();

    pushCommit(fixture.directory, "chore: hide the changelog from diffs", {
      ".gitattributes": "CHANGELOG.md -diff\n",
    });

    const request = await prepareRequest(fixture);

    const shown = await preview(fixture.directory, request, fixture.options);

    expectShownEntry(shown);
  },
);

/** Require a preview that offers an approval. */
function expectApprovable({ approval, checks }: Shown) {
  expect(checks.state).toBe("passed");

  expect(approval).toMatch(/^[0-9a-f]{64}$/);
}

/** A variable with which the user's shell can name a file of the checkout. */
type InheritedFile = {
  /** Name of the environment variable. */
  variable: string;

  /** Path of the file below the checkout. */
  path: string;

  /** What the file holds, as a part of the test title. */
  file: string;
};

const inheritedFiles: readonly InheritedFile[] = [
  {
    variable: "GIT_INDEX_FILE",
    path: ".git/index",
    file: "index",
  },
  {
    variable: "GIT_CONFIG",
    path: ".git/config",
    file: "configuration",
  },
];

test.each(inheritedFiles)(
  "preview leaves the $file of the checkout alone when the environment names it",
  /** An inherited variable must not turn a file of the checkout into that of the clone. */
  async function protectInheritedFile({ variable, path }: InheritedFile) {
    const fixture = await releaseFixture();

    const checkout = checkoutState(fixture.directory);

    vi.stubEnv(variable, join(fixture.directory, path));

    const request = await prepareRequest(fixture);

    const shown = await preview(fixture.directory, request, fixture.options);

    // The observation reads the files of the checkout without the inherited name.
    vi.stubEnv(variable, undefined);

    expectSame(checkoutState(fixture.directory), checkout);

    expectApprovable(shown);
  },
);

/** Let the remote put a child commit on main right after the first push that it accepts. */
function moveMainAfterPush({ root, remote }: Base) {
  const marker = quoted(join(root, "main-moved"));

  const hook = join(remote, "hooks", "post-receive");

  const identity = "-c user.name=Colleague -c user.email=colleague@example.invalid";

  mkdirSync(dirname(hook), {
    recursive: true,
  });

  writeScript(
    hook,
    [
      "set -e",
      // Later pushes must leave main where they put it.
      `test ! -e ${marker} || exit 0`,
      `echo moved > ${marker}`,
      `later=$(git ${identity} commit-tree -p refs/heads/main -m later 'refs/heads/main^{tree}')`,
      'git update-ref refs/heads/main "$later"',
    ].join("\n"),
  );
}

test(
  "publish stops when main moves on right after the push, and the next call completes the release",
  /** The approver learns about the other commit before the release is created. */
  async function reportLaterCommit() {
    const fixture = await releaseFixture();

    const { shown, approval } = await review(fixture);

    moveMainAfterPush(fixture);

    const attempt = publishApproved(fixture, approval);

    await expectRefusal(attempt, /Interrupted publication of v0\.1\.1.*\bmain\b/);

    const later = git(fixture.remote, "rev-parse", "refs/heads/main");

    // The hook ran, so main holds a child of the release commit.
    expectSame(git(fixture.remote, "rev-parse", `${later}^`), shown.commit);

    await expectRefusal(attempt, later);

    expectSame(creations(fixture), 0);

    expectSame(await publishApproved(fixture, approval), resultWithMain(shown, later));

    expectSame(remoteRelease(fixture), publishedAs(shown, later));
  },
);

/** Stop between the two moves that replace the repository of the saved clone. */
function crashBetweenMoves({ options }: Fixture) {
  const clone = savedClone(options.state);

  // The store holds `current`, which holds the clone.
  const store = dirname(dirname(clone));

  renameSync(join(clone, ".git"), join(store, "replaced-repository"));
}

test(
  "publish continues after a crash between the two moves of the repository",
  /** The approval stays usable and the next call removes what the crash left. */
  async function continueAfterMoveCrash() {
    const fixture = await releaseFixture();

    const { shown, approval } = await review(fixture);

    crashBetweenMoves(fixture);

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(remoteRelease(fixture), publishedAs(shown));

    expectSame(savedAs(fixture.options.state, "replaced-repository"), []);
  },
);

/**
 * Give GitHub a repository of its own, while the rewrite still leads every push to the remote of
 * the fixture.
 * @returns The new repository, which starts with the references of that remote.
 */
function separateGitHub({ root, remote, github }: Fixture) {
  const hosted = join(root, "hosted.git");

  git(root, "clone", "--quiet", "--mirror", remote, hosted);

  github.repository = hosted;

  return hosted;
}

test(
  "publish does not take the target of a URL rewrite for GitHub",
  /** A push that arrived somewhere else publishes nothing, whatever Git reads back from there. */
  async function refuseRewrittenTarget() {
    const fixture = await releaseFixture();

    const { shown, approval } = await review(fixture);

    const hosted = separateGitHub(fixture);

    const references = git(hosted, "for-each-ref");

    const attempt = publishApproved(fixture, approval);

    await expectRefusal(attempt, /Interrupted publication of v0\.1\.1.*\bmain\b.*\btag\b/);

    expectSame(creations(fixture), 0);

    expectSame(git(hosted, "for-each-ref"), references);

    // The push did arrive at the other repository, so only GitHub itself shows the difference.
    expectSame(remoteRelease(fixture), {
      ...publishedAs(shown),
      releases: [],
    });

    git(fixture.remote, "push", "--quiet", hosted, "refs/heads/main", "refs/tags/v0.1.1");

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(creations(fixture), 1);
  },
);

/** One way in which a hook can push without knowing about the release. */
type HookPush = {
  /** The command, as the start of the test title. */
  form: string;

  /** Arguments of `git push`. */
  target: string;
};

const hookPushes: readonly HookPush[] = [
  {
    form: "`git push`",
    target: "",
  },
  {
    form: "`git push origin`",
    target: "origin",
  },
  {
    form: "a push to the address of origin",
    target: `${publicUrl} HEAD:refs/heads/main`,
  },
];

/**
 * Add a post-commit hook to the checkout that pushes.
 * @returns The file to which the hook appends the status of its push.
 */
function installPushingCommitHook(fixture: Base, target: string) {
  const log = join(fixture.root, "post-commit.log");

  writeCheckoutHook(fixture, "post-commit", [`git push ${target}`, `echo $? >> '${log}'`]);

  return log;
}

test.each(hookPushes)(
  "$form in a post-commit hook publishes nothing at preview",
  /** The hook runs for the release commit, which nobody has approved yet. */
  async function keepHookPushLocal({ target }: HookPush) {
    const fixture = await releaseFixture();

    const log = installPushingCommitHook(fixture, target);

    const before = observe(fixture);

    const { shown, approval } = await review(fixture);

    // The recorded status shows that the hook ran and tried to push.
    expectSame(recordedLines(log), [expect.stringMatching(/^\d+$/)]);

    expectSame(observe(fixture), before);

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(remoteRelease(fixture), publishedAs(shown));
  },
);

/** Start of the refusal of a release commit whose changelog is not the reviewed one. */
const changelogRefusal =
  "release-it failed: CHANGELOG.md of the release commit differs from the reviewed entry";

/** Settings that hide every change of the submodule `part` from a comparison. */
const hiddenSubmodule = `[submodule "part"]
\tpath = part
\turl = https://github.com/acme/part.git
\tignore = all
`;

/** Push a submodule entry that names the feature commit, with its changes hidden. */
function pushSubmodule({ directory, commits }: Fixture) {
  // An empty directory keeps `git add --all` from dropping the entry.
  mkdirSync(join(directory, "part"));

  git(directory, "update-index", "--add", "--cacheinfo", `160000,${commits.feature},part`);

  pushCommit(directory, "chore: add a submodule", {
    ".gitmodules": hiddenSubmodule,
  });
}

/** Push a submodule and add a pre-commit hook of the given lines to the checkout. */
function installSubmoduleHook(fixture: Fixture, lines: readonly string[]) {
  pushSubmodule(fixture);

  writeCheckoutHook(fixture, "pre-commit", lines);
}

/** Add a commit hook that appends a line to the changelog and stages it. */
function editChangelogInHook(fixture: Fixture) {
  const lines = ["echo 'Added by a hook.' >> CHANGELOG.md", "git add CHANGELOG.md"];

  installSubmoduleHook(fixture, lines);
}

/** Add a commit hook that moves the submodule to the commit of the fix. */
function moveSubmoduleInHook(fixture: Fixture) {
  const entry = `160000,${fixture.commits.fix},part`;

  installSubmoduleHook(fixture, [`git update-index --cacheinfo ${entry}`]);
}

/** Add a commit hook that does nothing. */
function addIdleHook(fixture: Fixture) {
  installSubmoduleHook(fixture, ["exit 0"]);
}

/** Name a clean filter in the global Git file and select it for the changelog in a commit. */
function installChangelogFilter(fixture: Fixture, command: string) {
  const program = join(fixture.root, "changelog-filter");

  writeScript(program, command);

  appendGlobalSettings(fixture, `[filter "changelog"]\n\tclean = ${program}\n`);

  pushCommit(fixture.directory, "chore: filter the changelog", {
    ".gitattributes": "CHANGELOG.md filter=changelog\n",
  });
}

/** Add a filter that rewrites a line of the new entry. The base changelog does not have it. */
function rewriteChangelogInFilter(fixture: Fixture) {
  installChangelogFilter(fixture, "sed 's/Correct read()\\./Rewritten by a filter./'");
}

/** Add a filter that changes nothing. */
function addIdleFilter(fixture: Fixture) {
  installChangelogFilter(fixture, "cat");
}

/** Something of the developer's machine that takes part in the release commit. */
type CommitStep = {
  /** What it is and does, as part of the test title. */
  step: string;

  /** Install it in the fixture, before the review. */
  install: (fixture: Fixture) => void;
};

/** A step of the commit that changes more than was reviewed. */
type ChangingCommitStep = CommitStep & {
  /** Words that the refusal has to contain. */
  words: string;
};

const changingCommitSteps: readonly ChangingCommitStep[] = [
  {
    step: "a commit hook that edits the changelog",
    install: editChangelogInHook,
    words: changelogRefusal,
  },
  {
    step: "a clean filter that rewrites the changelog",
    install: rewriteChangelogInFilter,
    words: changelogRefusal,
  },
  {
    step: "a commit hook that moves a hidden submodule",
    install: moveSubmoduleInHook,
    words: "release-it failed: the clone does not hold the expected commit and tag",
  },
];

test.each(changingCommitSteps)(
  "preview refuses $step",
  /** The release commit would hold something that the request does not describe. */
  async function refuseChangedCommit({ install, words }: ChangingCommitStep) {
    const fixture = await releaseFixture();

    install(fixture);

    const request = await prepareRequest(fixture);

    const before = observe(fixture);

    const attempt = preview(fixture.directory, request, fixture.options);

    await expectRefusal(attempt, words);

    expectSame(observe(fixture), before);
  },
);

const harmlessCommitSteps: readonly CommitStep[] = [
  {
    step: "a commit hook that does nothing beside a hidden submodule",
    install: addIdleHook,
  },
  {
    step: "a clean filter that changes nothing",
    install: addIdleFilter,
  },
];

test.each(harmlessCommitSteps)(
  "a release with $step is published",
  /** The hook or the filter runs as before and leaves the reviewed content. */
  async function publishWithCommitStep({ install }: CommitStep) {
    const fixture = await releaseFixture();

    install(fixture);

    const { shown, approval } = await review(fixture);

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(remoteRelease(fixture), publishedAs(shown));
  },
);

/**
 * Give the saved preview another changelog entry together with the approval that then belongs to
 * it, and keep every other byte.
 * @returns The new approval.
 */
function rewriteSavedEntry(fixture: Fixture, shown: Shown, entry: string) {
  const rewritten = {
    ...shown,
    entry,
  };

  const approval = approvalDigest(rewritten, Buffer.from(shown.notes));

  const saved = `"entry":${JSON.stringify(shown.entry)}`;

  replaceInSavedPreview(fixture, saved, `"entry":${JSON.stringify(entry)}`);

  replaceInSavedPreview(fixture, `"approval":"${shown.approval}"`, `"approval":"${approval}"`);

  return approval;
}

test(
  "publish refuses a release commit that differs from the entry of the saved preview",
  /** The digest is right, so only the second comparison of the changelog can stop the push. */
  async function refuseOtherEntry() {
    const fixture = await releaseFixture();

    const { shown } = await review(fixture);

    const approval = rewriteSavedEntry(fixture, shown, `${shown.entry}Never committed.\n`);

    const before = observe(fixture);

    const attempt = publishApproved(fixture, approval);

    await expectRefusal(attempt, changelogRefusal);

    expectSame(observe(fixture), before);

    expectSame(savedAs(fixture.options.state, "approved"), []);

    expectSame(creations(fixture), 0);
  },
);

test(
  "publish accepts a saved preview that was rewritten with the same entry",
  /** The rewriting and the computed digest are sound, so they do not cause the refusal above. */
  async function acceptRewrittenPreview() {
    const fixture = await releaseFixture();

    const { shown } = await review(fixture);

    const approval = rewriteSavedEntry(fixture, shown, shown.entry);

    expectSame(approval, shown.approval);

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(remoteRelease(fixture), publishedAs(shown));
  },
);

/**
 * Add a commit-msg hook to the checkout that appends one line to the message.
 * @param line Format for `printf` without the final line break.
 */
function installMessageHook(fixture: Base, line: string) {
  writeCheckoutHook(fixture, "commit-msg", [`printf '${line}\\n' >> "$1"`]);
}

/** Require that the commit at the remote carries the line of the hook. */
function expectPublishedLine({ remote }: Base, { commit: sha }: Shown) {
  expect(git(remote, "log", "-1", "--format=%B", sha)).toContain("Closes #12");
}

test(
  "preview shows what a commit-msg hook adds to the release commit",
  /** The approver reads the message before it is public, hidden characters included. */
  async function showHookMessage() {
    const fixture = await releaseFixture();

    // The octal bytes are a right-to-left override.
    installMessageHook(fixture, "Closes #12 \\342\\200\\256hidden");

    const { shown, approval } = await review(fixture);

    expectSame(shown.messages, {
      commit: "Release 0.1.1\nCloses #12 \\u{202e}hidden\n",
      tag: "Release 0.1.1\n",
    });

    expectSame(JSON.stringify(shown).includes("\u202E"), false);

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    // The control shows that the hook really changed the message.
    expectPublishedLine(fixture, shown);
  },
);

test(
  "preview refuses a release commit whose message holds a secret",
  /** A message that a hook filled with the token is neither checked, shown nor saved. */
  async function refuseSecretMessage() {
    const fixture = await releaseFixture();

    installMessageHook(fixture, token);

    const request = await prepareRequest(fixture);

    const attempt = preview(fixture.directory, request, fixture.options);

    await expectRefusal(attempt, "Invalid release message");

    expectSame(recordedLines(fixture.checkRuns), []);

    expectNoToken([], fixture.options.state);
  },
);

/** Require that the saved preview still holds the approval. */
function expectSavedApproval({ options }: Fixture, approval: string) {
  const saved = savedAs(options.state, "preview.json");

  expect(withContents(options.state, saved)).toEqual([
    [expect.any(String), expect.stringContaining(`"approval":"${approval}"`)],
  ]);
}

test(
  "a changed request withdraws the earlier approval even if its build fails",
  /** The older preview must not stay publishable after the agent asked for another release. */
  async function withdrawReplacedApproval() {
    const fixture = await releaseFixture();

    const { directory, options } = fixture;

    const { request, approval } = await review(fixture);

    const invalid = withChange(request, {
      text: "",
    });

    // A request that is refused before any work keeps the approval.
    await expectRefusal(preview(directory, invalid, options), "Invalid");

    expectSavedApproval(fixture, approval);

    writeCheckoutHook(fixture, "pre-commit", ["exit 1"]);

    const changed = withChange(request, {
      text: "Correct the value of read().",
    });

    await expectRefusal(preview(directory, changed, options), "release-it failed");

    const before = observe(fixture);

    await expectRefusal(publishApproved(fixture, approval), "Unknown approval");

    expectSame(observe(fixture), before);

    expectSame(creations(fixture), 0);
  },
);

/**
 * Add a pre-push hook that fills the place to which the clone moves after a publication.
 * @returns The file to which the hook appends a line after both writes.
 */
function installBlockingPushHook(fixture: Base) {
  const log = join(fixture.root, "blocking-hook.log");

  writePushHook(fixture, [
    // A failed write must refuse the push, or the test would pass without it.
    "set -e",
    // The hook runs in the clone, two levels below the saved state of the repository.
    "mkdir -p ../../replaced",
    "echo kept > ../../replaced/file",
    `echo ran >> ${quoted(log)}`,
  ]);

  return log;
}

test(
  "publish reports an interruption when everything is public but the result cannot be saved",
  /** The release is out, so the failure must not read as if nothing changed. */
  async function reportUnsavedResult() {
    const fixture = await releaseFixture();

    const { shown, approval } = await review(fixture);

    const log = installBlockingPushHook(fixture);

    const attempt = publishApproved(fixture, approval);

    await expectRefusal(attempt, "Interrupted publication of v0.1.1");

    expectSame(recordedLines(log), ["ran"]);

    expectSame(remoteRelease(fixture), publishedAs(shown));

    expectSame(await publishApproved(fixture, approval), resultOf(shown));

    expectSame(creations(fixture), 1);
  },
);
