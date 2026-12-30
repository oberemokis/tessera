import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { hasNodeCode } from "../node-error.ts";
import { fixture } from "./delivery-fixture.ts";

/** Create a temporary directory and return its canonical path. */
function temporaryDirectory(prefix: string) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** Remove a temporary directory with everything in it. */
function removeDirectory(path: string) {
  rmSync(path, {
    recursive: true,
    force: true,
  });
}

/** Keep the settings and repository selectors of this machine away from Git. */
function isolatedEnvironment() {
  return {
    PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    // A status command would otherwise rewrite the index that a test compares.
    GIT_OPTIONAL_LOCKS: "0",
    LC_ALL: "C",
  };
}

/** Adjust one Git command. */
type GitOptions = {
  /** Supply variables in addition to the isolated ones. */
  readonly variables?: Readonly<Record<string, string>>;

  /** Supply the standard input. It is empty by default. */
  readonly input?: string;
};

/** Run Git and return its untrimmed output. A failed command throws. */
function runGit(cwd: string, args: readonly string[], options: GitOptions = {}) {
  const { variables = {}, input = "" } = options;

  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...isolatedEnvironment(),
      ...variables,
    },
    input,
  });
}

/** Copy a commit and its history between two repositories without a ref, a hook or a server. */
function copyObjects(checkout: string, revision: string, repository: string) {
  const pack = execFileSync(
    "git",
    ["--no-replace-objects", "pack-objects", "--revs", "--stdout", "-q"],
    {
      cwd: checkout,
      env: isolatedEnvironment(),
      input: `${revision}\n`,
    },
  );

  execFileSync("git", ["unpack-objects", "-q"], {
    cwd: repository,
    env: isolatedEnvironment(),
    input: pack,
  });
}

/** Name the file in a bare repository that lists its protected refs, one on each line. */
const protectedRefs = "protected-refs";

/** Refuse an update of a listed ref. Git runs the hook inside the bare repository. */
const updateHook = `#!/bin/sh
if grep -qxF -- "$1" ${protectedRefs}; then
  echo "This ref is protected." >&2
  exit 1
fi
`;

/** Manage the bare repositories below one directory on the disk, without the server. */
function bareRepositories(root: string) {
  /** Locate the bare repository of a path such as acme/widgets. */
  function locate(path: string) {
    return join(root, `${path}.git`);
  }

  /** Create an empty repository that accepts a push over HTTP. */
  function create(path: string) {
    const repository = locate(path);

    mkdirSync(repository, {
      recursive: true,
    });

    runGit(repository, ["init", "-q", "--bare", "--template=", "-b", "main"]);

    runGit(repository, ["config", "http.receivepack", "true"]);

    // Automatic maintenance could outlive the server.
    runGit(repository, ["config", "receive.autogc", "false"]);
  }

  /** Map the full name of each ref to its object ID. */
  function refs(path: string): ReadonlyMap<string, string> {
    const output = runGit(locate(path), ["for-each-ref", "--format=%(refname) %(objectname)"]);

    const found = new Map<string, string>();

    for (const line of output.split("\n").slice(0, -1)) {
      // A ref name contains no space.
      const [name = "", id = ""] = line.split(" ");

      found.set(name, id);
    }

    return found;
  }

  /** Return the object ID of a ref, or null if the ref does not exist. */
  function tip(path: string, ref: string) {
    return refs(path).get(ref) ?? null;
  }

  /** Set a ref to an object that the repository holds, or delete it. No hook can refuse this. */
  function move(
    path: string,
    ref: string,
    revision:
      /** Set the ref to this object. */
      | string
      /** Delete the ref. */
      | null,
  ) {
    const change = revision === null ? ["-d", ref] : [ref, revision];

    runGit(locate(path), ["update-ref", ...change]);
  }

  /** Copy a commit of a local checkout with its history, and point a ref at it. */
  function seed(path: string, checkout: string, revision: string, ref: string) {
    copyObjects(checkout, revision, locate(path));

    move(path, ref, revision);
  }

  /** Refuse every later push to a ref, as a protected branch does. Other refs stay open. */
  function protect(path: string, ref: string) {
    const repository = locate(path);

    const hooks = join(repository, "hooks");

    mkdirSync(hooks, {
      recursive: true,
    });

    appendFileSync(join(repository, protectedRefs), `${ref}\n`);

    writeFileSync(join(hooks, "update"), updateHook, {
      mode: 0o755,
    });
  }

  return {
    create,
    refs,
    tip,
    move,
    seed,
    protect,
  };
}

