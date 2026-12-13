import { readFileSync } from "node:fs";
import { Result } from "effect";
import { expect, test } from "vitest";
import { resolveConfiguration } from "../workspace/configuration.ts";
import { resolveRun, type Layer } from "./settings.ts";

const spec = JSON.parse(
  readFileSync(new URL("../docs/specs/configuration.json", import.meta.url), "utf8"),
).design;

function layer(kind: Layer["kind"], fields: object, file = "tessera.jsonc"): Layer {
  const files = new Map([["tessera.jsonc", JSON.stringify({ version: 1, ...fields })]]);
  const [source] = Result.getOrThrow(resolveConfiguration(files));
  if (!source) throw Error("Missing configuration");

  return { kind, file, config: source.config };
}

function profile(use: string, id: string) {
  return { orchestrator: { use, maxAttempts: 2 }, stages: [{ id, harness: "development" }] };
}

const project = layer("project", {
  ...spec.workspaceProfiles.example,
  evaluation: { checks: ["lint"] },
  policies: { permissions: ["read", "write"] },
  resources: { calls: 10 },
});
const launch = (layers: Layer[], choice?: string) =>
  resolveRun(layers, { taskType: "api", choice });
const run = (...layers: Layer[]) => Result.getOrThrow(launch(layers));

test("isolate private profiles, models and budgets while retaining shared checks", () => {
  const before = JSON.stringify(project);
  function personal(model: string, budget: number) {
    return layer("private", {
      profiles: { integration: profile(model, `build-${model}`) },
      models: { variant: model },
      context: { tokenBudget: budget },
      evaluation: { checks: [] },
    });
  }

  const alice = run(project, personal("alpha", 400));
  const bob = run(project, personal("beta", 800));

  for (const [snapshot, name, budget] of [
    [alice, "alpha", 400],
    [bob, "beta", 800],
  ] as const) {
    expect(snapshot.profile.orchestrator.use).toBe(name);
    expect(snapshot.profile.stages.map((stage) => stage.id)).toEqual([`build-${name}`]);
    expect(snapshot.values["models.variant"]).toBe(name);
    expect(snapshot.values["context.tokenBudget"]).toBe(budget);
    expect(snapshot.values["evaluation.checks"]).toEqual(["lint"]);
  }

  expect(JSON.stringify(project)).toBe(before);
});

test("explicit selection beats mapping; edits and observations cannot redirect a run", () => {
  const active = Result.getOrThrow(launch([project], "search"));
  const edited = layer("private", { profiles: { search: profile("new", "benchmark") } });

  expect(active.name).toBe("search");
  expect(active.selection).toBe("explicit");
  expect(run(project).name).toBe("integration");
  expect(Result.getOrThrow(launch([project, edited], "search")).profile.orchestrator.use).toBe(
    "new",
  );
  expect(active.profile.stages[0].id).toBe("define-relevance-and-query-set");
  expect(Object.isFrozen(active.profile.stages[0])).toBe(true);
  expect(Object.isFrozen(active.values["evaluation.checks"])).toBe(true);
  expect(launch([project], "missing")).toMatchObject({ failure: { reason: "UnknownProfile" } });
  expect(launch([])).toMatchObject({ failure: { reason: "ProfileRequired" } });
});

test("preserve rule origins and constrain higher preferences", () => {
  const global = layer("personal", {
    resources: { calls: 100 },
    policies: { permissions: ["read", "admin"] },
    general: { tags: { replace: ["a"] } },
    models: { variant: "global" },
  });
  const local = layer("private", {
    general: { tags: { extend: ["b"] } },
    models: { variant: "local" },
  });
  const resolved = run(local, global, project);

  expect(resolved.values).toMatchObject({
    "resources.calls": 10,
    "policies.permissions": ["read"],
    "general.tags": ["a", "b"],
    "models.variant": "local",
    "output.responseLength": "short",
  });
  expect(resolved.origins["resources.calls"]).toEqual(["project:tessera.jsonc"]);
  expect(resolved.origins["models.variant"]).toEqual(["private:tessera.jsonc"]);
  expect(resolved.rejected).toContainEqual({
    key: "resources.calls",
    source: "personal:tessera.jsonc",
    reason: "Limit",
  });

  const conflict = layer("parent", { skills: { disabled: ["review"] } }, "rules.jsonc");
  expect(
    launch([project, layer("private", { skills: { required: ["review"] } }), conflict]),
  ).toMatchObject({
    failure: { reason: "Denied", sources: ["private:tessera.jsonc", "parent:rules.jsonc"] },
  });
});

