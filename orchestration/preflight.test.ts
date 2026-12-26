import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "effect";
import { expect, test } from "vitest";
import { resolveConfiguration } from "../workspace/configuration.ts";
import { resolveRun } from "./settings.ts";
import { inspectHostBudget, inspectRun, type Policy } from "./preflight.ts";

/** Observe the first preflight rejection. */
type ValidationReason =
  /** Reason reported for the rejected run. */
  | string
  /** The inspected run has no rejection at this position. */
  | undefined;

const build = {
  id: "build",
  tool: "compile",
  produces: "binary",
};

const review = {
  id: "review",
  harness: "audit",
  requires: ["binary"],
};

const stages = [build, review];

const policy: Policy = {
  bindings: new Map([
    [
      "orchestrator:linear",
      {
        capabilities: [],
      },
    ],
    [
      "tool:compile",
      {
        capabilities: ["write"],
      },
    ],
    [
      "harness:audit",
      {
        capabilities: ["read"],
        checks: ["review"],
      },
    ],
  ]),
  capabilities: ["read", "write", "setup"],
  requiredChecks: ["review"],
  maxAttempts: 2,
  commands: [],
  roots: new Map(),
  paths: new Map(),
};

/** Resolve a test run from project stages and overrides, throwing on failure. */
function snapshot(route: object[] = stages, extra: object = {}) {
  const config = {
    version: 1,
    defaultProfile: "local",
    profiles: {
      local: {
        orchestrator: {
          use: "linear",
          maxAttempts: 2,
        },
        stages: route,
      },
    },
    ...extra,
  };

  const files = new Map([["tessera.jsonc", JSON.stringify(config)]]);

  const decoded = Result.getOrThrow(resolveConfiguration(files));

  /** Copy one decoded source and mark it as a project layer. */
  function markProjectSource(source: NonNullable<typeof decoded>[number]) {
    return {
      ...source,
      kind: "project" as const,
    };
  }

  /** Convert all decoded configuration sources into project layers for run resolution. */
  function buildProjectLayers() {
    return decoded.map(markProjectSource);
  }

  const layers = buildProjectLayers();

  return Result.getOrThrow(resolveRun(layers, {}));
}

test.each([
  [[review], "MissingProducer", "review"],
  [
    [
      {
        ...build,
        enabled: false,
      },
      review,
    ],
    "InactiveProducer",
    "review",
  ],
  [[review, build], "InvalidOrder", "review"],
  [
    [
      {
        ...build,
        requires: ["report"],
      },
      {
        ...review,
        produces: "report",
      },
    ],
    "Cycle",
    "build",
  ],
  [
    [
      build,
      {
        ...review,
        enabled: false,
      },
    ],
    "MandatoryCheck",
    "review",
  ],
  [
    [
      build,
      {
        ...review,
        harness: "unknown",
      },
    ],
    "UnknownBinding",
    "review",
  ],
  [
    [
      build,
      {
        ...review,
        harness: "audit",
        requires: ["other"],
      },
    ],
    "MissingProducer",
    "review",
  ],
  [
    [
      build,
      {
        ...review,
        id: "second",
        produces: "binary",
      },
    ],
    "DuplicateProducer",
    "second",
  ],
  [
    [
      build,
      {
        id: "review",
        tool: "compile",
      },
    ],
    "MandatoryCheck",
    "review",
  ],
  [
    [
      build,
      {
        ...review,
        maxAttempts: 3,
      },
    ],
    "RetryLimit",
    "review",
  ],
] as const)(
  "block %j before setup",
  /** Block routes with dependency, binding, review, or attempt violations before setup. */
  function blockInvalidRoutes(route, reason, stage) {
    const report = inspectRun(snapshot([...route]), policy, {});

    expectValidationDetails(report.validation, {
      reason,
      stage,
    });
  },
);

/**
 * Compare the full validation failure reported before launch.
 * @param observed - Validation result.
 * @param expected - Required failure details.
 * @returns Nothing; a mismatch fails the test.
 */
function expectValidationDetails(
  observed: ReturnType<typeof inspectRun>["validation"],
  expected: unknown,
) {
  expect(observed).toEqual(expected);
}