/** Describe one received request. The credential itself is never kept. */
export type ServerRequest = {
  /** Receive the HTTP method. */
  readonly method: string;

  /** Receive the path with its query, as the client sent it. */
  readonly path: string;

  /** Say whether the request carried the credential that the server accepts. */
  readonly authorized: boolean;
};

/** Select the answer to a push that reached Git. The update is applied in each of these modes. */
type AppliedMode =
  /** Send the complete answer of Git. */
  | "answer"
  /** Close the connection without an answer. */
  | "lose"
  /** Send status 200 without a body. */
  | "empty"
  /** Send the first half of the body, then close the connection. */
  | "tear"
  /** Send status 200 and the length of a first packet, then keep the connection open. */
  | "hang"
  /** Send status 500. */
  | "fail";

/** Select how the server answers. Only "answer" and "redirect" concern more than the push. */
export type ServerMode =
  /** The update is applied before the answer. */
  | AppliedMode
  /** Apply the update, then report the chosen status line instead of the one from Git. */
  | "report"
  /** Refuse the push with status 403 and apply nothing. */
  | "forbid"
  /** Redirect every request to another address and apply nothing. */
  | "redirect";

/** Hold the present mode of a server. */
type ServerSetting = {
  /** Select how requests are answered. */
  readonly mode: ServerMode;

  /** Supply the address that a redirect names, or the status line of a report. */
  readonly detail: string;
};

/** Run something between the moment a client read the refs and its push. */
type PushStep = () =>
  /** The step ends at once. */
  | void
  /** The push waits until the step ends. */
  | Promise<void>;

/** Hold one complete answer of Git. */
type BackendReply = {
  /** Supply the HTTP status. */
  readonly status: number;

  /** Supply the headers by their lowercase names. */
  readonly headers: Readonly<Record<string, string>>;

  /** Supply the body. */
  readonly body: Buffer;
};

/** Send, damage or withhold one answer of Git. */
type SendReply = (
  response: ServerResponse,
  reply: BackendReply,
) =>
  /** The answer needs no further step. */
  | void
  /** The answer ends in a later step. */
  | Promise<void>;

/** Send the complete answer of Git. */
function sendReply(response: ServerResponse, { status, headers, body }: BackendReply) {
  response.writeHead(status, headers);

  response.end(body);
}

/** Close the connection without an answer. */
function loseReply(response: ServerResponse) {
  response.destroy();
}

/** Send the status and the headers without the body. */
function sendEmptyReply(response: ServerResponse, { status, headers }: BackendReply) {
  response.writeHead(status, headers);

  response.end();
}

/** Write bytes and wait until they left this process, so that a close cannot discard them. */
function writeCompletely(response: ServerResponse, bytes: Buffer) {
  return new Promise<void>(
    /** Continue after the write, even if the client is gone. */
    function write(resolve) {
      /** Ignore an error, because the connection ends next in any case. */
      function finish() {
        resolve();
      }

      response.write(bytes, finish);
    },
  );
}

/** Send the first half of the body, then close the connection. */
async function tearReply(response: ServerResponse, { status, headers, body }: BackendReply) {
  response.writeHead(status, headers);

  await writeCompletely(response, body.subarray(0, Math.floor(body.length / 2)));

  response.destroy();
}

/** Announce a first packet, never send it, and keep the connection open. */
function holdReply(response: ServerResponse, { status, headers }: BackendReply) {
  response.writeHead(status, headers);

  response.write("0032");
}

