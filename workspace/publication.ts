import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { Data, Effect, Redacted, Result, type Scope } from "effect";
import { isLoopbackAddress } from "../core/repository.ts";
import { hasNodeCode } from "../node-error.ts";
import type { RefUpdate } from "../policies/branch-publication.ts";
import type { Project } from "./allocation.ts";
import { git, verifyCheckout } from "./git-root.ts";

/** Receive a private bare repository. It holds only the commits that were copied into it. */
export type Staging = {
  /** Supply the temporary directory that holds the repository and an empty home. */
  readonly directory: string;
};

/** Supply the only address and the only credential that a network command may use. */
export type PushAccess = {
  /** Supply the address of the destination from the configuration. */
  readonly address: string;

  /** Supply the token of the installation. It never becomes an argument of a process. */
  readonly token: Redacted.Redacted<string>;
};

/** Report which step failed, without any output of Git, which can quote an address or a path. */
export class PublicationFailure extends Data.TaggedError("PublicationFailure")<{
  /** Receive the step that failed. */
  readonly step:
    /** The push addresses of the Git remote could not be read. */
    | "remote"
    /** The private repository could not be prepared. */
    | "staging"
    /** The commits of the project could not be named, copied or verified. */
    | "copy"
    /** The branches of the destination could not be read. */
    | "read"
    /** The push could not be tried without an update. */
    | "probe"
    /** The push could not be started or did not end in time. */
    | "push";
}> {}

/**
 * Receive what Git reported about one push. Git prints words of the host as `[rejected]` and `=`,
 * so "present", "stale" and "rejected" prove nothing about the branch.
 */
export type PushAnswer =
  /** The host moved the branch for this push. */
  | "updated"
  /** Git reported a branch that already was at the commit. This push can have moved it. */
  | "present"
  /** Git reported a branch without the expected value. This push can have moved it. */
  | "stale"
  /** Git reported a refusal by the host. An earlier copy of the push can have moved the branch. */
  | "rejected"
  /** The output proves nothing, so the branch may have moved. */
  | "unknown";

/** Report a failed step without its cause, which could quote an address, a path or a token. */
function publicationFailure(step: PublicationFailure["step"]) {
  return new PublicationFailure({
    step,
  });
}

/** Match a remote name that Git can read neither as an option nor as a path. */
const remotePattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

/** Ask Git for the push addresses of a remote. An unknown remote has none. */
async function configuredAddresses(root: string, remote: string) {
  try {
    const output = await git(root, "remote", "get-url", "--push", "--all", remote);

    // Git ends every line with a break, so the last part is empty.
    return output.split("\n").slice(0, -1);
  } catch (error) {
    // Git reserves this exit code for a remote that the project does not have.
    if (hasNodeCode(error, 2)) {
      return [];
    }

    throw error;
  }
}

/**
 * List every address that Git would push to for a remote of the project.
 * @param project Registered checkout. It is only read.
 * @param remote Name of the Git remote.
 * @returns The addresses after the rewrites of the project's settings. An unknown remote has none.
 */
export function remoteAddresses(
  project: Project,
  remote: string,
): Effect.Effect<readonly string[], PublicationFailure> {
  /** Report the step alone. */
  function remoteFailure() {
    return publicationFailure("remote");
  }

  /** Read the addresses from the checkout that was registered. */
  async function readAddresses() {
    await verifyCheckout(project, project.root);

    const addresses = await configuredAddresses(project.root, remote);

    // Git prints the name of a remote that has no address, and a push would treat it as a path.
    if (addresses.includes(remote)) {
      throw Error("Remote without an address");
    }

    return addresses;
  }

  if (!remotePattern.test(remote)) {
    return Effect.fail(remoteFailure());
  }

  return Effect.tryPromise({
    try: readAddresses,
    catch: remoteFailure,
  });
}

/** Locate the bare repository of a staging directory. */
export function stagingRepository(directory: string) {
  return join(directory, "repo.git");
}

/** Locate the empty home of a staging directory. */
function stagingHome(directory: string) {
  return join(directory, "home");
}

