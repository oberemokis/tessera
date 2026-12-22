"""Black-box checks against the installed server using only synthetic inputs."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


class WorkspaceTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve() / "project"
        self.root.mkdir()
        subprocess.run(["git", "init", "-q"], cwd=self.root, check=True)

        self.write("scripts/entry.ts", "export const knownSource = 42;")
        self.write(".gitignore", "scripts/ignored.ts\n")
        self.write("../other.ts", "outsideMarker")
        (self.root / "scripts/link.ts").symlink_to(self.root.parent / "other.ts")

        launcher = self.root / ".opencode/lean-ctx.py"
        self.write(launcher, Path(__file__).with_name("lean-ctx.py").read_text())
        self.server = subprocess.Popen(
            [sys.executable, "-I", "-B", launcher], cwd=self.root,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        )
        self.addCleanup(self.close_server)
        hello = self.request("initialize", protocolVersion="2025-11-25",
                             clientInfo={"name": "test", "version": "1"}, capabilities={})
        self.assertIn("3.12.25", hello["serverInfo"]["version"])
        self.send({"method": "notifications/initialized"})

    def close_server(self):
        self.server.stdin.close()
        self.server.wait(timeout=10)
        self.server.stdout.close()

    def write(self, name, content):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)

    def send(self, message):
        print(json.dumps({"jsonrpc": "2.0", **message}), file=self.server.stdin, flush=True)

    def request(self, method, **params):
        self.send({"id": 1, "method": method, "params": params})
        response = self.server.stdout.readline()
        self.assertTrue(response, "MCP server disconnected")
        return json.loads(response)["result"]

    def call(self, tool, **args):
        return self.request("tools/call", name=tool, arguments=args)

    def test_surface_and_real_checkout(self):
        tools = self.request("tools/list")["tools"]
        self.assertEqual({tool["name"] for tool in tools}, {
            "ctx_read", "ctx_search", "ctx_glob", "ctx_tree", "ctx_callgraph",
            "ctx_compose", "ctx_shell",
        })
        for name in ("ctx_session", "ctx_call", "ctx_expand", "ctx_patch"):
            self.assertTrue(self.call(name)["isError"])

        pwd = self.call("ctx_shell", command="pwd", raw=True)
        self.assertEqual(Path(pwd["content"][0]["text"].strip()).resolve(), self.root)

    def test_fresh_reads_and_cross_project_denials(self):
        for value in ("knownSource", "updatedSource"):
            self.assertIn(value, str(self.call("ctx_read", path="scripts/entry.ts", raw=True)))
            self.write("scripts/entry.ts", "export const updatedSource = 3;")

        for name in ("../other.ts", str(self.root.parent / "other.ts"), "scripts/link.ts"):
            result = self.call("ctx_read", path=name, raw=True)
            self.assertNotIn("outsideMarker", str(result))
            self.assertTrue(result["isError"])

    def test_graph_is_ready_and_rebuilt_after_changes(self):
        self.write("scripts/lib.ts", "export function example() { return 1; }")
        symbol = self.call("ctx_search", action="symbol", name="example", path="scripts")
        self.assertIn("scripts/lib.ts", str(symbol))

        for caller in ("originalCaller", "replacementCaller"):
            self.write("scripts/entry.ts", 'import { example } from "./lib.ts";\n'
                       f"export function {caller}() {{ return example(); }}")
            result = self.call("ctx_callgraph", action="callers", symbol="example", depth=1)
            self.assertIn(caller, str(result))

    def test_excluded_files_are_absent_from_directory_and_index(self):
        self.write("scripts/visible.ts", "export function permittedSymbol() {}")
        self.write("scripts/private/private.ts", "export function forbiddenSymbol() {}")
        self.write("scripts/ignored.ts", "export function forbiddenSymbol() {}")
        self.write("scripts/credentials.ts", "export function forbiddenSymbol() {}")
        (self.root / "scripts/shared.ts").hardlink_to(self.root.parent / "other.ts")

        for tool, args in (("ctx_glob", {"pattern": "**/*.ts"}), ("ctx_tree", {"depth": 3})):
            result = str(self.call(tool, path=".", **args))
            self.assertIn("visible.ts", result)
            for hidden in ("private.ts", "ignored.ts", "credentials.ts", "link.ts", "shared.ts"):
                self.assertNotIn(hidden, result)

        symbol = self.call("ctx_search", action="symbol", name="forbiddenSymbol", path=".")
        self.assertNotIn("function forbiddenSymbol", str(symbol))
        self.assertNotIn("scripts/ignored.ts", str(symbol))
        self.assertTrue(self.call("ctx_tree", path=".", show_hidden=True)["isError"])

    def test_only_approved_project_inputs_are_indexed(self):
        self.write("scripts/ignored.ts", "export const trackedButIgnored = 1;")
        subprocess.run(["git", "add", "-f", "scripts/ignored.ts"], cwd=self.root, check=True)

        for path in ("scripts/secrets.ts", "scripts/config.local.ts", "scripts/passwords.md",
                     "scripts/test.env.ts", "scripts/credentials/key.ts", "scripts/keys.ts",
                     "scripts/config/settings.ts", "unapproved.ts"):
            self.write(path, "export const notForResearch = 1;")

        tree = str(self.call("ctx_tree", path=".", depth=4))
        self.assertIn("entry.ts", tree)
        for hidden in ("ignored.ts", "secrets.ts", "config.local.ts", "passwords.md",
                       "test.env.ts", "key.ts", "keys.ts", "settings.ts", "unapproved.ts"):
            self.assertNotIn(hidden, tree)

    def test_multi_root_and_nested_search_require_relative_paths(self):
        for tool, args in (
            ("ctx_tree", {"paths": ["scripts", ".."]}),
            ("ctx_read", {"paths": ["scripts/entry.ts", "../other.ts"]}),
            ("ctx_search", {"queries": [{"pattern": "outsideMarker", "path": ".."}]}),
            ("ctx_compose", {"path": str(self.root.parent), "task": "outsideMarker"}),
            ("ctx_callgraph", {"file": "../other.ts", "action": "callers", "symbol": "example"}),
        ):
            result = self.call(tool, **args)
            self.assertTrue(result["isError"])
            self.assertNotIn("outsideMarker", str(result))

    def test_foreground_shell_is_bound_to_the_checkout(self):
        pwd = self.call("ctx_shell", command="pwd", cwd="scripts", raw=True)
        self.assertEqual(Path(pwd["content"][0]["text"].strip()).resolve(), self.root / "scripts")
        self.assertTrue(self.call("ctx_shell", command="pwd", cwd="..")["isError"])
        self.assertTrue(self.call("ctx_shell", command="pwd", run_in_background=True)["isError"])

    def test_protected_files_never_enter_research(self):
        for path in (".env", ".ssh/config", ".opencode/settings.json", "opencode.jsonc",
                     "scripts/credentials.json", "scripts/private/config.ts", "scripts/ignored.ts",
                     "scripts/.env.local", "scripts/node_modules/pkg/main.ts", "other/entry.ts"):
            self.write(path, "export const excludedMarker = 1;")

        for name, args in (
            ("ctx_search", {"pattern": "knownSource|excludedMarker", "path": "."}),
            ("ctx_compose", {"task": "knownSource excludedMarker", "path": "."}),
        ):
            result = str(self.call(name, **args))
            self.assertIn("entry.ts", result)
            self.assertNotIn("excludedMarker = 1", result)
            self.assertNotIn("ignored.ts", result)

        result = self.call("ctx_read", path="scripts/credentials.json", raw=True)
        self.assertTrue(result["isError"])
        self.assertNotIn("excludedMarker", str(result))


if __name__ == "__main__":
    unittest.main()
