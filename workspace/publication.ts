import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { Data, Effect, Redacted, Result } from "effect";
import { isLoopbackAddress } from "../core/repository.ts";
import { hasNodeCode } from "../node-error.ts";
import type { RefUpdate } from "../policies/branch-publication.ts";
import type { Project } from "./allocation.ts";
import { git, verifyCheckout } from "./git-root.ts";

/** Receive a private bare repository that borrows the objects of a project. */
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

/** Match the object format and the object directory, each on a line of its own. */
const storePattern = /^([a-z0-9]+)\n([^\n]+)\n$/u;

/** Read where the project keeps its objects and in which format. */
async function readObjectStore(root: string) {
  const output = await git(
    root,
    "rev-parse",
    "--path-format=absolute",
    "--show-object-format",
    "--git-path",
    "objects",
  );

  const match = storePattern.exec(output);

  // A path with a line break would make Git borrow the objects of another directory.
  if (!match) {
    throw Error("Ambiguous object directory");
  }

  const [, format = "", objects = ""] = match;

  return {
    format,
    objects,
  };
}

/** Create a bare repository that borrows the objects of the project, and an empty home. */
async function createStaging(root: string, directory: string) {
  const { format, objects } = await readObjectStore(root);

  const repository = stagingRepository(directory);

  // Git cannot borrow objects of another format.
  await git(
    directory,
    "init",
    "-q",
    "--bare",
    "--template=",
    `--object-format=${format}`,
    repository,
  );

  const info = join(repository, "objects", "info");

  // Only some versions of Git create this directory without a template.
  await mkdir(info, {
    recursive: true,
  });

  await writeFile(join(info, "alternates"), `${objects}\n`);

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

/** Fill a staging directory from the project. */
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
 * Run work with a private repository, and remove the repository when the work ends in any way.
 * No setting, hook or credential helper of the project takes part.
 * @param project Registered checkout that holds the commits. It is only read.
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
  R
> {
  const directoryCreation = Effect.tryPromise({
    try: makeDirectory,
    catch: stagingFailure,
  });

  /** Prepare the directory as part of the work, so that a failure here removes it too. */
  function prepareAndUse(directory: string) {
    /** Start the work with the prepared repository. */
    function start() {
      return use({
        directory,
      });
    }

    return Effect.flatMap(prepareStaging(project, directory), start);
  }

  return Effect.acquireUseRelease(directoryCreation, prepareAndUse, removeStaging);
}

/** Limit the standard output of one network command, in bytes. */
const outputLimit = 8 * 1024 * 1024;

/** Limit a command that changes nothing at the host, in milliseconds. */
const readDeadline = 20_000;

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
  // Git trusts the parents that a commit-graph file of the project claims, even if they are forged.
  "-c",
  "core.commitGraph=false",
  // Git trusts a bitmap file of the project, so a forged one could add objects to the upload that
  // no check has seen.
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

/** Describe one command of Git that reaches the host. */
type NetworkCommand = {
  /** Name the step that a failure reports. */
  readonly step: PublicationFailure["step"];

  /** List the subcommand and its arguments. */
  readonly args: readonly string[];

  /** Limit the duration in milliseconds. */
  readonly deadline: number;
};

/** Receive how one network command ended. */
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

/** Receive the end of a network command, or the step that failed. */
type CommandResult = Effect.Effect<CommandEnd, PublicationFailure>;

/** Build the arguments of a network command. Other users can read them, so no token is here. */
function networkArguments({ directory }: Staging, args: readonly string[]) {
  return [`--git-dir=${stagingRepository(directory)}`, ...networkSettings, ...args];
}

/** Build the whole environment of a network command. Nothing else of this process reaches Git. */
function networkEnvironment({ directory }: Staging, { address, token }: PushAccess) {
  const home = stagingHome(directory);

  // The key ties both headers to the origin, so no other host receives the credential.
  const headerKey = `http.${new URL(address).origin}/.extraHeader`;

  const credential = Buffer.from(`x-access-token:${Redacted.value(token)}`).toString("base64");

  return {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    LC_ALL: "C",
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

/** Start Git as the leader of a process group, because it sends through a process of its own. */
function startGit(staging: Staging, access: PushAccess, args: readonly string[]) {
  return spawn("git", networkArguments(staging, args), {
    cwd: staging.directory,
    detached: true,
    // The standard error can quote the address and texts of the host, so it is never read.
    stdio: ["ignore", "pipe", "ignore"],
    env: networkEnvironment(staging, access),
  });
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

/** Kill Git with every process that it started. Git alone would leave its sender running. */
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
 * Run one command of Git against the host.
 * @param staging Private repository in which Git runs.
 * @param access Address and credential of the destination.
 * @param command Subcommand with its arguments, its deadline and the step that a failure names.
 * @returns The end of the command. An interruption or the deadline first ends all its processes.
 */
function runNetworkCommand(
  staging: Staging,
  access: PushAccess,
  { step, args, deadline }: NetworkCommand,
): CommandResult {
  /** Fail with the step alone. */
  function fail() {
    return Effect.fail(publicationFailure(step));
  }

  /** Start the command. An invalid value throws an error that can quote it. */
  function start() {
    return startGit(staging, access, args);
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
  command: NetworkCommand,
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