test("resolve aliases at their declaring file and move skill roots independently", () => {
  const base = layer(
    "module",
    { aliases: { "@team": "../shared" }, skills: { required: ["review"] } },
    "config/module.jsonc",
  );
  const move = (folder: string) =>
    run(project, base, layer("private", { paths: { skills: [`@team/${folder}`] } }));

  expect(move("old").paths.skills).toEqual(["project:shared/old"]);
  expect(move("new").paths.skills).toEqual(["project:shared/new"]);
  expect(move("new").values["skills.required"]).toEqual(["review"]);
  expect(
    launch([project, layer("private", { aliases: { "@a": "@b", "@b": "@a" } })]),
  ).toMatchObject({ failure: { reason: "InvalidPath" } });
});

test("exclude sensitive bindings from serialized runs and reject invalid settings", () => {
  const source = layer("personal", {
    runtime: { connection: "private-account" },
    instructions: { variables: { token: "private-ref" } },
  });
  const snapshot = JSON.stringify(run(project, source));

  expect(snapshot).not.toContain("private-account");
  expect(snapshot).not.toContain("private-ref");
  expect(() => layer("private", { context: { tokenBudget: -1 } })).toThrow();
  expect(() => layer("private", { general: { tags: ["implicit"] } })).toThrow();
  expect(() =>
    layer("private", { profiles: { x: { ...profile("agent", "plan"), defaultProfile: "x" } } }),
  ).toThrow();
});

test("apply every documented group from personal and private layers", () => {
  const settings = {
    general: { language: "fr" },
    objectives: { goals: { replace: ["plan"] } },
    agents: { roles: { lead: "owner" } },
    models: { provider: "local" },
    runtime: { adapter: "local" },
    instructions: { sources: { replace: ["guide"] } },
    skills: { manual: { replace: ["review"] } },
    tools: { limits: { read: 3 } },
    context: { ranking: "score" },
    memory: { retention: "session" },
    workflow: { strategy: "linear" },
    composition: { maxDepth: 2 },
    workspace: { provider: "git" },
    policies: { approvals: ["sign"] },
    resources: { tokens: 30 },
    evaluation: { humanReview: true },
    recovery: { timeout: 5 },
    output: { language: "de" },
  };
  const personal = layer("personal", settings);
  const local = layer("private", settings);

  expect(Object.keys(settings).sort()).toEqual(Object.keys(spec.settings).sort());
  for (const result of [run(project, personal), run(project, personal, local)]) {
    for (const key of [
      "general.language",
      "objectives.goals",
      "agents.roles.lead",
      "models.provider",
      "runtime.adapter",
      "instructions.sources",
      "skills.manual",
      "tools.limits.read",
      "context.ranking",
      "memory.retention",
      "workflow.strategy",
      "composition.maxDepth",
      "workspace.provider",
      "policies.approvals",
      "resources.tokens",
      "evaluation.humanReview",
      "recovery.timeout",
      "output.language",
    ]) {
      expect(result.values[key]).toBeDefined();
      expect(result.origins[key]?.at(-1)).toMatch(/^(private|personal):/);
    }
  }
});

test("use default precedence, profile settings and per-agent presentation", () => {
  const base = layer("user", {
    defaultProfile: "guided",
    profiles: {
      guided: {
        ...profile("lead", "plan"),
        settings: { general: { language: "de" }, output: { responseLength: "detailed" } },
      },
    },
  });
  const preferred = layer("personal", {
    defaultProfile: "other",
    profiles: { other: profile("other", "build") },
  });
  const local = layer("private", { defaultProfile: "guided" });
  const agent = layer("agent", { output: { responseLength: "standard" } });
  const resolved = run(base, preferred, local, agent);

  expect(resolved.selection).toBe("private:tessera.jsonc");
  expect(resolved.values["general.language"]).toBe("de");
  expect(resolved.values["output.responseLength"]).toBe("standard");
  expect(launch([base, layer("agent", { defaultProfile: "guided" })])).toMatchObject({
    failure: { reason: "AgentScope" },
  });
});