test(
  "recheck current access and consumed attempts while preserving the original profile",
  /** Reevaluate current permissions and consumed attempts without changing the original profile. */
  function recheckAccessAndAttempts() {
    const run = snapshot();

    expectValidLaunch(inspectRun(run, policy, {}).validation, null);

    const revoked = inspectRun(
      run,
      {
        ...policy,
        capabilities: ["read"],
      },
      {
        build: 1,
      },
    );

    expectRevokedWrite(
      revoked,
      {
        reason: "DeniedCapability",
        stage: "build",
      },
      run.profile,
    );

    expectValidationDetails(
      inspectRun(run, policy, {
        build: 2,
      }).validation,
      {
        reason: "RetryLimit",
        stage: "build",
      },
    );

    expectPreflightReason(
      inspectRun(
        snapshot(stages, {
          denials: ["write"],
        }),
        policy,
        {},
      ).validation?.reason,
      "DeniedCapability",
    );

    /** Revoking writes must not mutate the frozen profile. */
    function expectRevokedWrite(
      observed: typeof revoked,
      expectedDenial: unknown,
      expectedProfile: unknown,
    ) {
      expect(observed.validation).toEqual(expectedDenial);
      expect(observed.snapshot.profile).toEqual(expectedProfile);
    }
  },
);

/**
 * Require preflight to accept the selected run.
 * @param observed - Validation result.
 * @param expected - Absence of a validation failure.
 * @returns Nothing; a mismatch fails the test.
 */
function expectValidLaunch(observed: ReturnType<typeof inspectRun>["validation"], expected: null) {
  expect(observed).toBe(expected);
}

/**
 * Check the reason given for refusing the proposed run.
 * @param observed - Reported validation reason.
 * @param expected - Required reason.
 * @returns Nothing; a mismatch fails the test.
 */
function expectPreflightReason(observed: ValidationReason, expected: string) {
  expect(observed).toBe(expected);
}

test(
  "inspect settings and diffs without loading extensions or invoking setup",
  /** Inspect setting changes and setup permissions without loading extensions or running setup. */
  function inspectChangesWithoutExecution() {
    const before = snapshot();

    const after = snapshot(stages, {
      models: {
        variant: "fast",
      },
      workspace: {
        setup: {
          replace: ["prepare"],
        },
      },
      runtime: {
        connection: "private-account",
      },
    });

    const report = inspectRun(after, policy, {}, before);

    const expectedPreviewWithoutExecution = {
      reason: "UnauthorizedSetup",
      variant: "fast",
      origins: ["project:tessera.jsonc"],
      changed: "models.variant",
    };

    expectPreviewWithoutExecution(report, expectedPreviewWithoutExecution);

    expectConnectionAccountHidden(JSON.stringify(report), "private-account");

    const authorized = {
      ...policy,
      commands: ["prepare"],
    };

    expectValidLaunch(inspectRun(after, authorized, {}).validation, null);

    expectPreflightReason(
      inspectRun(
        snapshot(stages, {
          workspace: {
            setup: {
              replace: ["prepare --extra"],
            },
          },
        }),
        authorized,
        {},
      ).validation?.reason,
      "UnauthorizedSetup",
    );

    /** A denied setup preview still reports the changed variant and its source. */
    function expectPreviewWithoutExecution(
      observed: typeof report,
      expected: typeof expectedPreviewWithoutExecution,
    ) {
      expect(observed.validation?.reason).toBe(expected.reason);
      expect(observed.snapshot.values["models.variant"]).toBe(expected.variant);
      expect(observed.snapshot.origins["models.variant"]).toEqual(expected.origins);
      expect(observed.changed).toContain(expected.changed);
    }
  },
);

/** The serialized report omits the private runtime account name. */
function expectConnectionAccountHidden(observed: string, expected: string) {
  expect(observed).not.toContain(expected);
}

test(
  "recheck physical paths even when the allowed logical name has not changed",
  /** Revalidate the physical skills path even when its logical name stays unchanged. */
  function recheckSkillsLinkTarget() {
    const temp = realpathSync(mkdtempSync(join(tmpdir(), "preflight-")));

    try {
      const root = join(temp, "project");

      const inside = join(root, "approved");

      const link = join(root, "skills");

      mkdirSync(inside, {
        recursive: true,
      });

      symlinkSync(inside, link);

      const run = snapshot(stages, {
        paths: {
          skills: ["skills"],
        },
      });

      const grants = {
        ...policy,
        roots: new Map([["project", root]]),
        paths: new Map([["project:skills", inside]]),
      };

      expectValidLaunch(inspectRun(run, grants, {}).validation, null);

      unlinkSync(link);

      expectPreflightReason(inspectRun(run, grants, {}).validation?.reason, "DeniedPath");

      symlinkSync(temp, link);

      expectPreflightReason(
        inspectRun(
          run,
          {
            ...grants,
            paths: new Map([["project:skills", temp]]),
          },
          {},
        ).validation?.reason,
        "DeniedPath",
      );
    } finally {
      rmSync(temp, {
        recursive: true,
        force: true,
      });
    }
  },
);

