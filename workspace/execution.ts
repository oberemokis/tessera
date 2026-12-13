import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Data, Effect, Schema as S } from "effect";

const execute = promisify(execFile);
const tools = Object.freeze(["fixed-tools"]);

/** Maximum route capabilities. Only a successful preflight establishes availability. */
export const controls = Object.freeze({
  local: tools,
  worktree: tools,
  sandbox: Object.freeze([...tools, "read-only"]),
  container: Object.freeze([...tools, "read-only", "private-pid", "network-none"]),
});

const Stage = S.Struct({
  provider: S.Literals(["local", "worktree", "sandbox", "container"]),
  required: S.Array(S.String),
  tool: S.String,
});
type Stage = typeof Stage.Type;
type Hosts = { readonly image?: string; readonly sandbox?: boolean };
type Workspace = { readonly path: string; readonly ownership: "local" | "managed" | "external" };
type Program = "pwd" | "list" | "probe" | "inspect";
type Route = { provider: Stage["provider"]; image?: string };

class IsolationUnavailable extends Data.TaggedError("IsolationUnavailable") {}
class ToolDenied extends Data.TaggedError("ToolDenied") {}
class ExecutionFailed extends Data.TaggedError("ExecutionFailed") {}

function unavailable() {
  return new IsolationUnavailable();
}

function select(stage: Stage, hosts: Hosts): Route {
  const { provider, required } = stage;
  if (!required.every((control) => controls[provider].includes(control))) throw unavailable();

  if (provider === "sandbox" && (hosts.sandbox !== true || process.platform !== "darwin"))
    throw unavailable();
  if (provider !== "container") return { provider };

  const image = hosts.image;
  if (!image || !/^sha256:[a-f0-9]{64}$/u.test(image)) throw unavailable();

  return { provider, image };
}

function command(program: Program): [string, ...string[]] {
  switch (program) {
    case "pwd":
      return ["/bin/pwd"];
    case "list":
      return ["/bin/ls", "-1"];
    case "inspect":
      return ["/usr/local/bin/node", "-e", inspectContainer];
    case "probe":
      return ["/bin/mkdir", "denied-write"];
  }
}

function invocation(route: Route, path: string, program: Program): [string, ...string[]] {
  const args = command(program);
  if (route.provider === "sandbox") {
    return ["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)(deny file-write*)", ...args];
  }

  if (route.provider !== "container") return args;

  // Bind only the selected directory. Reject CSV metacharacters in Docker's mount grammar.
  if (!route.image || /[,"\r\n]/u.test(path)) throw unavailable();
  const [entry, ...rest] = args;
  const user = process.geteuid?.();
  if (!user) throw unavailable();

  return [
    "docker",
    "run",
    "--rm",
    "--name",
    `tessera-workspace-${randomUUID().slice(-12)}`,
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
    route.image,
    ...rest,
  ];
}

async function run(route: Route, path: string, program: Program) {
  if ((await realpath(path)) !== path) throw unavailable();

  const [file, ...args] = invocation(route, path, program);
  const env =
    route.provider === "container" ? { PATH: process.env.PATH, HOME: process.env.HOME } : {};
  const { stdout } = await execute(file, args, { cwd: path, env, timeout: 20000 });

  return stdout;
}

function denied(error: unknown) {
  if (!(error instanceof Error) || !("code" in error) || error.code !== 1) return false;
  if (!("stderr" in error) || typeof error.stderr !== "string") return false;

  const reason = "Operation not permitted";
  return error.stderr.includes("denied-write") && error.stderr.includes(reason);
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

const decodeObservation = S.decodeUnknownSync(
  S.Struct({
    cwd: S.Literal("/workspace"),
    pid: S.Literal(1),
    interfaces: S.Tuple([S.Literal("lo")]),
    write: S.Literal("EROFS"),
  }),
);

async function inspectSandbox(route: Route, path: string) {
  if ((await run(route, path, "pwd")) !== path + "\n") throw unavailable();

  try {
    await run(route, path, "probe");
  } catch (error) {
    if (denied(error)) return { write: "EPERM" };
  }

  throw unavailable();
}

async function preflight(route: Route) {
  if (route.provider !== "sandbox" && route.provider !== "container") return null;

  const path = await mkdtemp(join(await realpath(tmpdir()), "tessera-control-"));
  try {
    if (route.provider === "sandbox") return await inspectSandbox(route, path);

    const output = await run(route, path, "inspect");
    return decodeObservation(JSON.parse(output));
  } finally {
    await rm(path, { recursive: true, force: true });
  }
}

function checkRoute(route: Route, workspace: Workspace) {
  if (route.provider === "worktree") return workspace.ownership === "managed";
  if (route.provider === "local") return workspace.ownership === "local";

  return true;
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
  return Effect.gen(function* () {
    const stage = yield* S.decodeUnknownEffect(Stage, { onExcessProperty: "error" })(input).pipe(
      Effect.mapError(unavailable),
    );
    const tool = stage.tool;
    if (tool !== "pwd" && tool !== "list") return yield* new ToolDenied();

    const route = yield* Effect.try({ try: () => select(stage, hosts), catch: unavailable });
    if ((yield* authorize(stage)) !== true) return yield* new ToolDenied();

    const observation = yield* Effect.uninterruptible(
      Effect.tryPromise({ try: () => preflight(route), catch: unavailable }),
    );

    const workspace = yield* setup;
    if (!checkRoute(route, workspace)) return yield* unavailable();
    if ((yield* authorize(stage, workspace)) !== true) return yield* new ToolDenied();

    // Keep the caller’s scoped lease until the child settles.
    const output = yield* Effect.uninterruptible(
      Effect.tryPromise({
        try: () => run(route, workspace.path, tool),
        catch: () => new ExecutionFailed(),
      }),
    );
    return { workspace, output, observation, controls: controls[route.provider] };
  });
}
