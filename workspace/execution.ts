import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Data, Effect, Schema as S } from "effect";
import { hasNodeCode } from "../node-error.ts";

const execute = promisify(execFile);

const tools = Object.freeze(["fixed-tools"]);

/** Maximum route capabilities. Only a successful preflight establishes availability. */
export const controls = Object.freeze({
  local: tools,
  worktree: tools,
  sandbox: Object.freeze([...tools, "read-only"]),
  container: Object.freeze([...tools, "read-only", "private-pid", "network-none"]),
});

/** Supply only a provider, required control names, and a tool name. */
const Stage = S.Struct({
  /** Choose local execution, a managed worktree, a sandbox, or a container. */
  provider: S.Literals([
    /** Select direct host execution in a locally owned workspace. */
    "local",
    /** Select host execution in a managed Git worktree. */
    "worktree",
    /** Select the macOS sandbox to block filesystem writes. */
    "sandbox",
    /** Select a read-only container with private process IDs and loopback-only networking. */
    "container",
  ]),

  /** Supply the names of all controls the provider must support. */
  required: S.Array(S.String),

  /** Supply a tool name; execution accepts only pwd and list. */
  tool: S.String,
});

/** A stage request specifies the provider, required controls, and requested tool. */
type Stage = typeof Stage.Type;

/** Optionally identify a container image and indicate whether to enable sandboxing. */
type Hosts = {
  /** Optionally supply the container image's SHA-256 identifier. */
  readonly image?: string;
  /** Optionally enable sandbox execution on a macOS host. */
  readonly sandbox?: boolean;
};

/** Workspace setup returns a directory path and its ownership category. */
type Workspace = {
  /** Supply the canonical host path to the workspace directory. */
  readonly path: string;
  /** Identify workspace ownership as local, managed, or external. */
  readonly ownership:
    /** Mark the workspace as locally owned for direct host execution. */
    | "local"
    /** Mark the workspace as managed for worktree execution. */
    | "managed"
    /** Identify an externally owned workspace that local and worktree routes reject. */
    | "external";
};

/** Select directory printing, entry listing, sandbox write testing, or container inspection. */
type Program =
  /** Print the current working directory followed by a newline. */
  | "pwd"
  /** List visible directory entries one per line. */
  | "list"
  /** Attempt directory creation to test whether the sandbox blocks writes. */
  | "probe"
  /** Report the container's working directory, process ID, network interfaces, and write outcome. */
  | "inspect";

/** Receive the selected provider and, for containers, its image identifier. */
type Route = {
  /** Identify which execution provider the route uses. */
  provider: Stage["provider"];
  /** Container routes carry the selected image's SHA-256 identifier. */
  image?: string;
};

/** Invalid stages, unavailable controls, or incompatible workspace ownership trigger an isolation failure. */
class IsolationUnavailable extends Data.TaggedError("IsolationUnavailable") {}

/** Unsupported tools or refused authorization produce a tool denial. */
class ToolDenied extends Data.TaggedError("ToolDenied") {}

/** Callers receive an execution error if the final tool invocation fails. */
class ExecutionFailed extends Data.TaggedError("ExecutionFailed") {}

/** Return a new error reporting unavailable isolation. */
function unavailable() {
  return new IsolationUnavailable();
}

/** Select an installed host provider without introducing a container image. */
function hostRoute(provider: Exclude<Stage["provider"], "container">): Route {
  return {
    provider,
  };
}

/** Use the exact container digest validated for this stage. */
function containerRoute(image: string): Route {
  return {
    provider: "container",
    image,
  };
}

/** Select the requested provider or reject unsupported controls and invalid host settings. */
function select(stage: Stage, hosts: Hosts, platform: NodeJS.Platform): Route {
  const { provider, required } = stage;

  /** Determine whether the provider advertises the requested control. */
  function advertisesRequiredControl(control: string) {
    return controls[provider].includes(control);
  }

  /** Verify that all mandatory controls are advertised. */
  function hasRequiredControls() {
    return required.every(advertisesRequiredControl);
  }

  if (!hasRequiredControls()) {
    throw unavailable();
  }

  /** The stage requests sandboxing without explicit enablement or on a non-macOS host. */
  function requestsUnsupportedSandbox() {
    return provider === "sandbox" && (hosts.sandbox !== true || platform !== "darwin");
  }

  if (requestsUnsupportedSandbox()) {
    throw unavailable();
  }

  if (provider !== "container") {
    return hostRoute(provider);
  }

  const image = hosts.image;

  if (!image) {
    throw unavailable();
  }

  if (!/^sha256:[a-f0-9]{64}$/u.test(image)) {
    throw unavailable();
  }

  return containerRoute(image);
}

/** A fixed executable path followed by its argument vector, with no shell expansion. */
type Command = [string, ...string[]];

/** Print the working directory without invoking a shell. */
function printDirectory(): Command {
  return ["/bin/pwd"];
}

/** Request one visible entry per line. */
function listDirectory(): Command {
  return ["/bin/ls", "-1"];
}