/** End a request with a status alone. */
function sendStatus(response: ServerResponse, status: number) {
  response.writeHead(status);

  response.end();
}

/** Report a fault of the server after the update. */
function failReply(response: ServerResponse) {
  sendStatus(response, 500);
}

/** Frame bytes as one packet, which starts with its own length in four hexadecimal digits. */
function framePacket(content: string) {
  const length = Buffer.byteLength(content) + 4;

  return length.toString(16).padStart(4, "0") + content;
}

/** Mark the end of a list of packets. */
const endOfPackets = "0000";

/** Answer in the form of Git with one chosen status line, such as "ng refs/heads/main reason". */
function reportStatus(response: ServerResponse, { status, headers }: BackendReply, line: string) {
  const report = framePacket("unpack ok\n") + framePacket(`${line}\n`) + endOfPackets;

  // The first byte selects the channel that carries the report.
  const body = framePacket(`\u0001${report}`) + endOfPackets;

  response.writeHead(status, headers);

  response.end(body);
}

/** Map each mode that applies the update to its answer. */
const appliedReplies: Readonly<Record<AppliedMode, SendReply>> = {
  answer: sendReply,
  lose: loseReply,
  empty: sendEmptyReply,
  tear: tearReply,
  hang: holdReply,
  fail: failReply,
};

/** Send the client to another address. */
function sendRedirect(response: ServerResponse, address: string) {
  response.writeHead(302, {
    location: address,
  });

  response.end();
}

/** Ask for a credential, as a host does for a missing and for a wrong one. */
function requestCredential(response: ServerResponse) {
  response.writeHead(401, {
    "www-authenticate": 'Basic realm="fixture"',
  });

  response.end();
}

/** Read the header lines of a CGI answer by their lowercase names. */
function readHeaders(text: string) {
  const headers = new Map<string, string>();

  for (const line of text.split("\r\n")) {
    const [name = "", ...value] = line.split(": ");

    headers.set(name.toLowerCase(), value.join(": "));
  }

  return headers;
}

/** Split the CGI answer of Git into the parts of an HTTP answer. */
function parseReply(output: Buffer): BackendReply {
  const end = output.indexOf("\r\n\r\n");

  // Git ended before it answered, which a web server reports as a fault of its own.
  if (end < 0) {
    return {
      status: 500,
      headers: {},
      body: Buffer.alloc(0),
    };
  }

  const headers = readHeaders(output.subarray(0, end).toString("latin1"));

  const status = Number.parseInt(headers.get("status") ?? "200", 10);

  // The status is a line of its own in HTTP.
  headers.delete("status");

  return {
    status,
    headers: Object.fromEntries(headers),
    body: output.subarray(end + 4),
  };
}

/** Translate a request into the variables that `git http-backend` reads. */
function backendVariables(repositories: string, request: IncomingMessage) {
  const { pathname, search } = new URL(request.url ?? "/", "http://127.0.0.1");

  return {
    GIT_PROJECT_ROOT: repositories,
    GIT_HTTP_EXPORT_ALL: "1",
    // Git expects a decoded path, as a web server supplies it.
    PATH_INFO: decodeURIComponent(pathname),
    QUERY_STRING: search.slice(1),
    REQUEST_METHOD: request.method ?? "",
    CONTENT_TYPE: request.headers["content-type"] ?? "",
    HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
    GIT_PROTOCOL: String(request.headers["git-protocol"] ?? ""),
    REMOTE_USER: "fixture",
  };
}

/** Start Git for one request as the leader of a process group, because it starts more processes. */
function startBackend(repositories: string, request: IncomingMessage) {
  return spawn("git", ["http-backend"], {
    detached: true,
    stdio: ["pipe", "pipe", "ignore"],
    env: {
      ...isolatedEnvironment(),
      ...backendVariables(repositories, request),
    },
  });
}

