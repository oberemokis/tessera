import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "effect";
import { expect, test } from "vitest";
import { resolveConfiguration } from "../workspace/configuration.ts";
import { resolveRun } from "./settings.ts";
import { inspectRun, type Policy } from "./preflight.ts";

const build = { id: "build", tool: "compile", produces: "binary" };
const review = { id: "review", harness: "audit", requires: ["binary"] };
const stages = [build, review];
const policy: Policy = {
  bindings: new Map([
    ["orchestrator:linear", { capabilities: [] }],
    ["tool:compile", { capabilities: ["write"] }],
    ["harness:audit", { capabilities: ["read"], checks: ["review"] }],
  ]),
  capabilities: ["read", "write", "setup"],
  requiredChecks: ["review"],
  maxAttempts: 2,
  commands: [],
  roots: new Map(),
  paths: new Map(),
};

function snapshot(route: object[] = stages, extra: object = {}) {
  const config = {
    version: 1,
    defaultProfile: "local",
    profiles: { local: { orchestrator: { use: "linear", maxAttempts: 2 }, stages: route } },
    ...extra,
  };
  const files = new Map([["tessera.jsonc", JSON.stringify(config)]]);
  const decoded = Result.getOrThrow(resolveConfiguration(files));
  const layers = decoded.map((source) => ({ ...source, kind: "project" as const }));

  return Result.getOrThrow(resolveRun(layers, {}));
}

test.each([
  [[review], "MissingProducer", "review"],
  [[{ ...build, enabled: false }, review], "InactiveProducer", "review"],
  [[review, build], "InvalidOrder", "review"],
  [
    [
      { ...build, requires: ["report"] },
      { ...review, produces: "report" },
    ],
    "Cycle",
    "build",
  ],
  [[build, { ...review, enabled: false }], "MandatoryCheck", "review"],
  [[build, { ...review, harness: "unknown" }], "UnknownBinding", "review"],
  [[build, { ...review, harness: "audit", requires: ["other"] }], "MissingProducer", "review"],
  [[build, { ...review, id: "second", produces: "binary" }], "DuplicateProducer", "second"],
  [[build, { id: "review", tool: "compile" }], "MandatoryCheck", "review"],
  [[build, { ...review, maxAttempts: 3 }], "RetryLimit", "review"],
] as const)("block %j before setup", (route, reason, stage) => {
  const report = inspectRun(snapshot([...route]), policy, {});

  expect(report.validation).toEqual({ reason, stage });
});

test("recheck current access and consumed attempts while preserving the original profile", () => {
  const run = snapshot();

  expect(inspectRun(run, policy, {}).validation).toBeNull();
  const revoked = inspectRun(run, { ...policy, capabilities: ["read"] }, { build: 1 });

  expect(revoked.validation).toEqual({ reason: "DeniedCapability", stage: "build" });
  expect(revoked.snapshot.profile).toEqual(run.profile);
  expect(inspectRun(run, policy, { build: 2 }).validation).toEqual({
    reason: "RetryLimit",
    stage: "build",
  });
  expect(inspectRun(snapshot(stages, { denials: ["write"] }), policy, {}).validation?.reason).toBe(
    "DeniedCapability",
  );
});

test("inspect settings and diffs without loading extensions or invoking setup", () => {
  const before = snapshot();
  const after = snapshot(stages, {
    models: { variant: "fast" },
    workspace: { setup: { replace: ["prepare"] } },
    runtime: { connection: "private-account" },
  });
  const report = inspectRun(after, policy, {}, before);

  expect(report.validation?.reason).toBe("UnauthorizedSetup");
  expect(report.snapshot.values["models.variant"]).toBe("fast");
  expect(report.snapshot.origins["models.variant"]).toEqual(["project:tessera.jsonc"]);
  expect(report.changed).toContain("models.variant");
  expect(JSON.stringify(report)).not.toContain("private-account");

  const authorized = { ...policy, commands: ["prepare"] };
  expect(inspectRun(after, authorized, {}).validation).toBeNull();
  expect(
    inspectRun(
      snapshot(stages, { workspace: { setup: { replace: ["prepare --extra"] } } }),
      authorized,
      {},
    ).validation?.reason,
  ).toBe("UnauthorizedSetup");
});

test("recheck physical paths even when the allowed logical name has not changed", () => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "preflight-")));

  try {
    const root = join(temp, "project");
    const inside = join(root, "approved");
    const link = join(root, "skills");
    mkdirSync(inside, { recursive: true });
    symlinkSync(inside, link);

    const run = snapshot(stages, { paths: { skills: ["skills"] } });
    const grants = {
      ...policy,
      roots: new Map([["project", root]]),
      paths: new Map([["project:skills", inside]]),
    };

    expect(inspectRun(run, grants, {}).validation).toBeNull();
    unlinkSync(link);
    expect(inspectRun(run, grants, {}).validation?.reason).toBe("DeniedPath");

    symlinkSync(temp, link);
    expect(
      inspectRun(run, { ...grants, paths: new Map([["project:skills", temp]]) }, {}).validation
        ?.reason,
    ).toBe("DeniedPath");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("reject a substituted implementation, stale review, missing approval and missing required tool", () => {
  const substituted = snapshot(stages, { harnesses: { audit: { use: "untrusted:script" } } });
  const stale = snapshot([...stages, { id: "edit", tool: "compile" }]);

  expect(inspectRun(substituted, policy, {}).validation).toEqual({
    reason: "UnknownBinding",
    stage: "review",
  });
  expect(inspectRun(stale, policy, {}).validation).toEqual({
    reason: "MandatoryCheck",
    stage: "review",
  });

  const approvals = snapshot(stages, { policies: { approvals: ["sign"] } });
  const tools = snapshot(stages, { tools: { required: ["missing"] } });

  expect(inspectRun(approvals, policy, {}).validation).toEqual({
    reason: "MissingApproval",
    stage: "sign",
  });
  expect(inspectRun(tools, policy, {}).validation?.reason).toBe("UnknownBinding");
});

test("do not treat automated checks as human review or permit an empty active route", () => {
  const human = snapshot(stages, { evaluation: { humanReview: true } });
  expect(inspectRun(human, policy, {}).validation?.reason).toBe("MandatoryCheck");

  const bindings = new Map(policy.bindings);
  bindings.set("decision:sign", { checks: ["review"], capabilities: [] });
  const signed = snapshot([build, { id: "approve", decision: "sign" }], {
    evaluation: { humanReview: true },
    policies: { approvals: ["sign"] },
  });

  expect(inspectRun(signed, { ...policy, bindings }, {}).validation).toBeNull();

  const inactive = snapshot([{ ...build, enabled: false }]);
  expect(inspectRun(inactive, { ...policy, requiredChecks: [] }, {}).validation?.reason).toBe(
    "EmptyRoute",
  );
});

test("deny a directly selected tool even when all manifest capabilities are granted", () => {
  const run = snapshot(stages, { denials: ["compile"] });

  expect(inspectRun(run, policy, {}).validation).toEqual({
    reason: "DeniedCapability",
    stage: "build",
  });
});