/** Collect isolation observations using the trusted image's Node runtime. */
function inspectIsolationCommand(): Command {
  return ["/usr/local/bin/node", "-e", inspectContainer];
}

/** Attempt a single write inside the disposable sandbox probe directory. */
function attemptDirectoryCreation(): Command {
  return ["/bin/mkdir", "denied-write"];
}

/** Use the same fixed tool definitions for host and isolated execution. */
function command(program: Program) {
  switch (program) {
    case "pwd":
      return printDirectory();
    case "list":
      return listDirectory();
    case "inspect":
      return inspectIsolationCommand();
    case "probe":
      return attemptDirectoryCreation();
  }
}

/** Run a fixed command under the macOS write-denial policy. */
function sandboxCommand(args: Command): Command {
  return ["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)(deny file-write*)", ...args];
}

/** Bind only the selected directory; Docker's CSV grammar could reinterpret a path as mount options. */
function mountImage(route: Route, path: string) {
  const image = route.image;

  if (!image) {
    throw unavailable();
  }

  if (/[,"\r\n]/u.test(path)) {
    throw unavailable();
  }

  return image;
}

/** A missing or root effective user cannot be passed to the container runtime. */
function containerUser() {
  const user = process.geteuid?.();

  if (!user) {
    throw unavailable();
  }

  return user;
}

/** Give each disposable container a unique name, even on concurrent checks. */
function containerName() {
  return `tessera-workspace-${randomUUID().slice(-12)}`;
}

/** Build the read-only, network-isolated invocation from the validated mount and host identity. */
function containerCommand(
  args: Command,
  image: string,
  path: string,
  user: number,
  name: string,
): Command {
  const [entry, ...rest] = args;

  return [
    "docker",
    "run",
    "--rm",
    "--name",
    name,
    "--pull=never",
    "--read-only",
    "--network=none",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--user",
    `${user}:${user}`,
    "--mount",
    `type=bind,src=${path},dst=/workspace,readonly,bind-recursive=disabled`,
    "--workdir=/workspace",
    "--entrypoint",
    entry,
    image,
    ...rest,
  ];
}

/** Read host identity only when the selected tool needs a validated container mount. */
function invocation(route: Route, path: string, program: Program) {
  const args = command(program);

  if (route.provider === "sandbox") {
    return sandboxCommand(args);
  }

  if (route.provider !== "container") {
    return args;
  }

  const image = mountImage(route, path);

  const user = containerUser();

  return containerCommand(args, image, path, user, containerName());
}

/** Forward only the two host values the container client needs to find its configuration. */
function containerEnvironment() {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
  };
}

/** Host commands use absolute paths and inherit no caller environment. */
function hostEnvironment() {
  return {};
}

/** Run only in canonical directories, returning standard output with a 20-second timeout. */
async function run(route: Route, path: string, program: Program) {
  if ((await realpath(path)) !== path) {
    throw unavailable();
  }

  const [file, ...args] = invocation(route, path, program);

  const env = route.provider === "container" ? containerEnvironment() : hostEnvironment();

  const { stdout } = await execute(file, args, {
    cwd: path,
    env,
    timeout: 20000,
  });

  return stdout;
}

/** Only the intended mkdir failure proves write denial; missing tools and crashes do not. */
function matchesWriteDenial(
  observed: unknown,
  expected: {
    /** Require the exit status reported by mkdir. */
    code: number;
    /** Identify the particular directory whose creation must have failed. */
    directory: string;
    /** Require the platform's permission error in the diagnostic. */
    reason: string;
  },
) {
  if (!(observed instanceof Error)) {
    return false;
  }

  if (!hasNodeCode(observed, expected.code)) {
    return false;
  }

  const stderr = "stderr" in observed ? observed.stderr : undefined;

  if (typeof stderr !== "string") {
    return false;
  }

  return stderr.includes(expected.directory) && stderr.includes(expected.reason);
}

// Fixed internal probe, never a caller-selectable tool.
const inspectContainer = `
const fs=require("node:fs");
let write="allowed";

try {
  fs.mkdirSync("denied-write");
} catch (error) {
  write=error.code;
}

console.log(JSON.stringify({
  cwd:process.cwd(),
  pid:process.pid,
  interfaces:fs.readdirSync("/sys/class/net"),
  write,
}));
`;

/** Require the expected container root, process identity, network and read-only mount. */
const decodeObservation = S.decodeUnknownSync(
  S.Struct({
    /** The container must report /workspace as its working directory. */
    cwd: S.Literal("/workspace"),

    /** The container probe must report process ID 1. */
    pid: S.Literal(1),

    /** The container must report exactly one network interface, the loopback interface. */
    interfaces: S.Tuple([
      /** The sole network interface must use the loopback name lo. */
      S.Literal("lo"),
    ]),

    /** The write probe must report EROFS, indicating a read-only filesystem. */
    write: S.Literal("EROFS"),
  }),
);

/** Refuse a sandbox that runs outside the directory selected for the probe. */
function requireProbeDirectory(observed: string, expected: string) {
  if (observed !== expected) {
    throw unavailable();
  }
}

