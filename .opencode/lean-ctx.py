"""Serve Tessera's seven OpenCode tools over lean-ctx 3.12.25 (POSIX stdio)."""

import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile

ROOT = Path.cwd().resolve()
BINARY = Path.home() / ".local/bin/lean-ctx"
VERSION = "3.12.25"
TOOLS = {"ctx_read", "ctx_search", "ctx_glob", "ctx_tree", "ctx_compose",
         "ctx_callgraph", "ctx_shell"}
MODULES = set("agents api core docs evaluation events memory observability orchestration "
              "policies runtime scripts state workflows workspace".split())
PUBLIC_FILES = set("""
    README.md AGENTS.md LICENSE package.json bun.lock tsconfig.json tsconfig.base.json
    compose.yaml vitest.config.ts core/tessera.schema.json docs/reports.json
    docs/tasks/backlog.json docs/tasks/github-issues.json docs/tasks/task.schema.json
    guided-fixture.ts guided-worker.ts guided.test.ts guided.ts
    harness-fixture.ts harness-worker.ts harness.test.ts harness.ts
    local-api-fixture.ts local-api.test.ts local-api.ts local-cli.test.ts local-mcp.test.ts
    local-opencode.test.ts local-orca.test.ts local-progress.test.ts local-progress.ts
""".split())
PRIVATE = re.compile(
    r"(^|[./_-])(credentials?|private|secrets?|tokens?|passwords?|keys?|config|settings|"
    r"node_modules|vendor|dist|coverage|opencode\.json|id_rsa|id_ed25519)([./_-]|$)|\.env",
    re.I,
)


def admitted(path):
    if path.is_absolute() or any(part.startswith(".") for part in path.parts):
        return False

    if path.as_posix() in PUBLIC_FILES:
        return True

    if not path.parts or path.parts[0] not in MODULES or PRIVATE.search(path.as_posix()):
        return False

    return path.suffix in {".ts", ".md", ".sql", ".mjs"} or (
        path.parent == Path("docs/specs") and path.suffix == ".json"
    )


def listed_files(flags):
    listing = subprocess.check_output(
        ["git", "ls-files", flags, "--exclude-standard", "-z"], cwd=ROOT, timeout=15,
    )
    return {Path(os.fsdecode(name)) for name in listing.split(b"\0") if name}


def snapshot(destination):
    """Copy current worktree bytes only. Never follow links, including parent directories."""
    # --exclude-standard alone filters untracked files only.
    files = listed_files("-co") - listed_files("-ci")
    approved = {path for path in files if admitted(path)}
    parents = {parent for path in approved for parent in path.parents}
    budget = 64 * 1024 * 1024

    for directory, children, names, fd in os.fwalk(ROOT, follow_symlinks=False):
        relative = Path(directory).relative_to(ROOT)
        children[:] = [name for name in children if relative / name in parents]

        for name in names:
            path = relative / name
            if path not in approved:
                continue

            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                continue

            source = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
            with os.fdopen(source, "rb") as stream:
                current = os.fstat(source)
                if not os.path.samestat(info, current) or current.st_nlink != 1:
                    raise ValueError("Source changed during copy")

                data = stream.read(min(budget, 4 * 1024 * 1024) + 1)

            if len(data) > min(budget, 4 * 1024 * 1024):
                raise ValueError("Source exceeds research budget")

            target = destination / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            budget -= len(data)


def environment(directory, root, shell):
    # The authority must be outside both the Workspace and lean-ctx's own data.
    authority = directory / "workspace.json"
    authority.write_text(json.dumps({
        "schema": "lean-ctx.workspace/v1", "id": "tessera", "revision": 1, "primary": str(root),
    }))
    authority.chmod(0o600)

    state = directory / "state"
    state.mkdir()
    (state / "config.toml").write_text(f"""
tools_enabled = {json.dumps(sorted(TOOLS))}
disabled_tools = ["ctx_call", "ctx_session", "ctx_expand"]
tool_surface = "mcp"
path_jail = true
path_jail_scope = "project"
shell_security = "enforce"
[cross_agent]
cross_agent_sync = false
auto_extract = false
[index]
exclude = { '["**"]' if shell else '[]' }
respect_gitignore = true
""")

    env = {key: os.environ[key] for key in ("PATH", "USER", "LANG", "SHELL", "TMPDIR")
           if key in os.environ}
    return dict(env, HOME=str(Path.home() if shell else state), LEAN_CTX_ROLE="coder",
                LEAN_CTX_PROJECT_ROOT=str(root), LEAN_CTX_WORKSPACE_FILE=str(authority),
                LEAN_CTX_DATA_DIR=str(state), XDG_RUNTIME_DIR=str(state),
                LEAN_CTX_IO_BOUNDARY_MODE="enforce", LEAN_CTX_RULES_INJECTION="off",
                DO_NOT_TRACK="1", LEAN_CTX_TELEMETRY="0", __LEAN_CTX_NO_DAEMON="1")