/** Detect a group without a live process. macOS denies the signal while a process is unreaped. */
function isEndedGroup(error: unknown) {
  return hasNodeCode(error, "ESRCH") || hasNodeCode(error, "EPERM");
}

/** Kill a process together with every process that it started. */
function killGroup({ pid }: ChildProcess) {
  // A process that never started has no ID.
  if (pid === undefined) {
    return;
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (!isEndedGroup(error)) {
      throw error;
    }
  }
}

/** Ignore a pipe that Git closes before it read the whole request. */
function ignoreClosedPipe() {}

/** Run Git for each request, and end every process that is left when the server closes. */
function gitBackends(repositories: string) {
  const running = new Map<ChildProcess, Promise<unknown>>();

  let ended = false;

  /** Hand one request to Git and return its answer. After the end nothing is started. */
  async function run(request: IncomingMessage, body: Buffer) {
    if (ended) {
      return Buffer.alloc(0);
    }

    const child = startBackend(repositories, request);

    const closed = once(child, "close");

    running.set(child, closed);

    child.stdin.on("error", ignoreClosedPipe);

    child.stdin.end(body);

    try {
      const [output] = await Promise.all([buffer(child.stdout), closed]);

      return output;
    } finally {
      running.delete(child);
    }
  }

  /** Kill what still runs and wait for its end. */
  async function end() {
    ended = true;

    const closing = [...running.values()];

    for (const child of running.keys()) {
      killGroup(child);
    }

    await Promise.allSettled(closing);
  }

  return {
    run,
    end,
  };
}

/** Collect the body of a request, or return nothing if the client gives up first. */
async function readBody(request: IncomingMessage) {
  try {
    return await buffer(request);
  } catch {
    return undefined;
  }
}

/** Detect the request that carries an update. */
function isPush({ method, path }: ServerRequest) {
  return method === "POST" && path.endsWith("/git-receive-pack");
}

/** Detect the request with which a client asks for the refs that it could fetch. */
function isListing({ method, path }: ServerRequest) {
  return method === "GET" && path.endsWith("/info/refs?service=git-upload-pack");
}

/** Hold requests until enough of them wait at the same time. */
function meetingPoint() {
  const met = Promise.withResolvers<void>();

  let missing = 0;

  /** Hold every later request until this many have arrived. The ones after them pass at once. */
  function expect(count: number) {
    missing = count;
  }

  /** Wait for the other requests. Without an expected number, nothing waits. */
  async function join() {
    if (missing === 0) {
      return;
    }

    missing -= 1;

    if (missing === 0) {
      met.resolve();
    }

    await met.promise;
  }

  return {
    expect,
    join,
  };
}

/** Read the port of a listening server. */
function listeningPort(server: Server) {
  const address = server.address();

  const port = typeof address === "object" ? address?.port : undefined;

  if (port === undefined) {
    throw new Error("The Git server fixture has no TCP port");
  }

  return port;
}

/**
 * Supply the token that every server of this fixture accepts. It is synthetic.
 * All servers share it, so a credential that follows a redirect to another server is visible there.
 */
const syntheticToken = "synthetic-publication-token";

/** Build the only header value that the server accepts. */
function acceptedCredential(token: string) {
  return "Basic " + Buffer.from(`x-access-token:${token}`).toString("base64");
}

/** Name a loopback address without a listener. */
const closedAddress = "http://127.0.0.1:1/";

/** Keep what a test selects for the next requests. */
function serverControls() {
  let setting: ServerSetting = {
    mode: "answer",
    detail: closedAddress,
  };

  const steps: PushStep[] = [];

  const listings = meetingPoint();

  /** Answer the next requests in this mode. Only a redirect and a report use the detail. */
  function control(mode: ServerMode, detail = closedAddress) {
    setting = {
      mode,
      detail,
    };
  }

  /** Read the present mode. */
  function current() {
    return setting;
  }

  /**
   * Run a step once, right before the next push reaches Git. The client has read the refs by then.
   * The step may also select another mode, which already applies to that push.
   */
  function beforePush(step: PushStep) {
    steps.push(step);
  }

  /** Run the step that waits for this push, if there is one. */
  async function runStep() {
    const step = steps.shift();

    await step?.();
  }

  return {
    control,
    current,
    beforePush,
    runStep,
    holdListings: listings.expect,
    joinListings: listings.join,
  };
}