test("merge harness-specific options and keep bindings across overrides", () => {
  const shared = layer("project", spec.example);
  const local = layer("private", {
    harnesses: { review: { options: { requireLocation: false } } },
  });
  const snapshot = run(project, shared, local);

  expect(snapshot.values["harnesses.review.options.requireLocation"]).toBe(false);
  expect(snapshot.values["harnesses.review.options.deduplicateFindings"]).toBe(true);
  expect(snapshot.values["harnesses.review.bindings.skills.protocol"]).toBe(
    "project:skill/ts-review-protocol",
  );
});

test("keep restrictions across profile and parent edits and explain impossible tools", () => {
  const lower = layer("project", {
    tools: { required: ["build"], limits: { build: 4 } },
    evaluation: { humanReview: true },
  });
  const higher = layer("private", {
    tools: { limits: { build: 9 } },
    evaluation: { humanReview: false },
  });
  const parent = layer("parent", { denials: ["build"] });

  expect(run(project, lower, higher).values).toMatchObject({
    "tools.limits.build": 4,
    "evaluation.humanReview": true,
  });
  expect(launch([project, lower, higher, parent])).toMatchObject({
    failure: { reason: "Denied", sources: ["project:tessera.jsonc", "parent:tessera.jsonc"] },
  });
});

test("reject path escapes, unknown variables and duplicate stage IDs", () => {
  for (const path of ["../outside", "$HOME/tools", "@missing/tools", "/absolute"]) {
    expect(launch([project, layer("private", { paths: { skills: [path] } })])).toMatchObject({
      failure: { reason: "InvalidPath" },
    });
  }

  const duplicated = profile("lead", "plan");
  duplicated.stages.push({ id: "plan", harness: "testing" });

  expect(
    launch([project, layer("private", { profiles: { integration: duplicated } })]),
  ).toMatchObject({ failure: { reason: "DuplicateStage" } });
});

test("a private route replacement cannot drop project profile obligations", () => {
  const shared = layer("project", {
    profiles: {
      integration: {
        ...profile("lead", "plan"),
        orchestrator: { use: "lead", maxAttempts: 1, approvals: ["owner"] },
        settings: {
          evaluation: { checks: ["security"] },
          policies: { approvals: ["ship"] },
          resources: { calls: 2 },
        },
      },
    },
  });
  const personal = layer("private", {
    profiles: {
      integration: {
        ...profile("local", "build"),
        settings: { resources: { calls: 20 }, evaluation: { checks: [] } },
      },
    },
  });

  const snapshot = run(project, shared, personal);

  expect(snapshot.profile.orchestrator).toMatchObject({
    use: "local",
    maxAttempts: 1,
    approvals: ["owner"],
  });
  expect(snapshot.values["evaluation.checks"]).toEqual(["lint", "security"]);
  expect(snapshot.values["policies.approvals"]).toEqual(["ship"]);
  expect(snapshot.values["resources.calls"]).toBe(2);

  expect(snapshot.origins).toMatchObject({
    "orchestrator.use": ["profile:private:tessera.jsonc"],
    "orchestrator.maxAttempts": ["profile:project:tessera.jsonc"],
    "orchestrator.approvals": ["profile:project:tessera.jsonc"],
  });
  expect(snapshot.rejected).toContainEqual({
    key: "orchestrator.maxAttempts",
    source: "profile:private:tessera.jsonc",
    reason: "Limit",
  });
});

test("cite only declarations of the conflicting item", () => {
  const other = layer(
    "project",
    { skills: { required: ["lint"], disabled: ["perf"] } },
    "other.jsonc",
  );
  const need = layer("private", { skills: { required: ["review"] } }, "need.jsonc");
  const deny = layer("parent", { skills: { disabled: ["review"] } }, "deny.jsonc");

  expect(launch([project, other, need, deny])).toMatchObject({
    failure: {
      reason: "Denied",
      item: "review",
      sources: ["private:need.jsonc", "parent:deny.jsonc"],
    },
  });
});
