import { posix } from "node:path";

/** The complete catalog expected from the pinned MCP server. */
export const tools: ReadonlySet<string> = new Set([
  "ctx_read",
  "ctx_search",
  "ctx_glob",
  "ctx_tree",
  "ctx_compose",
  "ctx_callgraph",
  "ctx_shell",
]);

const modules = new Set([
  "agents",
  "api",
  "core",
  "docs",
  "evaluation",
  "events",
  "memory",
  "observability",
  "orchestration",
  "policies",
  "runtime",
  "scripts",
  "state",
  "workflows",
  "workspace",
]);

const publicFiles = new Set([
  "README.md",
  "AGENTS.md",
  "LICENSE",
  "package.json",
  "bun.lock",
  "tsconfig.json",
  "tsconfig.base.json",
  "compose.yaml",
  "vitest.config.ts",
  "core/tessera.schema.json",
  "docs/reports.json",
  "docs/tasks/backlog.json",
  "docs/tasks/github-issues.json",
  "docs/tasks/task.schema.json",
  "guided-fixture.ts",
  "guided-worker.ts",
  "guided.test.ts",
  "guided.ts",
  "harness-fixture.ts",
  "harness-worker.ts",
  "harness.test.ts",
  "harness.ts",
  "local-api-fixture.ts",
  "local-api.test.ts",
  "local-api.ts",
  "local-cli.test.ts",
  "local-mcp.test.ts",
  "local-opencode.test.ts",
  "local-orca.test.ts",
  "local-progress.test.ts",
  "local-progress.ts",
]);

const privatePath =
  /(^|[./_-])(credentials?|private|secrets?|tokens?|passwords?|keys?|config|settings|node_modules|vendor|dist|coverage|opencode\.json|id_rsa|id_ed25519)([./_-]|$)|\.env/iu;

/** Preserve case-insensitive exclusions without changing a public exception or a Git name. */
function isPrivate(path: string) {
  // Python's case-insensitive pattern also matches dotted and dotless I.
  return privatePath.test(path.replaceAll(/[İı]/gu, "i"));
}

/** Keep Git names canonical and exclude every hidden component. */
function excludedPart(part: string) {
  return !part || part.startsWith(".");
}

/** Only immediate children of docs/specs get the extra JSON allowance. */
function sourceFile(path: string) {
  return (
    [".ts", ".md", ".sql", ".mjs"].includes(posix.extname(path)) ||
    (posix.dirname(path) === "docs/specs" && posix.extname(path) === ".json")
  );
}

/** Decide which non-ignored Git names may enter a research copy. */
export function admitted(path: string) {
  const parts = path.split("/");
  if (parts.some(excludedPart)) {
    return false;
  }

  // Only named public exceptions such as vitest.config.ts may override the private-name rule.
  if (publicFiles.has(path)) {
    return true;
  }

  return modules.has(parts[0] ?? "") && !isPrivate(path) && sourceFile(path);
}

/**
 * Narrow a JSON object without trusting any of its fields.
 * @param value Decoded request, response or nested value.
 * @returns Whether named fields can be inspected individually.
 */
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Check the raw input before normalization can erase traversal.
 * @param value Untrusted POSIX path in a tool argument.
 * @returns Whether the path can be interpreted relative to the assigned root.
 */
function relativePath(value: unknown) {
  return (
    typeof value === "string" &&
    !value.startsWith("~") &&
    !value.startsWith("/") &&
    !value.includes("\0") &&
    !value.split("/").includes("..")
  );
}

/** A missing path selects the tool's workspace default. */
function permittedRoot(args: Record<string, unknown>, key: string) {
  return !Object.hasOwn(args, key) || relativePath(args[key]);
}

/** Require relative roots even inside multi-file reads and batched searches. */
export function permittedPaths(args: unknown): args is Record<string, unknown> {
  if (!isObject(args)) {
    return false;
  }

  for (const key of ["path", "file", "file_path", "cwd"]) {
    if (!permittedRoot(args, key)) {
      return false;
    }
  }

  const { paths = [], queries = [] } = args;
  return (
    Array.isArray(paths) &&
    paths.every(relativePath) &&
    Array.isArray(queries) &&
    queries.every(permittedPaths)
  );
}

/** Disallow persistent jobs and overrides of the hidden and ignored file filters. */
export function outsidePolicy(args: Record<string, unknown>) {
  return Boolean(
    args.run_in_background ||
    args.background_action ||
    args.job_id ||
    args.ignore_gitignore ||
    args.show_hidden ||
    args.respect_gitignore === false,
  );
}

/** Build the graph before the first request can observe a cold index. */
export function needsIndex(tool: string | undefined, args: Record<string, unknown>) {
  return tool === "ctx_callgraph" || (tool === "ctx_search" && args.action === "symbol");
}
