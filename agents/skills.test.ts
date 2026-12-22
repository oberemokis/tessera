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

/** Build project skill files with shared guidance, review references, and a sample script. */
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

/** Select project and personal skills with optional overrides, throwing if discovery fails. */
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

  return selectSkills(catalog, {
    ...base,
    ...request,
  });
}

test(
  "compose only shared and role-specific guidance for the installed major",
  /** Selection combines shared and role-specific guidance compatible with the installed major version. */
  function composeVersionCompatibleGuidance() {
    const plan = Result.getOrThrow(select());

    const expectedCompatibleGuidance = {
      instructions: "Shared\n\nReview\n\nCheck races",
      selected: [
        {
          id: protocol,
          reason: "required",
        },
        {
          id: rules,
          reason: "automatic",
        },
      ],
      excluded: {
        id: legacy,
        reason: "IncompatibleMajor",
      },
    };

    expectCompatibleGuidance(plan, expectedCompatibleGuidance);

    expectInstructionByteCount(plan.bytes, Buffer.byteLength(plan.instructions));

    /** Check instruction order, required skills and the incompatible version together. */
    function expectCompatibleGuidance(
      observed: typeof plan,
      expected: typeof expectedCompatibleGuidance,
    ) {
      expect(observed.instructions).toBe(expected.instructions);
      expect(observed.selected).toEqual(expected.selected);
      expect(observed.excluded).toContainEqual(expected.excluded);
    }
  },
);