/** Read the format in which the project names its objects. */
async function readObjectFormat(root: string) {
  const output = await git(root, "rev-parse", "--show-object-format");

  return output.trimEnd();
}

/** Create an empty bare repository and an empty home. */
async function createStaging(root: string, directory: string) {
  const format = await readObjectFormat(root);

  // Git cannot copy objects into a repository of another format.
  await git(
    directory,
    "init",
    "-q",
    "--bare",
    "--template=",
    `--object-format=${format}`,
    stagingRepository(directory),
  );

  await mkdir(stagingHome(directory));
}

/** Report that the private repository could not be prepared. */
function stagingFailure() {
  return publicationFailure("staging");
}

/** Create a temporary directory that only the present account can open. */
function makeDirectory() {
  return mkdtemp(join(tmpdir(), "tessera-publication-"));
}

/** Create the repository of a staging directory in the object format of the project. */
function prepareStaging({ root }: Project, directory: string) {
  /** Create the repository and the home. */
  function create() {
    return createStaging(root, directory);
  }

  const prepared = Effect.tryPromise({
    try: create,
    catch: stagingFailure,
  });

  // An interruption waits here. A running Git could otherwise write after the removal.
  return Effect.uninterruptible(prepared);
}

/** Remove a staging directory with everything in it. This never fails. */
function removeStaging(directory: string) {
  /** Remove what can be removed. */
  async function remove() {
    try {
      await rm(directory, {
        recursive: true,
        force: true,
      });
    } catch {
      // The outcome of the work matters more than a directory that stays behind.
    }
  }

  return Effect.promise(remove);
}

/**
 * Open an empty private repository that is removed when the present scope closes. No setting, hook
 * or credential helper of the project takes part.
 * @param project Registered checkout whose object format the repository gets. It is only read.
 * @returns The repository, or a failure if it could not be prepared.
 */
export function openStaging(
  project: Project,
): Effect.Effect<Staging, PublicationFailure, Scope.Scope> {
  const directoryCreation = Effect.tryPromise({
    try: makeDirectory,
    catch: stagingFailure,
  });

  return Effect.gen(
    /** Own the directory before it is filled, so that a failure in between removes it too. */
    function* open() {
      const directory = yield* Effect.acquireRelease(directoryCreation, removeStaging);

      yield* prepareStaging(project, directory);

      return {
        directory,
      };
    },
  );
}

/**
 * Run work with an empty private repository, and remove the repository when the work ends in any
 * way.
 * @param project Registered checkout whose object format the repository gets. It is only read.
 * @param use Work that needs the repository.
 * @returns The outcome of the work, or a failure before the work starts.
 */
export function withStaging<A, E, R>(
  project: Project,
  use: (staging: Staging) => Effect.Effect<A, E, R>,
): Effect.Effect<
  A,
  /** The work fails for a reason of its own. */
  | E
  /** The private repository could not be prepared. */
  | PublicationFailure,
  Exclude<R, Scope.Scope>
> {
  return Effect.scoped(Effect.flatMap(openStaging(project), use));
}

/** Limit the standard output of one command, in bytes. */
const outputLimit = 8 * 1024 * 1024;

/** Limit a command that changes nothing at the host, in milliseconds. */
export const readDeadline = 20_000;

/** Limit a push, which also uploads the objects, in milliseconds. */
const pushDeadline = 60_000;

/** Keep hooks, helpers and redirects away from every network command. */
const networkSettings = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "credential.helper=",
  "-c",
  "http.followRedirects=false",
  "-c",
  "push.gpgSign=false",
  // Git trusts what these two kinds of files claim about the objects. The private repository has
  // neither, so a push reads only the objects that were verified when they were copied.
  "-c",
  "core.commitGraph=false",
  "-c",
  "pack.useBitmaps=false",
  // The header that closes a connection has this meaning only in HTTP/1.1.
  "-c",
  "http.version=HTTP/1.1",
  // The deadline of a push lives in this process. If the process is killed, Git runs on in its own
  // process group. A transfer without any byte for a minute then ends by itself.
  "-c",
  "http.lowSpeedLimit=1",
  "-c",
  "http.lowSpeedTime=60",
];