def rpc(process, method, params, request_id=None):
    message = {"jsonrpc": "2.0", "method": method, "params": params}
    if request_id is not None:
        message["id"] = request_id

    print(json.dumps(message), file=process.stdin, flush=True)
    if request_id is None:
        return

    for line in process.stdout:
        reply = json.loads(line)
        if reply.get("id") == request_id:
            return reply["result"]

    raise EOFError("lean-ctx disconnected")


def upstream(directory, request):
    """Use one process per call: clients can share a connection, never its indexes or history."""
    params = request.get("params", {})
    tool = params.get("name") if request["method"] == "tools/call" else None
    shell = tool == "ctx_shell"
    root = ROOT if shell else directory / "source"

    if not shell:
        root.mkdir()
        if tool:
            snapshot(root)

    env = environment(directory, root, shell)
    # A cold MCP process can otherwise report an empty graph while indexing.
    if tool == "ctx_callgraph" or (
        tool == "ctx_search" and params.get("arguments", {}).get("action") == "symbol"
    ):
        subprocess.run(
            [BINARY, "index", "build", "--root", root], cwd=root, env=env,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            check=True, timeout=30,
        )

    with subprocess.Popen(
        [BINARY, "mcp"], cwd=root, env=env,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
    ) as process:
        try:
            hello = rpc(process, "initialize", {
                "protocolVersion": "2025-11-25", "capabilities": {},
                "clientInfo": {"name": "opencode", "version": "2"},
            }, 1)
            if hello["serverInfo"]["version"] != VERSION:
                raise ValueError("Unsupported lean-ctx version")

            rpc(process, "notifications/initialized", {})
            if request["method"] == "initialize":
                return {"protocolVersion": hello["protocolVersion"], "capabilities": {"tools": {}},
                        "serverInfo": {"name": "tessera-lean-ctx", "version": VERSION}}

            if request["method"] == "tools/list":
                tools = rpc(process, "tools/list", {}, 2)["tools"]
                if {item["name"] for item in tools} != TOOLS:
                    raise ValueError("Unexpected tool catalog")
                return {"tools": tools}

            args = params.get("arguments", {})
            result = rpc(process, "tools/call", {"name": tool, "arguments": args}, 2)
            if not shell:
                for block in result.get("content", []):
                    if block.get("type") == "text":
                        block["text"] = block["text"].replace(str(root), ".")
            return result
        finally:
            process.stdin.close()
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                process.kill()


def permitted_paths(args):
    """Reject external roots before forwarding single, multi-root or nested searches."""
    if not isinstance(args, dict):
        return False

    paths = args.get("paths", [])
    queries = args.get("queries", [])
    if not isinstance(paths, list) or not isinstance(queries, list):
        return False

    single = [args[key] for key in ("path", "file", "file_path", "cwd") if key in args]
    for name in single + paths:
        if not isinstance(name, str) or name.startswith(("~", "/")) or ".." in Path(name).parts:
            return False

    return all(permitted_paths(query) for query in queries)


def dispatch(request):
    method = request["method"]
    if method == "ping":
        return {}

    if method == "tools/call":
        params = request["params"]
        args = params.get("arguments", {})
        if params["name"] not in TOOLS or not permitted_paths(args):
            return {"isError": True, "content": [{"type": "text", "text": "Outside workspace"}]}

        if any(args.get(key) for key in (
            "run_in_background", "background_action", "job_id", "ignore_gitignore", "show_hidden",
        )) or args.get("respect_gitignore") is False:
            return {"isError": True, "content": [{"type": "text", "text": "Outside research policy"}]}

    with tempfile.TemporaryDirectory(prefix="tessera-mcp-") as temp:
        return upstream(Path(temp).resolve(), request)


def main():
    if ROOT != Path(__file__).resolve().parents[1] or not (ROOT / ".git").exists():
        raise SystemExit("Start the Tessera launcher at its checkout root")

    for line in sys.stdin:
        request = json.loads(line)
        if "id" not in request:
            continue

        response = {"jsonrpc": "2.0", "id": request["id"]}
        if request.get("method") not in {"initialize", "ping", "tools/list", "tools/call"}:
            response["error"] = {"code": -32601, "message": "Method not available"}
        else:
            try:
                response["result"] = dispatch(request)
            except (OSError, EOFError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
                response["error"] = {"code": -32603, "message": "Scoped lean-ctx operation failed"}

        print(json.dumps(response), flush=True)


if __name__ == "__main__":
    main()
