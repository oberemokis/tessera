import { createHash } from "node:crypto";
import { Effect, Result } from "effect";
import { expect, it } from "vitest";
import { discoverSkills } from "../agents/skills.ts";
import { resolveRun, type Layer } from "../orchestration/settings.ts";
import { assemble, type Plan } from "./packet.ts";
import { failedReply } from "./reply.ts";
import type { Access, Need } from "./retrieval.ts";

const scope = {
  root: "/workspace",
  actorId: "ACTOR-dev",
  projectId: "PROJECT-a",
  snapshot: "tree",
  stage: "check",
  execution: "exec",
  role: "developer",
};
const texts = new Map<string, string>();
function item(id: string, text: string, required = true): Need {
  const digest = createHash("sha256").update(text).digest("hex");
  texts.set(digest, text);

  return { id, kind: "artifact", required, ref: { ownerId: "ACTOR-dev", digest } };
}
const privateNote = item("private", "restricted notes");
const evidence = item("report", "verified report");
const access: Access = {
  allow: (who, need) => Effect.succeed(who.role === "developer" || need.id !== "private"),
  readArtifact: (_, ref) => Effect.succeed(Buffer.from(texts.get(ref.digest) ?? "")),
};
const catalog = Result.getOrThrow(
  discoverSkills(new Map([["project", new Map([["protocol/SKILL.md", "Preserve evidence"]])]])),
);
const base: Plan = {
  scope,
  model: "large",
  window: 4096,
  output: 256,
  tools: 128,
  measure: (text) => Buffer.byteLength(text),
  pins: () => [{ id: "objective", text: "Check Δ" }],
  needs: [evidence],
  settings: () => ({ values: {}, origins: {} }),
  skills: {
    catalog,
    request: {
      harness: "audit",
      task: "change",
      paths: [],
      imports: [],
      tools: [],
      majors: new Map(),
      required: ["project:skill/protocol"],
      packs: [],
      manual: [],
      requested: [],
      budget: 1024,
    },
  },
};

function run(plan: Partial<Plan> = {}, turn?: string) {
  return Effect.runPromise(assemble({ ...base, ...plan }, access, undefined, turn));
}

async function ready(plan: Partial<Plan> = {}, turn?: string) {
  const result = await run(plan, turn);
  if (!result.ready) throw Error(JSON.stringify(result.gaps));

  return result;
}

it("reserve output and tools before optional evidence and stop one byte below the mandatory boundary", async () => {
  const full = await ready();
  const window = Buffer.byteLength(full.payload) + base.tools + base.output;
  const extra = item("extra", "optional", false);
  const exact = await ready({ window, model: "small", needs: [extra, evidence] });

  expect(exact.payload).toContain("Check Δ");
  expect(exact.payload).toContain("Preserve evidence");
  expect(exact.payload).toContain("verified report");
  expect(exact.payload).not.toContain("optional");
  expect(exact.manifest.omitted).toContainEqual({ id: "extra", reason: "Budget" });
  expect(exact.manifest.model).toBe("small");

  const blocked = await run({ window: window - 1, model: "small" });
  expect(blocked).toMatchObject({ ready: false, gaps: [{ reason: "Budget" }] });
  expect(blocked).not.toHaveProperty("payload");
});

it("rank optional excerpts in plan order and explain duplicate omissions", async () => {
  const first = item("first", "first choice", false);
  const duplicate = item("copy", "first choice", false);
  const later = item("later", "less important", false);
  const one = await ready({ needs: [first] });
  const window = Buffer.byteLength(one.payload) + base.output + base.tools;
  const result = await ready({ window, needs: [first, duplicate, later] });

  expect(result.manifest.omitted).toEqual([
    { id: "copy", reason: "Duplicate" },
    { id: "later", reason: "Budget" },
  ]);
  expect(result.payload).toBe(one.payload);
});