/** Describe one command of Git. */
type GitCommand = {
  /** Name the step that a failure reports. */
  readonly step: PublicationFailure["step"];

  /** List the arguments of this command. A network command adds its own ones before them. */
  readonly args: readonly string[];

  /** Supply the standard input. Without it, Git reads an empty one. */
  readonly input?: string;

  /** Limit the duration in milliseconds. */
  readonly deadline: number;
};

/** Supply what a process of Git starts with. */
type GitStart = {
  /** Supply the directory in which Git runs. */
  readonly cwd: string;

  /** List all arguments. Other users of the machine can read them. */
  readonly args: readonly string[];

  /** Supply the whole environment. Nothing else of this process reaches Git. */
  readonly env: NodeJS.ProcessEnv;
};

/** Receive how one command ended. */
type CommandEnd = {
  /** Receive the exit code. */
  readonly exitCode:
    /** Git ended by itself with this code. */
    | number
    /** A signal ended Git. */
    | null;

  /** Receive the complete standard output. */
  readonly output: string;
};

/** Receive the end of a command, or the step that failed. */
type CommandResult = Effect.Effect<CommandEnd, PublicationFailure>;

/** Select the private repository for a command. */
function repositoryOption({ directory }: Staging) {
  return `--git-dir=${stagingRepository(directory)}`;
}

/** Build the environment that every command gets. It hides the settings of the account. */
function isolatedEnvironment({ directory }: Staging) {
  const home = stagingHome(directory);

  return {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    LC_ALL: "C",
  };
}

/** Build the environment of a command that reads the project. It holds no credential. */
function localEnvironment(staging: Staging) {
  return {
    ...isolatedEnvironment(staging),
    GIT_ALLOW_PROTOCOL: "file",
    // A replace ref would show other content below the name of an object.
    GIT_NO_REPLACE_OBJECTS: "1",
    // Git would otherwise ask the remote of a partial clone for every object that is absent.
    GIT_NO_LAZY_FETCH: "1",
  };
}