/** The plan reports the instructions' exact UTF-8 byte length. */
function expectInstructionByteCount(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

test(
  "native text consumes budget once and cannot authorize scripts",
  /** Selection counts native guidance once against the byte budget and excludes scripts. */
  function countNativeTextOnce() {
    const native = new Map([[rules, "Review"]]);

    const plan = Result.getOrThrow(
      select({
        native,
      }),
    );

    expectNativeReviewOmitted(plan.instructions, "Shared\n\nCheck races");

    expectNativeBytesCountedOnce(plan.bytes, Buffer.byteLength("Shared\n\nReview\n\nCheck races"));

    expectScriptNameAbsent(JSON.stringify(plan), "run.sh");

    expectSelectionFailure(
      select({
        native,
        budget: plan.bytes - 1,
      }),
      {
        failure: {
          reason: "Budget",
        },
      },
    );

    expectSelectionFailure(
      select({
        native: new Map([[rules, "old"]]),
      }),
      {
        failure: {
          reason: "NativeMismatch",
        },
      },
    );
  },
);

/** Native review text leaves only shared guidance and race checks in instructions. */
function expectNativeReviewOmitted(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** The byte total counts native review text once and includes paragraph separators. */
function expectNativeBytesCountedOnce(observed: number, expected: number) {
  expect(observed).toBe(expected);
}

/** The serialized plan contains no mention of the skill's shell script. */
function expectScriptNameAbsent(observed: string, expected: string) {
  expect(observed).not.toContain(expected);
}

/**
 * Check why the requested skill set cannot be assembled.
 * @param observed - Skill selection result.
 * @param expected - Failure fields required by the scenario.
 * @returns Nothing; a mismatch fails the test.
 */
function expectSelectionFailure(observed: ReturnType<typeof select>, expected: object) {
  expect(observed).toMatchObject(expected);
}

test(
  "report the exact missing source and affected stage",
  /** Selection identifies the missing skill and the stage that needs it. */
  function identifyMissingSkillSource() {
    const files = sources();

    files.delete("protocol/SKILL.md");

    expectSelectionFailure(select({}, files), {
      failure: {
        stage: "review",
        id: protocol,
        reason: "MissingSkill",
      },
    });
  },
);

test.each([
  [
    {
      activation: "disabled",
    },
    "Disabled",
  ],
  [
    {
      dependencies: [rules],
    },
    "Cycle",
  ],
  [
    {
      dependencies: ["project:skill/lost"],
    },
    "MissingSkill",
  ],
  [
    {
      conflicts: [protocol],
    },
    "Conflict",
  ],
  [
    {
      tools: ["shell"],
    },
    "MissingTool",
  ],
  [
    {
      majors: {
        effect: 3,
      },
    },
    "IncompatibleMajor",
  ],
  [
    {
      references: {
        correctness: ["references/missing.md"],
      },
    },
    "MissingReference",
  ],
])(
  "block required conflicts %j",
  /** Selection rejects required skills with conflicts, missing prerequisites, disabled activation, or dependency cycles. */
  function rejectUnusableRequiredSkills(manifest, reason) {
    const files = sources();

    files.set("rules/skill.jsonc", JSON.stringify(manifest));

    expectSelectionFailure(
      select(
        {
          required: [protocol, rules],
        },
        files,
      ),
      {
        failure: {
          reason,
        },
      },
    );
  },
);

/** Ask for the rules skill through the manual override. */
function manualSelection() {
  return {
    manual: [rules],
  };
}

/** Activate the rules skill through the ordinary request list. */
function requestedSelection() {
  return {
    requested: [rules],
  };
}

test.each(["manual", "onDemand", "recommended"] as const)(
  "keep %s dormant until selected",

  /** Manual, on-demand, and recommended skills wait for explicit selection. */
  function deferUnrequestedSkills(activation) {
    const files = sources();

    files.set(
      "rules/skill.jsonc",
      JSON.stringify({
        activation,
      }),
    );

    expectSharedGuidanceOnly(Result.getOrThrow(select({}, files)).instructions, "Shared");

    const action = activation === "manual" ? manualSelection() : requestedSelection();

    expectExplicitReviewGuidance(
      Result.getOrThrow(select(action, files)).instructions,
      "Shared\n\nReview",
    );
  },
);

/** Without explicit selection, the plan includes only shared instructions. */
function expectSharedGuidanceOnly(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Explicit selection adds review guidance after the shared instructions. */
function expectExplicitReviewGuidance(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

test.each([
  '{"activation":"automatic","activation":"disabled"}',
  '{"unknown":1}',
  '{"activation":}',
  '{"references":{"correctness":["scripts/run.sh"]}}',
])(
  "reject malformed or unsafe manifests %s",
  /** Discovery rejects duplicate keys, unknown properties, malformed syntax, and script references. */
  function rejectUnsafeSkillManifests(text) {
    const files = sources();

    files.set("rules/skill.jsonc", text);

    expectInvalidRulesManifest(discoverSkills(new Map([["project", files]])), {
      failure: {
        id: rules,
        reason: "InvalidManifest",
      },
    });
  },
);

/** Discovery flags the project rules manifest as invalid. */
function expectInvalidRulesManifest(observed: Result.Result<unknown, unknown>, expected: object) {
  expect(observed).toMatchObject(expected);
}

test(
  "resolve dependencies first and enforce their exact versions and shared options",
  /** Selection resolves dependencies first and enforces exact versions and consistent shared options. */
  function enforceDependencyRequirements() {
    const files = sources();

    files.set(
      "rules/skill.jsonc",
      JSON.stringify({
        activation: "required",
        dependencies: [protocol],
        versions: {
          [protocol]: "2",
        },
        options: {
          format: "short",
        },
      }),
    );

    const request = {
      required: [],
    };

    expectSelectionFailure(select(request, files), {
      failure: {
        id: protocol,
        reason: "VersionConflict",
      },
    });

    files.set("protocol/skill.jsonc", '{"version":"2","options":{"format":"long"}}');

    expectSelectionFailure(select(request, files), {
      failure: {
        reason: "Conflict",
      },
    });

    files.set("protocol/skill.jsonc", '{"version":"2"}');

    const plan = Result.getOrThrow(select(request, files));

    expectDependencyOrder(plan, "Shared\n\nReview", {
      id: protocol,
      reason: `dependency:${rules}`,
    });

    /** Shared guidance and its dependency must precede the dependent skill. */
    function expectDependencyOrder(
      observed: typeof plan,
      expectedInstructions: string,
      expectedFirst: unknown,
    ) {
      expect(observed.instructions).toBe(expectedInstructions);
      expect(observed.selected[0]).toEqual(expectedFirst);
    }
  },
);

test(
  "a dependency cannot silently activate a manual skill",
  /** Dependencies cannot activate manual skills without explicit selection. */
  function requireManualDependencySelection() {
    const files = sources();

    files.set("protocol/skill.jsonc", '{"activation":"manual"}');

    expectSelectionFailure(
      select(
        {
          required: [],
        },
        files,
      ),
      {
        failure: {
          id: protocol,
          reason: "ManualRequired",
        },
      },
    );

    expectSharedProtocolIncluded(
      Result.getOrThrow(
        select(
          {
            manual: [protocol],
          },
          files,
        ),
      ).instructions,
      "Shared",
    );
  },
);

/** Manually selecting the protocol includes its shared guidance. */
function expectSharedProtocolIncluded(observed: string, expected: string) {
  expect(observed).toContain(expected);
}

test(
  "filter automatic skills by stage facts and reject unrelated native injection",
  /** Selection matches automatic skills against stage context and rejects unrelated native guidance. */
  function filterAutomaticSkills() {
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

    expectAutomaticReviewGuidance(Result.getOrThrow(select({}, files)).instructions, "Review");

    for (const change of [
      {
        paths: ["src-old/app.ts"],
      },
      {
        imports: [],
      },
      {
        stage: "build",
      },
      {
        role: "design",
      },
      {
        task: "plan",
      },
      {
        harness: "edit",
      },
    ]) {
      expectMismatchedRulesExcluded(
        Result.getOrThrow(select(change, files)).instructions,
        "Shared",
      );
    }

    expectSelectionFailure(
      select(
        {
          native: new Map([[legacy, "Legacy"]]),
        },
        files,
      ),
      {
        failure: {
          id: legacy,
          reason: "NativeMismatch",
        },
      },
    );
  },
);

/** Matching stage, role, task, harness, path, and import activate review guidance. */
function expectAutomaticReviewGuidance(observed: string, expected: string) {
  expect(observed).toContain(expected);
}

/** A mismatch in any activation criterion leaves only shared guidance. */
function expectMismatchedRulesExcluded(observed: string, expected: string) {
  expect(observed).toBe(expected);
}
