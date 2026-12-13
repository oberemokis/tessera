import { Result } from "effect";
import { expect, test } from "vitest";
import { discoverSkills } from "./skills.ts";
import { selectSkills, type Request } from "./selection.ts";

const protocol = "project:skill/protocol";
const rules = "project:skill/rules";
const legacy = "personal:skill/rules";
const base: Request = {
  stage: "review",
  role: "correctness",
  harness: "audit",
  task: "change",
  paths: ["src/app.ts"],
  imports: ["effect"],
  majors: new Map([["effect", 4]]),
  tools: [],
  budget: 1024,
  native: new Map(),
  requested: [],
  manual: [],
  packs: [[rules, legacy]],
  required: [protocol],
};

function sources() {
  return new Map([
    ["protocol/SKILL.md", "Shared"],
    ["rules/SKILL.md", "Review"],
    [
      "rules/skill.jsonc",
      `{// local
 "activation":"automatic","dependencies":["${protocol}"],"majors":{"effect":4},
 "references":{"correctness":["references/check.md"],"design":["references/design.md"]},}`,
    ],
    ["rules/references/check.md", "Check races"],
    ["rules/references/design.md", "Design"],
    ["rules/scripts/run.sh", "never inject"],
    ["other/SKILL.md", "Unrelated"],
  ]);
}

function select(request: Partial<Request> = {}, files = sources()) {
  const personal = new Map([
    ["rules/SKILL.md", "Legacy"],
    ["rules/skill.jsonc", '{"activation":"automatic","majors":{"effect":3}}'],
  ]);
  const catalog = Result.getOrThrow(
    discoverSkills(
      new Map([
        ["project", files],
        ["personal", personal],
      ]),
    ),
  );

  return selectSkills(catalog, { ...base, ...request });
}

test("compose only shared and role-specific guidance for the installed major", () => {
  const plan = Result.getOrThrow(select());

  expect(plan.instructions).toBe("Shared\n\nReview\n\nCheck races");
  expect(plan.selected).toEqual([
    { id: protocol, reason: "required" },
    { id: rules, reason: "automatic" },
  ]);
  expect(plan.excluded).toContainEqual({ id: legacy, reason: "IncompatibleMajor" });
  expect(plan.bytes).toBe(Buffer.byteLength(plan.instructions));
});

test("native text consumes budget once and cannot authorize scripts", () => {
  const native = new Map([[rules, "Review"]]);
  const plan = Result.getOrThrow(select({ native }));

  expect(plan.instructions).toBe("Shared\n\nCheck races");
  expect(plan.bytes).toBe(Buffer.byteLength("Shared\n\nReview\n\nCheck races"));
  expect(JSON.stringify(plan)).not.toContain("run.sh");
  expect(select({ native, budget: plan.bytes - 1 })).toMatchObject({
    failure: { reason: "Budget" },
  });
  expect(select({ native: new Map([[rules, "old"]]) })).toMatchObject({
    failure: { reason: "NativeMismatch" },
  });
});

test("report the exact missing source and affected stage", () => {
  const files = sources();
  files.delete("protocol/SKILL.md");

  expect(select({}, files)).toMatchObject({
    failure: { stage: "review", id: protocol, reason: "MissingSkill" },
  });
});

test.each([
  [{ activation: "disabled" }, "Disabled"],
  [{ dependencies: [rules] }, "Cycle"],
  [{ dependencies: ["project:skill/lost"] }, "MissingSkill"],
  [{ conflicts: [protocol] }, "Conflict"],
  [{ tools: ["shell"] }, "MissingTool"],
  [{ majors: { effect: 3 } }, "IncompatibleMajor"],
  [{ references: { correctness: ["references/missing.md"] } }, "MissingReference"],
])("block required conflicts %j", (manifest, reason) => {
  const files = sources();
  files.set("rules/skill.jsonc", JSON.stringify(manifest));

  expect(select({ required: [protocol, rules] }, files)).toMatchObject({ failure: { reason } });
});

test.each(["manual", "onDemand", "recommended"] as const)(
  "keep %s dormant until selected",
  (activation) => {
    const files = sources();
    files.set("rules/skill.jsonc", JSON.stringify({ activation }));

    expect(Result.getOrThrow(select({}, files)).instructions).toBe("Shared");
    const action = activation === "manual" ? { manual: [rules] } : { requested: [rules] };
    expect(Result.getOrThrow(select(action, files)).instructions).toBe("Shared\n\nReview");
  },
);

test.each([
  '{"activation":"automatic","activation":"disabled"}',
  '{"unknown":1}',
  '{"activation":}',
  '{"references":{"correctness":["scripts/run.sh"]}}',
])("reject malformed or unsafe manifests %s", (text) => {
  const files = sources();
  files.set("rules/skill.jsonc", text);

  expect(discoverSkills(new Map([["project", files]]))).toMatchObject({
    failure: { id: rules, reason: "InvalidManifest" },
  });
});

test("resolve dependencies first and enforce their exact versions and shared options", () => {
  const files = sources();
  files.set(
    "rules/skill.jsonc",
    JSON.stringify({
      activation: "required",
      dependencies: [protocol],
      versions: { [protocol]: "2" },
      options: { format: "short" },
    }),
  );

  const request = { required: [] };
  expect(select(request, files)).toMatchObject({
    failure: { id: protocol, reason: "VersionConflict" },
  });

  files.set("protocol/skill.jsonc", '{"version":"2","options":{"format":"long"}}');
  expect(select(request, files)).toMatchObject({ failure: { reason: "Conflict" } });

  files.set("protocol/skill.jsonc", '{"version":"2"}');
  const plan = Result.getOrThrow(select(request, files));
  expect(plan.instructions).toBe("Shared\n\nReview");
  expect(plan.selected[0]).toEqual({ id: protocol, reason: `dependency:${rules}` });
});

test("a dependency cannot silently activate a manual skill", () => {
  const files = sources();
  files.set("protocol/skill.jsonc", '{"activation":"manual"}');

  expect(select({ required: [] }, files)).toMatchObject({
    failure: { id: protocol, reason: "ManualRequired" },
  });
  expect(Result.getOrThrow(select({ manual: [protocol] }, files)).instructions).toContain("Shared");
});

test("filter automatic skills by stage facts and reject unrelated native injection", () => {
  const files = sources();
  files.set(
    "rules/skill.jsonc",
    JSON.stringify({
      activation: "automatic",
      harnesses: ["audit"],
      tasks: ["change"],
      roles: ["correctness"],
      stages: ["review"],
      paths: ["src"],
      imports: ["effect"],
    }),
  );

  expect(Result.getOrThrow(select({}, files)).instructions).toContain("Review");
  for (const change of [
    { paths: ["src-old/app.ts"] },
    { imports: [] },
    { stage: "build" },
    { role: "design" },
    { task: "plan" },
    { harness: "edit" },
  ]) {
    expect(Result.getOrThrow(select(change, files)).instructions).toBe("Shared");
  }

  expect(select({ native: new Map([[legacy, "Legacy"]]) }, files)).toMatchObject({
    failure: { id: legacy, reason: "NativeMismatch" },
  });
});