test(
  "reject a substituted implementation, stale review, missing approval and missing required tool",
  /** Reject harness substitutions, stale reviews, missing approvals, and unavailable required tools. */
  function rejectUnsatisfiedRunRequirements() {
    const substituted = snapshot(stages, {
      harnesses: {
        audit: {
          use: "untrusted:script",
        },
      },
    });

    const stale = snapshot([
      ...stages,
      {
        id: "edit",
        tool: "compile",
      },
    ]);

    expectValidationDetails(inspectRun(substituted, policy, {}).validation, {
      reason: "UnknownBinding",
      stage: "review",
    });

    expectValidationDetails(inspectRun(stale, policy, {}).validation, {
      reason: "MandatoryCheck",
      stage: "review",
    });

    const approvals = snapshot(stages, {
      policies: {
        approvals: ["sign"],
      },
    });

    const tools = snapshot(stages, {
      tools: {
        required: ["missing"],
      },
    });

    expectValidationDetails(inspectRun(approvals, policy, {}).validation, {
      reason: "MissingApproval",
      stage: "sign",
    });

    expectPreflightReason(inspectRun(tools, policy, {}).validation?.reason, "UnknownBinding");
  },
);

test(
  "do not treat automated checks as human review or permit an empty active route",
  /** Require a decision for human review and at least one active stage. */
  function requireHumanReviewAndStages() {
    const human = snapshot(stages, {
      evaluation: {
        humanReview: true,
      },
    });

    expectPreflightReason(inspectRun(human, policy, {}).validation?.reason, "MandatoryCheck");

    const bindings = new Map(policy.bindings);

    bindings.set("decision:sign", {
      checks: ["review"],
      capabilities: [],
    });

    const signed = snapshot(
      [
        build,
        {
          id: "approve",
          decision: "sign",
        },
      ],
      {
        evaluation: {
          humanReview: true,
        },
        policies: {
          approvals: ["sign"],
        },
      },
    );

    expectValidLaunch(
      inspectRun(
        signed,
        {
          ...policy,
          bindings,
        },
        {},
      ).validation,
      null,
    );

    const inactive = snapshot([
      {
        ...build,
        enabled: false,
      },
    ]);

    expectPreflightReason(
      inspectRun(
        inactive,
        {
          ...policy,
          requiredChecks: [],
        },
        {},
      ).validation?.reason,
      "EmptyRoute",
    );
  },
);

/** Name the limits that a repository host accounts for. */
const hostMeasures = ["calls", "tokens"];

/** Require the inspection to report exactly this outcome. */
function expectHostBudget(observed: unknown, expected: unknown) {
  expect(observed).toEqual(expected);
}

test.each([
  {
    cost: 1,
  },
  {
    duration: 1000,
  },
])(
  "block a host budget that sets the unmeasured limit %o",
  /** A limit that nobody measures names the stage that set it. */
  function blockUnmeasuredLimit(budget) {
    expectHostBudget(inspectHostBudget(budget, "lookup", hostMeasures), {
      reason: "UnmeasurableBudget",
      stage: "lookup",
    });
  },
);

test.each([
  [
    "measured calls and tokens",
    {
      calls: 1,
      tokens: 1,
    },
  ],
  ["no limit", {}],
])(
  "let a host budget with %s pass",
  /** Adding an unmeasured limit blocks, so only that addition can be the cause. */
  function passMeasuredLimits(_name, budget) {
    const limited = {
      ...budget,
      cost: 1,
    };

    expectHostBudget(inspectHostBudget(limited, "lookup", hostMeasures), {
      reason: "UnmeasurableBudget",
      stage: "lookup",
    });

    expectHostBudget(inspectHostBudget(budget, "lookup", hostMeasures), null);
  },
);

/** Refuse a run for a tool that this host cannot run. */
function unavailableRefusal(stage: string) {
  return {
    reason: "UnavailableTool",
    stage,
  };
}

/** Inspect a run on a host that reports these tool names as unavailable. */
function inspectWithout(
  run: ReturnType<typeof snapshot>,
  names: readonly string[],
  grants: Policy = policy,
) {
  return inspectRun(
    run,
    {
      ...grants,
      unavailable: new Set(names),
    },
    {},
  );
}