/** Answer requests through Git, with the faults that a test selects. */
function requestHandler(
  backends: ReturnType<typeof gitBackends>,
  controls: ReturnType<typeof serverControls>,
) {
  const received: ServerRequest[] = [];

  const failures: unknown[] = [];

  const credential = acceptedCredential(syntheticToken);

  /** Describe a request without its headers. */
  function describe(request: IncomingMessage): ServerRequest {
    return {
      method: request.method ?? "",
      path: request.url ?? "/",
      authorized: request.headers.authorization === credential,
    };
  }

  /** Run the waiting step, then apply the push and answer it in the present mode. */
  async function answerPush(request: IncomingMessage, response: ServerResponse, body: Buffer) {
    await controls.runStep();

    // The step can select another mode, so read it only now.
    const { mode, detail } = controls.current();

    if (mode === "forbid") {
      sendStatus(response, 403);

      return;
    }

    if (mode === "redirect") {
      sendRedirect(response, detail);

      return;
    }

    const reply = parseReply(await backends.run(request, body));

    if (mode === "report") {
      reportStatus(response, reply, detail);

      return;
    }

    await appliedReplies[mode](response, reply);
  }

  /** Record a request, check its credential and answer it. */
  async function answer(request: IncomingMessage, response: ServerResponse) {
    const description = describe(request);

    received.push(description);

    const { mode, detail } = controls.current();

    if (mode === "redirect") {
      sendRedirect(response, detail);

      return;
    }

    if (!description.authorized) {
      requestCredential(response);

      return;
    }

    if (isListing(description)) {
      await controls.joinListings();
    }

    const body = await readBody(request);

    // A client that gave up receives no answer, and Git never sees its request.
    if (!body) {
      return;
    }

    if (isPush(description)) {
      await answerPush(request, response, body);

      return;
    }

    const output = await backends.run(request, body);

    sendReply(response, parseReply(output));
  }

  /** Answer a request, and keep a fault of the fixture or of a step for the end. */
  async function receive(request: IncomingMessage, response: ServerResponse) {
    try {
      await answer(request, response);
    } catch (error) {
      failures.push(error);

      // The client would otherwise wait for an answer that never comes.
      response.destroy();
    }
  }

  /** List the received requests in order. */
  function requests(): readonly ServerRequest[] {
    return [...received];
  }

  /** Count the requests that carried an update, whatever their answer was. */
  function pushes() {
    return received.filter(isPush).length;
  }

  /** Report the faults that no request could report. */
  function throwFailures() {
    if (failures.length > 0) {
      throw new AggregateError(failures, "The Git server fixture failed");
    }
  }

  return {
    receive,
    requests,
    pushes,
    throwFailures,
  };
}

/**
 * Start a real Git remote on the loopback with repositories in a temporary directory.
 * It accepts one synthetic credential. Repositories are read and changed on the disk, so a check
 * needs no request. `close` ends every process and rejects if a step or the fixture failed.
 */
export async function gitServer() {
  const root = temporaryDirectory("publication-server-");

  const repositories = bareRepositories(root);

  const backends = gitBackends(root);

  const controls = serverControls();

  const handler = requestHandler(backends, controls);

  /** Start the answer without handing its promise to Node. It never rejects. */
  function dispatch(request: IncomingMessage, response: ServerResponse) {
    void handler.receive(request, response);
  }

  const server = createServer(dispatch);

  server.listen(0, "127.0.0.1");

  await once(server, "listening");

  /** End the server with its connections and processes, then remove the repositories. */
  async function close() {
    const closed = once(server, "close");

    server.close();

    server.closeAllConnections();

    await Promise.all([closed, backends.end()]);

    removeDirectory(root);

    handler.throwFailures();
  }

  return {
    ...repositories,

    /** Supply the address of the server without a slash at the end. */
    origin: `http://127.0.0.1:${listeningPort(server)}`,

    /** Supply the only token that the server accepts. */
    token: syntheticToken,

    requests: handler.requests,
    pushes: handler.pushes,
    control: controls.control,
    beforePush: controls.beforePush,

    /** Hold the lists of refs for a fetch until this many clients have asked for one. */
    holdListings: controls.holdListings,

    close,
  };
}