/** A successful write or an unrelated failure cannot satisfy the read-only control. */
async function verifyWriteDenial(route: Route, path: string) {
  try {
    await run(route, path, "probe");
  } catch (error) {
    if (
      matchesWriteDenial(error, {
        code: 1,
        directory: "denied-write",
        reason: "Operation not permitted",
      })
    ) {
      return;
    }
  }

  throw unavailable();
}

/** Return EPERM only after verifying the working directory and sandbox write denial. */
async function inspectSandbox(route: Route, path: string) {
  const directory = await run(route, path, "pwd");

  requireProbeDirectory(directory, path + "\n");

  await verifyWriteDenial(route, path);

  return {
    write: "EPERM",
  };
}

/** Probe isolated routes in a temporary directory, removing it even on failure. */
async function preflight(route: Route) {
  /** The route uses local or worktree execution, requiring no isolation probe. */
  function usesLocalOrWorktree() {
    return route.provider !== "sandbox" && route.provider !== "container";
  }

  if (usesLocalOrWorktree()) {
    return null;
  }

  const path = await mkdtemp(join(await realpath(tmpdir()), "tessera-control-"));

  try {
    if (route.provider === "sandbox") {
      return await inspectSandbox(route, path);
    }

    const output = await run(route, path, "inspect");

    return decodeObservation(JSON.parse(output));
  } finally {
    await rm(path, {
      recursive: true,
      force: true,
    });
  }
}

/** Require local workspaces for local execution, managed workspaces for worktrees, and neither restriction otherwise. */
function checkRoute(route: Route, workspace: Workspace) {
  if (route.provider === "worktree") {
    return workspace.ownership === "managed";
  }

  if (route.provider === "local") {
    return workspace.ownership === "local";
  }

  return true;
}

/** Wait for the selected provider to finish before the caller can release its workspace. */
function executeAuthorizedTool(route: Route, workspace: Workspace, tool: Program) {
  /** Run the authorized tool in the acquired workspace using the selected provider. */
  function runAuthorizedTool() {
    return run(route, workspace.path, tool);
  }

  /** Convert final tool invocation errors into execution failures. */
  function executionFailed() {
    return new ExecutionFailed();
  }

  // Keep the caller’s scoped lease until the child settles.
  return Effect.uninterruptible(
    Effect.tryPromise({
      try: runAuthorizedTool,
      catch: executionFailed,
    }),
  );
}

/** Bind the host configuration and live grant check; a stage carries its own workspace acquisition. */
export function createStageRunner<W extends Workspace, E, R>(
  hosts: Hosts,
  authorize: (stage: Stage, workspace?: W) => Effect.Effect<boolean, E, R>,
) {
  /** Match the requested controls to the current host before acquiring a workspace. */
  function routeFor(stage: Stage) {
    /** Read the platform only when the stage runs, including on replay. */
    function selectRoute() {
      return select(stage, hosts, process.platform);
    }

    return Effect.try({
      try: selectRoute,
      catch: unavailable,
    });
  }

  /** Authorize on both sides of the isolation probe and workspace acquisition. */
  function execute<F, D>(input: unknown, setup: Effect.Effect<W, F, D>) {
    /** Authorize before preflight and after setup, then run under the caller's workspace lease. */
    return Effect.gen(function* () {
      const stage = yield* S.decodeUnknownEffect(Stage, {
        onExcessProperty: "error",
      })(input).pipe(Effect.mapError(unavailable));

      const tool = stage.tool;

      /** Only expose the two supported workspace inspection tools. */
      function isSupportedTool(value: string) {
        return value === "pwd" || value === "list";
      }

      if (!isSupportedTool(tool)) {
        return yield* new ToolDenied();
      }

      const route = yield* routeFor(stage);

      if ((yield* authorize(stage)) !== true) {
        return yield* new ToolDenied();
      }

      /** Test the selected route's isolation before workspace setup, reporting failures as IsolationUnavailable. */
      function inspectIsolation() {
        return preflight(route);
      }

      const observation = yield* Effect.uninterruptible(
        Effect.tryPromise({
          try: inspectIsolation,
          catch: unavailable,
        }),
      );

      const workspace = yield* setup;
      if (!checkRoute(route, workspace)) {
        return yield* unavailable();
      }

      // Setup may outlive the initial grant. Recheck it against the actual workspace before execution.
      if ((yield* authorize(stage, workspace)) !== true) {
        return yield* new ToolDenied();
      }

      const output = yield* executeAuthorizedTool(route, workspace, tool);

      return {
        workspace,
        output,
        observation,
        controls: controls[route.provider],
      };
    });
  }

  return execute;
}

/** Trusted orchestration supplies fresh policy checks and a scoped workspace acquisition.
 * The caller owns lease cleanup even when dispatch is denied after setup.
 */
export function executeStage<W extends Workspace, E, R, F, D>(
  input: unknown,
  hosts: Hosts,
  authorize: (stage: Stage, workspace?: W) => Effect.Effect<boolean, E, R>,
  setup: Effect.Effect<W, F, D>,
) {
  const runStage = createStageRunner(hosts, authorize);

  return runStage(input, setup);
}