/** Ask for these optional tools and no required one. */
function optionalTools(names: readonly string[]) {
  return {
    tools: {
      optional: names,
    },
  };
}

/** Compare the refusal and the named gaps of one inspection together. */
function expectAvailability(report: ReturnType<typeof inspectRun>, expected: unknown) {
  const observed = {
    validation: report.validation,
    gaps: report.gaps,
  };

  expect(observed).toStrictEqual(expected);
}

/** Add one more registered tool beside the default one of the build stage. */
function withSecondTool(): Policy {
  const bindings = new Map(policy.bindings);

  bindings.set("tool:other-compile", {
    capabilities: ["write"],
  });

  return {
    ...policy,
    bindings,
  };
}

test.each([
  {
    title: "a required tool",
    settings: {
      tools: {
        required: ["compile"],
      },
    },
    name: "compile",
    stage: "tools",
  },
  {
    title: "the tool of a stage",
    settings: {},
    name: "compile",
    stage: "build",
  },
])(
  "refuse a run when $title is unavailable",
  /** The refusal names the place that asked for the tool. */
  function refuseUnavailableTool({ settings, name, stage }) {
    const report = inspectWithout(snapshot(stages, settings), [name]);

    expectAvailability(report, {
      validation: unavailableRefusal(stage),
      gaps: [],
    });
  },
);

test(
  "name an unavailable optional tool as a gap and change nothing else of the plan",
  /** An optional tool that the host cannot run blocks nothing. */
  function reportOptionalGap() {
    const run = snapshot(stages, optionalTools(["screenshot"]));

    const complete = inspectRun(run, policy, {});

    const report = inspectWithout(run, ["screenshot"]);

    expectWholeInspection(report, {
      ...complete,
      validation: null,
      gaps: ["screenshot"],
    });
  },
);

/** The inspection is exactly this one. */
function expectWholeInspection(observed: ReturnType<typeof inspectRun>, expected: unknown) {
  expect(observed).toStrictEqual(expected);
}

test(
  "ignore an unavailable name that the run never asks for",
  /** An unknown name neither refuses the run nor becomes a gap. */
  function ignoreUnknownName() {
    const report = inspectWithout(snapshot(), ["unknown"]);

    expectAvailability(report, {
      validation: null,
      gaps: [],
    });
  },
);

test(
  "refuse a required check whose only tool is a gap",
  /** A tool that cannot run never satisfies a required check. */
  function refuseUncheckedRun() {
    const bindings = new Map(policy.bindings);

    bindings.set("tool:screenshot", {
      capabilities: [],
      checks: ["visual"],
    });

    const run = snapshot(stages, optionalTools(["screenshot"]));

    const report = inspectWithout(run, ["screenshot"], {
      ...policy,
      bindings,
      requiredChecks: ["review", "visual"],
    });

    expectAvailability(report, {
      validation: {
        reason: "MandatoryCheck",
        stage: "visual",
      },
      gaps: ["screenshot"],
    });
  },
);

test(
  "report no gaps on a host that names no unavailable tool",
  /** A policy without the field inspects as before. */
  function reportNoGaps() {
    const report = inspectRun(snapshot(stages, optionalTools(["screenshot"])), policy, {});

    expectAvailability(report, {
      validation: null,
      gaps: [],
    });
  },
);

test(
  "refuse an unavailable default tool although another registered tool is available",
  /** No other registration replaces the tool that a stage resolves to. */
  function refuseWithoutFallback() {
    const report = inspectWithout(snapshot(), ["compile"], withSecondTool());

    expectAvailability(report, {
      validation: unavailableRefusal("build"),
      gaps: [],
    });
  },
);

test(
  "run another tool that a stage names while the first one is unavailable",
  /** A stage that names its tool does not depend on the unavailable one. */
  function acceptNamedTool() {
    const route = [
      {
        ...build,
        tool: "other-compile",
      },
      review,
    ];

    const report = inspectWithout(snapshot(route), ["compile"], withSecondTool());

    expectAvailability(report, {
      validation: null,
      gaps: [],
    });
  },
);

test(
  "deny a directly selected tool even when all manifest capabilities are granted",
  /** Honor an explicit tool denial despite grants for all its capabilities. */
  function enforceExplicitToolDenial() {
    const run = snapshot(stages, {
      denials: ["compile"],
    });

    expectValidationDetails(inspectRun(run, policy, {}).validation, {
      reason: "DeniedCapability",
      stage: "build",
    });
  },
);