it("rebuild for the reviewer without developer history and block missing mandatory evidence", async () => {
  const developer = await ready({ needs: [privateNote] });
  expect(developer.payload).toContain("restricted notes");

  const reviewer = { ...scope, role: "reviewer" };
  const restricted = await run({ scope: reviewer, needs: [privateNote] });
  expect(restricted).toMatchObject({ ready: false, gaps: [{ id: "private", reason: "Denied" }] });
  expect(JSON.stringify(restricted)).not.toContain("restricted notes");

  const clean = await ready({
    scope: reviewer,
    needs: [{ ...privateNote, required: false }, evidence],
  });
  expect(clean.session).toBe("fresh");
  expect(clean.payload).toContain("verified report");
  expect(JSON.stringify(clean)).not.toContain("restricted notes");
});

function settings(privateProject: boolean) {
  const project: Layer = {
    kind: "project",
    file: "project.jsonc",
    config: {
      version: 1,
      defaultProfile: "main",
      profiles: {
        main: {
          orchestrator: { use: "lead", maxAttempts: 2 },
          stages: [{ id: "check", harness: "audit" }],
          settings: { output: { responseLength: "standard" } },
        },
      },
    },
  };
  const agent: Layer = {
    kind: "agent",
    file: "review.jsonc",
    config: { version: 1, output: { responseLength: "detailed" } },
  };
  const local: Layer = {
    kind: "private",
    file: "local.jsonc",
    config: { version: 1, output: { responseLength: "short" } },
  };

  return (role: string) => {
    const layers = [project];
    if (role === "reviewer") layers.push(agent);
    if (privateProject) layers.push(local);

    return Result.getOrThrow(resolveRun(layers, {}));
  };
}

it("resolve workspace, reviewer and private project settings for each recipient", async () => {
  for (const role of ["developer", "reviewer"]) {
    const target = { ...scope, role };
    const normal = await ready({ scope: target, settings: settings(false) });
    const local = await ready({ scope: target, settings: settings(true) });

    expect(normal.reply.length).toBe(role === "reviewer" ? "detailed" : "standard");
    expect(local.reply).toMatchObject({ length: "short", source: "private:local.jsonc" });
  }
});

it("reject an unknown preference with its original source even under a turn override", async () => {
  const key = "output.responseLength";
  const invalid = () => ({ values: { [key]: "tiny" }, origins: { [key]: ["private:bad.jsonc"] } });

  expect(await run({ settings: invalid }, "short")).toMatchObject({
    ready: false,
    gaps: [{ reason: "ResponseLength", source: "private:bad.jsonc" }],
  });
});

it("keep the full deliverable and structured handoff outside the short chat summary", async () => {
  const packet = await ready();
  const report = "details ".repeat(500);
  const handoff = { failed: ["tests"], next: "repair" };
  const result = failedReply(packet.reply, {
    check: "tests",
    blocker: "database offline",
    reference: "report:42",
    report,
    handoff,
  });

  expect(result.message).toBe("tests failed: database offline. Full report: report:42");
  expect(result.handoff).toEqual(handoff);
  expect(result.report).toBe(report);
});

it("change only the current reply without persisting the explicit request", async () => {
  const once = await ready({}, "detailed");
  const next = await ready();

  expect(once.payload).toContain("trade-offs");
  expect(next.reply.length).toBe("short");
  expect(next.payload).not.toContain("trade-offs");
  expect(next.payload).toContain("blockers");
});

it("exclude private pin metadata and stop on ambiguous or unmeasurable input", async () => {
  const plan = { pins: () => [{ id: "task", text: "keep", privateMetadata: "not for dispatch" }] };
  const packet = await ready(plan);

  expect(packet.payload).not.toContain("privateMetadata");
  expect(await run({ pins: () => [{ id: "report", text: "collision" }] })).toMatchObject({
    ready: false,
  });
  expect(await run({ measure: () => NaN })).toMatchObject({ ready: false });
  expect(await run({ tools: -1 })).toMatchObject({ ready: false });
  expect(await run({}, "tiny")).toMatchObject({ ready: false, gaps: [{ source: "turn" }] });
});

it("reselect mandatory skills rather than silently dropping a missing protocol", async () => {
  const result = await run({ skills: { ...base.skills, catalog: new Map() } });

  expect(result).toMatchObject({
    ready: false,
    gaps: [{ id: "project:skill/protocol", reason: "MissingSkill" }],
  });
  expect(result).not.toHaveProperty("payload");
});