/** Build the environment of a command that reaches the host. Only this kind gets the token. */
function networkEnvironment(staging: Staging, { address, token }: PushAccess) {
  // The key ties both headers to the origin, so no other host receives the credential.
  const headerKey = `http.${new URL(address).origin}/.extraHeader`;

  const credential = Buffer.from(`x-access-token:${Redacted.value(token)}`).toString("base64");

  return {
    ...isolatedEnvironment(staging),
    GIT_PROTOCOL_FROM_USER: "0",
    GIT_ALLOW_PROTOCOL: isLoopbackAddress(address) ? "http:https" : "https",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: headerKey,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${credential}`,
    // On a reused connection, curl sends a push again when its answer is lost. The second answer
    // would then report a refusal although the first request moved the branch.
    GIT_CONFIG_KEY_1: headerKey,
    GIT_CONFIG_VALUE_1: "Connection: close",
  };
}

/** Start Git as the leader of a process group, because it works through processes of its own. */
function startGit({ cwd, args, env }: GitStart) {
  return spawn("git", args, {
    cwd,
    detached: true,
    // The standard error can quote paths, the address and texts of the host, so it is never read.
    stdio: ["pipe", "pipe", "ignore"],
    env,
  });
}

/** Write the whole standard input of a process and close it. */
function sendInput(stdin: Writable, input: string) {
  /** Ignore a closed pipe. Git ended before it read everything, and its exit code says why. */
  function ignoreClosedPipe() {}

  stdin.on("error", ignoreClosedPipe);

  stdin.end(input);
}

/** Detect a group without a live process. macOS denies the signal while a process is unreaped. */
function isEndedGroup(error: unknown) {
  return hasNodeCode(error, "ESRCH") || hasNodeCode(error, "EPERM");
}

/** Kill every process of a group. An ended group needs nothing more. */
function killGroup(leader: number) {
  try {
    process.kill(-leader, "SIGKILL");
  } catch (error) {
    if (!isEndedGroup(error)) {
      throw error;
    }
  }
}

/** Kill a process with its descendants on Windows, which has no process groups. */
function killTree(child: ChildProcess, pid: number) {
  const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
    stdio: "ignore",
  });

  /** End at least Git itself if the tool cannot be started. */
  function killParent() {
    child.kill("SIGKILL");
  }

  killer.on("error", killParent);
}

/** Kill Git with every process that it started. Git alone would leave its helpers running. */
function killProcesses(child: ChildProcess) {
  const { pid } = child;

  // A process that never started has no ID.
  if (pid === undefined) {
    return;
  }

  if (process.platform === "win32") {
    killTree(child, pid);

    return;
  }

  killGroup(pid);
}

/**
 * Collect the standard output of a process up to the limit.
 * @param stdout Standard output of the process.
 * @param stop Ends the process once its output exceeds the limit.
 * @returns A reader for the time after the end. It returns null for an output beyond the limit.
 */
function collectOutput(stdout: Readable, stop: () => void) {
  const chunks: Buffer[] = [];

  let size = 0;

  /** Report whether more arrived than may be kept. */
  function exceedsLimit() {
    return size > outputLimit;
  }

  /** Keep one chunk, or stop the process at the first one beyond the limit. */
  function keep(chunk: Buffer) {
    // More chunks can arrive until the process has ended.
    if (exceedsLimit()) {
      return;
    }

    size += chunk.byteLength;

    chunks.push(chunk);

    if (exceedsLimit()) {
      stop();
    }
  }

  stdout.on("data", keep);

  /** Read the collected output as text. */
  function read() {
    return exceedsLimit() ? null : Buffer.concat(chunks).toString("utf8");
  }

  return read;
}

/**
 * Run one command of Git.
 * @param command Input, deadline and the step that a failure names.
 * @param describeStart Builds the arguments and the environment. It may throw for an invalid value.
 * @returns The end of the command. An interruption or the deadline first ends all its processes.
 */
function runGit(
  { step, input = "", deadline }: GitCommand,
  describeStart: () => GitStart,
): CommandResult {
  /** Fail with the step alone. */
  function fail() {
    return Effect.fail(publicationFailure(step));
  }

  /** Start the command. An invalid value throws an error that can quote it. */
  function start() {
    return startGit(describeStart());
  }

  /** Start Git, report its end once, and return the effect that an interruption runs. */
  function follow(resume: (result: CommandResult) => void) {
    const started = Result.try(start);

    if (Result.isFailure(started)) {
      resume(fail());

      return undefined;
    }

    const child = started.success;

    /** Report a process that could not be started. */
    function reportError() {
      resume(fail());
    }

    child.on("error", reportError);

    // Without a process there is no output and nothing to stop. The error event follows.
    if (child.pid === undefined) {
      return undefined;
    }

    /** Kill everything that belongs to this command. */
    function kill() {
      killProcesses(child);
    }

    const readOutput = collectOutput(child.stdout, kill);

    sendInput(child.stdin, input);

    const ended = Promise.withResolvers<void>();

    /** Report the end, which comes after the whole output. */
    function reportEnd(exitCode: CommandEnd["exitCode"]) {
      ended.resolve();

      const output = readOutput();

      if (output === null) {
        resume(fail());

        return;
      }

      resume(
        Effect.succeed({
          exitCode,
          output,
        }),
      );
    }

    child.on("close", reportEnd);

    /** Kill the command and wait for its end, so that nothing uses the directory afterwards. */
    async function stop() {
      kill();

      await ended.promise;
    }

    return Effect.promise(stop);
  }

  return Effect.callback<CommandEnd, PublicationFailure>(follow).pipe(
    // A host that cuts its answer short can keep Git waiting without end.
    Effect.timeoutOrElse({
      duration: deadline,
      orElse: fail,
    }),
  );
}

/** Run one command against the host, with the credential of the destination. */
function runNetworkCommand(
  staging: Staging,
  access: PushAccess,
  command: GitCommand,
): CommandResult {
  /** Keep the token out of the arguments, because only the environment is private. */
  function describeStart(): GitStart {
    return {
      cwd: staging.directory,
      args: [repositoryOption(staging), ...networkSettings, ...command.args],
      env: networkEnvironment(staging, access),
    };
  }

  return runGit(command, describeStart);
}

/** Run one command on this machine without a credential, and read its output if it succeeds. */
function readLocalCommand(
  staging: Staging,
  command: GitCommand,
): Effect.Effect<string, PublicationFailure> {
  /** Let the command name the repository that it works in. */
  function describeStart(): GitStart {
    return {
      cwd: staging.directory,
      args: command.args,
      env: localEnvironment(staging),
    };
  }

  /** Accept the output of a successful command only. */
  function acceptOutput({
    exitCode,
    output,
  }: CommandEnd): Effect.Effect<string, PublicationFailure> {
    return exitCode === 0 ? Effect.succeed(output) : Effect.fail(publicationFailure(command.step));
  }

  return Effect.flatMap(runGit(command, describeStart), acceptOutput);
}

/** Keep hooks, derived files and maintenance away from the copy. */
const copySettings = [
  "-c",
  "core.hooksPath=/dev/null",
  // Git trusts the parents that a commit-graph file claims, so none is read or added here.
  "-c",
  "core.commitGraph=false",
  "-c",
  "fetch.writeCommitGraph=false",
  // A maintenance process in the background could outlive the private repository.
  "-c",
  "gc.auto=0",
  // This version of the protocol serves a commit that no branch names. An older one needs a
  // setting of the project for that.
  "-c",
  "protocol.version=2",
];

/**
 * Build the copy as a fetch from the project. Git names every received object by its own content
 * and then requires the complete history, so an object with other bytes than its name promises ends
 * the copy.
 */
function copyArguments(staging: Staging, { root }: Project) {
  return [
    repositoryOption(staging),
    ...copySettings,
    "fetch",
    "--quiet",
    "--no-tags",
    "--no-write-fetch-head",
    "--no-recurse-submodules",
    "--no-auto-maintenance",
    "--stdin",
    root,
  ];
}

/** Name the ref that holds a copied commit in the private repository. */
function heldRef(id: string) {
  return `refs/held/${id}`;
}

/** Ask for one commit under a ref of its own. */
function copyLine(id: string) {
  return `${id}:${heldRef(id)}\n`;
}

/** List the refs of all copied commits in the private repository. */
function readHeldRefs(staging: Staging) {
  return readLocalCommand(staging, {
    step: "copy",
    args: [repositoryOption(staging), "for-each-ref", "--format=%(refname)", "refs/held"],
    deadline: readDeadline,
  });
}

/**
 * Copy commits with their complete history from the project, so that later changes of the project
 * reach neither the checks nor the push.
 * @param project Registered checkout that holds the commits. It is only read.
 * @param staging Private repository that receives them.
 * @param commits Complete object IDs. An empty list runs no command.
 * @param deadline Limit of the copy in milliseconds.
 * @returns The IDs that arrived. A shallow project leaves out a commit whose history it cuts off.
 * One absent or damaged object fails the whole copy. An annotated tag can arrive like a commit.
 */
export function copyHistory(
  project: Project,
  staging: Staging,
  commits: readonly string[],
  deadline: number,
): Effect.Effect<ReadonlySet<string>, PublicationFailure> {
  // Several branches can have the same tip.
  const wanted = new Set(commits);

  if (wanted.size === 0) {
    return Effect.succeed(wanted);
  }

  /** Look for the refs, because Git leaves out a commit of a shallow project without an error. */
  function lookForRefs() {
    return readHeldRefs(staging);
  }

  /** Keep the IDs whose refs exist now. */
  function keepArrived(output: string) {
    const refs = new Set(output.split("\n"));

    /** Look for the ref of one commit. */
    function hasArrived(id: string) {
      return refs.has(heldRef(id));
    }

    return new Set([...wanted].filter(hasArrived));
  }

  const copied = readLocalCommand(staging, {
    step: "copy",
    args: copyArguments(staging, project),
    // A host can have more branches than the arguments of a process can hold.
    input: [...wanted].map(copyLine).join(""),
    deadline,
  });

  return copied.pipe(Effect.flatMap(lookForRefs), Effect.map(keepArrived));
}

/**
 * Select the commits among object IDs that the project holds. An absent ID is no failure here,
 * while one absent ID would fail a whole copy.
 * @param project Registered checkout that is asked. It is only read.
 * @param staging Private repository whose empty home the command uses.
 * @param ids Complete object IDs.
 * @returns The IDs that Git lists as commits. Their content is not verified.
 */
export function heldCommits(
  project: Project,
  staging: Staging,
  ids: readonly string[],
): Effect.Effect<readonly string[], PublicationFailure> {
  /** Write one ID on a line of its own. */
  function idLine(id: string) {
    return `${id}\n`;
  }

  /** Drop every ID that Git reports as missing or as an object of another type. */
  function keepCommits(output: string) {
    const lines = new Set(output.split("\n"));

    /** Look for the line of a commit with exactly this ID. */
    function isListed(id: string) {
      return lines.has(`${id} commit`);
    }

    return ids.filter(isListed);
  }

  const listing = readLocalCommand(staging, {
    step: "copy",
    args: ["-C", project.root, "cat-file", "--batch-check=%(objectname) %(objecttype)"],
    input: ids.map(idLine).join(""),
    deadline: readDeadline,
  });

  return Effect.map(listing, keepCommits);
}

/** Match one line of the branch list: a complete object ID and the full name of a branch. */
const branchPattern = /^([0-9a-f]{40}|[0-9a-f]{64})\t(refs\/heads\/[^ \t]+)$/u;

/** Read a branch list, or return null if any part of it has another form. */
function parseBranches(output: string) {
  const lines = output.split("\n");

  // Git ends every line with a break, so other text at the end is an incomplete line.
  if (lines.pop() !== "") {
    return null;
  }

  const branches = new Map<string, string>();

  for (const line of lines) {
    const match = branchPattern.exec(line);

    if (!match) {
      return null;
    }

    const [, id = "", name = ""] = match;

    branches.set(name, id);
  }

  return branches;
}

/**
 * Read all branches of the destination.
 * @param staging Private repository in which Git runs.
 * @param access Address and credential of the destination.
 * @returns A map from the full name of each branch to its commit.
 */
export function readBranches(
  staging: Staging,
  access: PushAccess,
): Effect.Effect<ReadonlyMap<string, string>, PublicationFailure> {
  /** Accept only a complete list from a successful command. */
  function readList({
    exitCode,
    output,
  }: CommandEnd): Effect.Effect<ReadonlyMap<string, string>, PublicationFailure> {
    const branches = exitCode === 0 ? parseBranches(output) : null;

    return branches ? Effect.succeed(branches) : Effect.fail(publicationFailure("read"));
  }

  const listing = runNetworkCommand(staging, access, {
    step: "read",
    args: ["ls-remote", "--heads", access.address],
    deadline: readDeadline,
  });

  return Effect.flatMap(listing, readList);
}

/** Build a push of one commit to one branch, which the host takes only from the expected value. */
function pushArguments(
  { address }: PushAccess,
  { ref, expected, revision }: RefUpdate,
  ...options: string[]
) {
  return [
    "push",
    "--porcelain",
    "--no-verify",
    "--no-follow-tags",
    "--no-recurse-submodules",
    "--no-signed",
    ...options,
    // An empty value after the colon means that the branch must not exist.
    `--force-with-lease=${ref}:${expected ?? ""}`,
    address,
    `${revision}:${ref}`,
  ];
}

/** Name the exit code with which Git reports that it cannot open a push. */
const unopenedPush = 128;

/** Run a push and read what its output proves. A push that Git cannot open is a failure. */
function runPush(
  staging: Staging,
  access: PushAccess,
  update: RefUpdate,
  command: GitCommand,
): Effect.Effect<PushAnswer, PublicationFailure> {
  /** Tell a push that was never opened from every other end. */
  function readAnswer({
    exitCode,
    output,
  }: CommandEnd): Effect.Effect<PushAnswer, PublicationFailure> {
    if (exitCode === unopenedPush) {
      return Effect.fail(publicationFailure(command.step));
    }

    return Effect.succeed(parsePush(update, exitCode, output));
  }

  return Effect.flatMap(runNetworkCommand(staging, access, command), readAnswer);
}

/**
 * Open the push at the host without an update, so that a missing right shows before anything is
 * sent.
 * @param staging Private repository in which Git runs.
 * @param access Address and credential of the destination.
 * @param update Requested change of one branch.
 * @returns What the output proves about the same push.
 */
export function probePush(
  staging: Staging,
  access: PushAccess,
  update: RefUpdate,
): Effect.Effect<PushAnswer, PublicationFailure> {
  return runPush(staging, access, update, {
    step: "probe",
    args: pushArguments(access, update, "--dry-run"),
    deadline: readDeadline,
  });
}

/**
 * Push one commit to one branch. The host compares the expected value when it takes the update.
 * An interruption or a deadline ends every process of the push. The branch may have moved by then.
 * @param staging Private repository in which Git runs.
 * @param access Address and credential of the destination.
 * @param update Requested change of one branch.
 * @returns What Git reported. Only "updated" settles the outcome without a look at the branch.
 */
export function pushRef(
  staging: Staging,
  access: PushAccess,
  update: RefUpdate,
): Effect.Effect<PushAnswer, PublicationFailure> {
  return runPush(staging, access, update, {
    step: "push",
    args: pushArguments(access, update),
    deadline: pushDeadline,
  });
}

/** Match a status line: one flag, the pushed pair and a summary. Quoted text has a prefix. */
const statusPattern = /^(.)\t([^\t]+)\t(.+)$/u;

/**
 * Map the flags of a successful push to what Git reported. A forced update is not among them. The
 * words of the host can cause a `=`, so that flag proves nothing about the branch.
 */
const acceptedAnswers = new Map<string, PushAnswer>([
  [" ", "updated"],
  ["*", "updated"],
  ["=", "present"],
]);

/**
 * Tell the two refusals apart that Git prints. Some words of the host also print as `[rejected]`,
 * so neither one proves that the branch did not move. Any other summary is a lost report.
 */
function refusedAnswer(summary: string): PushAnswer {
  if (summary.startsWith("[rejected]")) {
    return "stale";
  }

  if (summary.startsWith("[remote rejected]")) {
    return "rejected";
  }

  return "unknown";
}

/** Match any status line, so that a line about another ref counts too. */
function isStatusLine(line: string) {
  return statusPattern.test(line);
}

/** List every status line of an output. */
function statusLines(output: string) {
  return output.split("\n").filter(isStatusLine);
}

/** Return the only status line of an output, or nothing if there are none or several. */
function onlyStatusLine(output: string) {
  const [line, ...others] = statusLines(output);

  return others.length === 0 ? line : undefined;
}

/**
 * Read what the porcelain output of one push reports about its branch.
 * @param update Requested change of the branch.
 * @param exitCode Exit code of the push.
 * @param output Standard output of the push.
 * @returns "unknown" unless exactly one line describes this update.
 */
export function parsePush(
  update: RefUpdate,
  exitCode:
    /** The process ended by itself with this code. */
    | number
    /** A signal ended the process. */
    | null,
  output: string,
): PushAnswer {
  const line = onlyStatusLine(output) ?? "";

  const [, flag = "", pair, summary = ""] = statusPattern.exec(line) ?? [];

  if (pair !== `${update.revision}:${update.ref}`) {
    return "unknown";
  }

  if (exitCode === 0) {
    return acceptedAnswers.get(flag) ?? "unknown";
  }

  /** Git reports a refused ref with this flag and exit code only. */
  function isRefusal() {
    return exitCode === 1 && flag === "!";
  }

  return isRefusal() ? refusedAnswer(summary) : "unknown";
}