/** Map paths to their new contents. */
type CommittedFiles = Readonly<
  Record<
    string,
    /** The commit contains this text at the path. */
    | string
    /** The commit does not contain the path. */
    | null
  >
>;

/** Change one path of a private index. The checkout and its own index stay as they are. */
function stageFile(
  root: string,
  variables: Readonly<Record<string, string>>,
  path: string,
  content: CommittedFiles[string],
) {
  if (content === null) {
    runGit(root, ["update-index", "--force-remove", "--", path], {
      variables,
    });

    return;
  }

  const blob = runGit(root, ["hash-object", "-w", "--stdin"], {
    input: content,
  }).trim();

  runGit(root, ["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`], {
    variables,
  });
}

/** Write a tree with the files of a base commit and the given changes, and return its ID. */
function writeTree(root: string, base: string, files: CommittedFiles) {
  const temporary = temporaryDirectory("publication-index-");

  const variables = {
    GIT_INDEX_FILE: join(temporary, "index"),
  };

  try {
    runGit(root, ["read-tree", base], {
      variables,
    });

    for (const [path, content] of Object.entries(files)) {
      stageFile(root, variables, path, content);
    }

    return runGit(root, ["write-tree"], {
      variables,
    }).trim();
  } finally {
    removeDirectory(temporary);
  }
}

/**
 * Extend the delivery fixture for a publication. Its staged, unstaged and untracked edits stay, so
 * a test can prove that they survive.
 * @param root Empty temporary directory that the caller owns and removes.
 * @returns The delivery fixture with helpers that leave the checkout and its index as they are.
 */
export async function publicationProject(root: string) {
  const delivery = await fixture(root);

  /** Add a Git remote with one fetch URL. Without a push URL, Git pushes to the fetch URL. */
  function addRemote(name: string, fetchUrl: string, pushUrls: readonly string[]) {
    runGit(root, ["remote", "add", name, fetchUrl]);

    for (const url of pushUrls) {
      runGit(root, ["remote", "set-url", "--add", "--push", name, url]);
    }
  }

  /** Send every later push through a Git remote to this address. The fetch URL stays. */
  function movePushUrl(name: string, url: string) {
    runGit(root, ["remote", "set-url", "--push", name, url]);
  }

  /**
   * Commit files on top of a base without a ref, and return the commit ID. The commit keeps the
   * other files of the base. A null content removes the path.
   */
  function commitOn(base: string, files: CommittedFiles) {
    const tree = writeTree(root, base, files);

    return runGit(root, ["commit-tree", tree, "-p", base, "-m", "Synthetic change"]).trim();
  }

  /** Describe the checkout as text that changes with any edit, ref, index entry or setting. */
  function snapshot() {
    return JSON.stringify([
      runGit(root, ["status", "--porcelain=v2", "-z", "--untracked-files=all"]),
      runGit(root, ["ls-files", "--stage", "-z"]),
      runGit(root, ["for-each-ref", "--format=%(refname) %(objectname) %(symref)"]),
      readFileSync(join(root, ".git/HEAD"), "utf8"),
      readFileSync(join(root, ".git/config"), "utf8"),
      readFileSync(join(root, "source"), "utf8"),
      readFileSync(join(root, "notes"), "utf8"),
    ]);
  }

  return {
    ...delivery,
    addRemote,
    movePushUrl,
    commitOn,
    snapshot,
  };
}
