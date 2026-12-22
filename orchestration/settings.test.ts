import { readFileSync } from "node:fs";
import { Result } from "effect";
import { expect, test } from "vitest";
import { resolveConfiguration } from "../workspace/configuration.ts";
import { resolveRun, type Layer } from "./settings.ts";

/** Track the declared source of the skill paths. */
type PathOrigins =
  /** Layer and file entries for the resolved paths. */
  | readonly string[]
  /** The configuration has no origin for this setting. */
  | undefined;

/** Observe the highest-priority layer for an effective setting. */
type FinalOrigin =
  /** Layer and file that supplied the final value. */
  | string
  /** No layer supplied this setting. */
  | undefined;

const spec = JSON.parse(
  readFileSync(new URL("../docs/specs/configuration.json", import.meta.url), "utf8"),
).design;

/** Build a layer, defaulting to tessera.jsonc, or throw for invalid or missing configuration. */
function layer(kind: Layer["kind"], fields: object, file = "tessera.jsonc"): Layer {
  const files = new Map([
    [
      "tessera.jsonc",
      JSON.stringify({
        version: 1,
        ...fields,
      }),
    ],
  ]);

  const [source] = Result.getOrThrow(resolveConfiguration(files));
  if (!source) {
    throw Error("Missing configuration");
  }

  return {
    kind,
    file,
    config: source.config,
  };
}

/** Build a profile with the chosen orchestrator, a two-attempt limit, and one development stage. */
function profile(use: string, id: string) {
  return {
    orchestrator: {
      use,
      maxAttempts: 2,
    },
    stages: [
      {
        id,
        harness: "development",
      },
    ],
  };
}

const project = layer("project", {
  ...spec.workspaceProfiles.example,
  evaluation: {
    checks: ["lint"],
  },
  policies: {
    permissions: ["read", "write"],
  },
  resources: {
    calls: 10,
  },
});

/** Return an API run or failure from layers and an optional profile choice. */
const launch = (layers: Layer[], choice?: string) =>
  resolveRun(layers, {
    taskType: "api",
    choice,
  });

/** Resolve an API run without an explicit profile choice or throw on failure. */
const run = (...layers: Layer[]) => Result.getOrThrow(launch(layers));

test(
  "isolate private profiles, models and budgets while retaining shared checks",
  /** Keep private profiles, models, and token budgets separate while retaining project checks. */
  function isolatePrivateRunSettings() {
    const before = JSON.stringify(project);

    /** Build a private layer with a model-specific profile, token budget, and empty checks. */
    function personal(model: string, budget: number) {
      return layer("private", {
        profiles: {
          integration: profile(model, `build-${model}`),
        },
        models: {
          variant: model,
        },
        context: {
          tokenBudget: budget,
        },
        evaluation: {
          checks: [],
        },
      });
    }

    const alice = run(project, personal("alpha", 400));

    const bob = run(project, personal("beta", 800));

    for (const [snapshot, name, budget] of [
      [alice, "alpha", 400],
      [bob, "beta", 800],
    ] as const) {
      expectPrivateOrchestrator(snapshot.profile.orchestrator.use, name);

      /** Return the identifier of the given profile stage. */
      function stageId(stage: NonNullable<typeof snapshot.profile.stages>[number]) {
        return stage.id;
      }

      /** Return stage identifiers in snapshot order. */
      function configuredStages() {
        return snapshot.profile.stages.map(stageId);
      }

      expectSingleModelBuildStage(configuredStages(), [`build-${name}`]);

      const expectedPrivateSettings = {
        variant: name,
        budget,
        checks: ["lint"],
      };

      expectPrivateSettings(snapshot, expectedPrivateSettings);

      /** Private overrides cannot replace required project checks. */
      function expectPrivateSettings(
        observed: typeof snapshot,
        expected: typeof expectedPrivateSettings,
      ) {
        expect(observed.values["models.variant"]).toBe(expected.variant);
        expect(observed.values["context.tokenBudget"]).toBe(expected.budget);
        expect(observed.values["evaluation.checks"]).toEqual(expected.checks);
      }
    }

    expectUnchangedProjectLayer(JSON.stringify(project), before);
  },
);

/** Each run uses its private profile's chosen model as orchestrator. */
function expectPrivateOrchestrator(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** Each route contains only the build stage named for its model. */
function expectSingleModelBuildStage(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

/** Resolving both runs leaves the serialized project layer unchanged. */
function expectUnchangedProjectLayer(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

test(
  "explicit selection beats mapping; edits and observations cannot redirect a run",
  /** Prefer explicit profile choices over task mappings and protect active runs from edits. */
  function prioritizeExplicitProfileChoice() {
    const active = Result.getOrThrow(launch([project], "search"));

    const edited = layer("private", {
      profiles: {
        search: profile("new", "benchmark"),
      },
    });

    expectExplicitProfile(active, "search", "explicit");

    expectMappedIntegrationProfile(run(project).name, "integration");

    expectEditedSearchOrchestrator(
      Result.getOrThrow(launch([project, edited], "search")).profile.orchestrator.use,
      "new",
    );

    expectOriginalSearchStage(active.profile.stages[0].id, "define-relevance-and-query-set");

    expectFrozenFirstStage(Object.isFrozen(active.profile.stages[0]), true);

    expectFrozenEvaluationChecks(Object.isFrozen(active.values["evaluation.checks"]), true);

    expectUnknownProfileFailure(launch([project], "missing"), {
      failure: {
        reason: "UnknownProfile",
      },
    });

    expectProfileRequiredFailure(launch([]), {
      failure: {
        reason: "ProfileRequired",
      },
    });

    /** An explicit choice takes precedence over profile defaults. */
    function expectExplicitProfile(
      observed: typeof active,
      expectedName: string,
      expectedSelection: string,
    ) {
      expect(observed.name).toBe(expectedName);
      expect(observed.selection).toBe(expectedSelection);
    }
  },
);

/** Without an explicit choice, the API task mapping selects integration. */
function expectMappedIntegrationProfile(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** A fresh search run uses the new orchestrator from the private edit. */
function expectEditedSearchOrchestrator(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** The active run keeps its first stage for defining relevance and the query set. */
function expectOriginalSearchStage(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

/** The active run freezes its first stage against edits. */
function expectFrozenFirstStage(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** The active run freezes its list of evaluation checks. */
function expectFrozenEvaluationChecks(observed: boolean, expected: boolean) {
  expect(observed).toBe(expected);
}

/** Resolution rejects the explicitly requested profile as unknown. */
function expectUnknownProfileFailure(observed: ReturnType<typeof launch>, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** With no configuration layers, resolution reports that the run requires a profile. */
function expectProfileRequiredFailure(observed: ReturnType<typeof launch>, expected: object) {
  expect(observed).toMatchObject(expected);
}

test(
  "preserve rule origins and constrain higher preferences",
  /** Trace settings to their sources and enforce limits on higher-priority preferences. */
  function traceConstrainedPreferences() {
    const global = layer("personal", {
      resources: {
        calls: 100,
      },
      policies: {
        permissions: ["read", "admin"],
      },
      general: {
        tags: {
          replace: ["a"],
        },
      },
      models: {
        variant: "global",
      },
    });

    const local = layer("private", {
      general: {
        tags: {
          extend: ["b"],
        },
      },
      models: {
        variant: "local",
      },
    });

    const resolved = run(local, global, project);

    const expectedConstrainedPreferences = {
      values: {
        "resources.calls": 10,
        "policies.permissions": ["read"],
        "general.tags": ["a", "b"],
        "models.variant": "local",
        "output.responseLength": "short",
      },
      callOrigin: ["project:tessera.jsonc"],
      modelOrigin: ["private:tessera.jsonc"],
      rejection: {
        key: "resources.calls",
        source: "personal:tessera.jsonc",
        reason: "Limit",
      },
    };

    expectConstrainedPreferences(resolved, expectedConstrainedPreferences);

    const conflict = layer(
      "parent",
      {
        skills: {
          disabled: ["review"],
        },
      },
      "rules.jsonc",
    );

    expectReviewSkillDenial(
      launch([
        project,
        layer("private", {
          skills: {
            required: ["review"],
          },
        }),
        conflict,
      ]),
      {
        failure: {
          reason: "Denied",
          sources: ["private:tessera.jsonc", "parent:rules.jsonc"],
        },
      },
    );

    /** Constrained settings retain both winning origins and the rejected override. */
    function expectConstrainedPreferences(
      observed: typeof resolved,
      expected: typeof expectedConstrainedPreferences,
    ) {
      expect(observed.values).toMatchObject(expected.values);
      expect(observed.origins["resources.calls"]).toEqual(expected.callOrigin);
      expect(observed.origins["models.variant"]).toEqual(expected.modelOrigin);
      expect(observed.rejected).toContainEqual(expected.rejection);
    }
  },
);

/** The skill denial cites the private review requirement and the parent ban. */
function expectReviewSkillDenial(observed: ReturnType<typeof launch>, expected: object) {
  expect(observed).toMatchObject(expected);
}

test(
  "resolve aliases at their declaring file and move skill roots independently",
  /** Resolve aliases relative to their declaring files and move skill roots independently. */
  function relocateSkillRoots() {
    const base = layer(
      "module",
      {
        aliases: {
          "@team": "../shared",
        },
        skills: {
          required: ["review"],
        },
      },
      "config/module.jsonc",
    );

    /** Resolve a run with the chosen skill subfolder under the team alias or throw. */
    function move(folder: string) {
      return run(
        project,
        base,
        layer("private", {
          paths: {
            skills: [`@team/${folder}`],
          },
        }),
      );
    }

    const original = move("old");

    const relocated = move("new");

    const expected = {
      original: ["project:shared/old"],
      relocated: ["project:shared/new"],
      required: ["review"],
    };

    expectIndependentSkillRoots(original, relocated, expected);

    /** Only the root moves; resolving the alias must preserve required skills. */
    function expectIndependentSkillRoots(
      before: typeof original,
      after: typeof relocated,
      paths: typeof expected,
    ) {
      expect(before.paths.skills).toEqual(paths.original);
      expect(after.paths.skills).toEqual(paths.relocated);
      expect(after.values["skills.required"]).toEqual(paths.required);
    }

    expectAliasCycleFailure(
      launch([
        project,
        layer("private", {
          aliases: {
            "@a": "@b",
            "@b": "@a",
          },
        }),
      ]),
      {
        failure: {
          reason: "InvalidPath",
        },
      },
    );
  },
);

/** Two aliases referencing each other trigger an invalid path failure. */
function expectAliasCycleFailure(observed: ReturnType<typeof launch>, expected: object) {
  expect(observed).toMatchObject(expected);
}

test(
  "exclude sensitive bindings from serialized runs and reject invalid settings",
  /** Omit sensitive bindings from serialized runs and reject invalid private settings. */
  function excludeSensitiveRunBindings() {
    const source = layer("personal", {
      runtime: {
        connection: "private-account",
      },
      instructions: {
        variables: {
          token: "private-ref",
        },
      },
    });

    const snapshot = JSON.stringify(run(project, source));

    expectRedactedBindings(snapshot, "private-account", "private-ref");

    /** Try to set a private token budget of minus one. */
    function supplyNegativeTokenBudget() {
      return layer("private", {
        context: {
          tokenBudget: -1,
        },
      });
    }

    expectNegativeBudgetRejection(Result.try(supplyNegativeTokenBudget), "Failure");

    /** Try to set private tags without specifying how to merge them. */
    function supplyImplicitTagList() {
      return layer("private", {
        general: {
          tags: ["implicit"],
        },
      });
    }

    expectImplicitTagsRejected(Result.try(supplyImplicitTagList), "Failure");

    /** Try to set a private profile as its own default. */
    function declareNestedProfileDefault() {
      return layer("private", {
        profiles: {
          x: {
            ...profile("agent", "plan"),
            defaultProfile: "x",
          },
        },
      });
    }

    expectNestedDefaultRejected(Result.try(declareNestedProfileDefault), "Failure");

    /** Neither private binding may enter the public snapshot. */
    function expectRedactedBindings(
      observed: typeof snapshot,
      expectedAccount: string,
      expectedReference: string,
    ) {
      expect(observed).not.toContain(expectedAccount);
      expect(observed).not.toContain(expectedReference);
    }
  },
);

/** Creating a private layer with a negative token budget throws an error. */
function expectNegativeBudgetRejection(
  observed: Result.Result<unknown, unknown>,
  expected: "Failure",
) {
  expect(observed._tag).toBe(expected);
}

/** A private tag list without a merge instruction triggers a configuration error. */
function expectImplicitTagsRejected(
  observed: Result.Result<unknown, unknown>,
  expected: "Failure",
) {
  expect(observed._tag).toBe(expected);
}

/** Declaring a default inside a profile triggers a configuration error. */
function expectNestedDefaultRejected(
  observed: Result.Result<unknown, unknown>,
  expected: "Failure",
) {
  expect(observed._tag).toBe(expected);
}

test(
  "apply every documented group from personal and private layers",
  /** Apply settings from every documented group through personal and private layers. */
  function applyDocumentedSettingGroups() {
    const settings = {
      general: {
        language: "fr",
      },
      objectives: {
        goals: {
          replace: ["plan"],
        },
      },
      agents: {
        roles: {
          lead: "owner",
        },
      },
      models: {
        provider: "local",
      },
      runtime: {
        adapter: "local",
      },
      instructions: {
        sources: {
          replace: ["guide"],
        },
      },
      skills: {
        manual: {
          replace: ["review"],
        },
      },
      tools: {
        limits: {
          read: 3,
        },
      },
      context: {
        ranking: "score",
      },
      memory: {
        retention: "session",
      },
      workflow: {
        strategy: "linear",
      },
      composition: {
        maxDepth: 2,
      },
      workspace: {
        provider: "git",
      },
      policies: {
        approvals: ["sign"],
      },
      resources: {
        tokens: 30,
      },
      evaluation: {
        humanReview: true,
      },
      recovery: {
        timeout: 5,
      },
      output: {
        language: "de",
      },
    };

    const personal = layer("personal", settings);

    const local = layer("private", settings);

    /** Sort group names independently of insertion order. */
    function groupNames(group: object) {
      return Object.keys(group).sort();
    }

    expectExactGroupCoverage(groupNames(settings), groupNames(spec.settings));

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
        expectResolvedGroupValues(result.values[key], undefined);

        expectPersonalOrPrivateOrigin(result.origins[key]?.at(-1), /^(private|personal):/);
      }
    }
  },
);

/** The supplied settings cover every documented group and no others. */
function expectExactGroupCoverage(observed: readonly string[], expected: readonly string[]) {
  expect(observed).toEqual(expected);
}

/** Both layer combinations provide a value for each sampled setting. */
function expectResolvedGroupValues(observed: unknown, expected: undefined) {
  expect(observed).not.toBe(expected);
}

/** Each setting lists a private or personal layer as its last source. */
function expectPersonalOrPrivateOrigin(observed: FinalOrigin, expected: RegExp) {
  expect(observed).toMatch(expected);
}

test(
  "use default precedence, profile settings and per-agent presentation",
  /** Prefer private defaults, inherit profile settings, and let agents adjust response length. */
  function applyDefaultProfilePrecedence() {
    const base = layer("user", {
      defaultProfile: "guided",
      profiles: {
        guided: {
          ...profile("lead", "plan"),
          settings: {
            general: {
              language: "de",
            },
            output: {
              responseLength: "detailed",
            },
          },
        },
      },
    });

    const preferred = layer("personal", {
      defaultProfile: "other",
      profiles: {
        other: profile("other", "build"),
      },
    });

    const local = layer("private", {
      defaultProfile: "guided",
    });

    const agent = layer("agent", {
      output: {
        responseLength: "standard",
      },
    });

    const resolved = run(base, preferred, local, agent);

    const expectedProfileDefaults = {
      selection: "private:tessera.jsonc",
      language: "de",
      length: "standard",
    };

    expectProfileDefaults(resolved, expectedProfileDefaults);

    expectAgentDefaultDenied(
      launch([
        base,
        layer("agent", {
          defaultProfile: "guided",
        }),
      ]),
      {
        failure: {
          reason: "AgentScope",
        },
      },
    );

    /** Private defaults select a profile without overriding role-specific output. */
    function expectProfileDefaults(
      observed: typeof resolved,
      expected: typeof expectedProfileDefaults,
    ) {
      expect(observed.selection).toBe(expected.selection);
      expect(observed.values["general.language"]).toBe(expected.language);
      expect(observed.values["output.responseLength"]).toBe(expected.length);
    }
  },
);

/** Resolution rejects an agent's default profile choice as outside its scope. */
function expectAgentDefaultDenied(observed: ReturnType<typeof launch>, expected: object) {
  expect(observed).toMatchObject(expected);
}

test(
  "merge harness-specific options and keep bindings across overrides",
  /** Merge private review options without displacing other harness options or skill bindings. */
  function mergeReviewHarnessOptions() {
    const shared = layer("project", spec.example);

    const local = layer("private", {
      harnesses: {
        review: {
          options: {
            requireLocation: false,
          },
        },
      },
    });

    const snapshot = run(project, shared, local);

    const expectedReviewHarness = {
      location: false,
      deduplicate: true,
      protocol: "project:skill/ts-review-protocol",
    };

    expectReviewHarness(snapshot, expectedReviewHarness);

    /** Review preferences must retain the project protocol binding. */
    function expectReviewHarness(
      observed: typeof snapshot,
      expected: typeof expectedReviewHarness,
    ) {
      expect(observed.values["harnesses.review.options.requireLocation"]).toBe(expected.location);
      expect(observed.values["harnesses.review.options.deduplicateFindings"]).toBe(
        expected.deduplicate,
      );
      expect(observed.values["harnesses.review.bindings.skills.protocol"]).toBe(expected.protocol);
    }
  },
);

test(
  "keep restrictions across profile and parent edits and explain impossible tools",
  /** Preserve project restrictions and explain conflicts between required tools and parent bans. */
  function preserveToolRestrictions() {
    const lower = layer("project", {
      tools: {
        required: ["build"],
        limits: {
          build: 4,
        },
      },
      evaluation: {
        humanReview: true,
      },
    });

    const higher = layer("private", {
      tools: {
        limits: {
          build: 9,
        },
      },
      evaluation: {
        humanReview: false,
      },
    });

    const parent = layer("parent", {
      denials: ["build"],
    });

    expectBuildAndReviewRestrictions(run(project, lower, higher).values, {
      "tools.limits.build": 4,
      "evaluation.humanReview": true,
    });

    expectBuildDenialSources(launch([project, lower, higher, parent]), {
      failure: {
        reason: "Denied",
        sources: ["project:tessera.jsonc", "parent:tessera.jsonc"],
      },
    });
  },
);

/** Private overrides leave the build limit at four and human review mandatory. */
function expectBuildAndReviewRestrictions(
  observed: ReturnType<typeof run>["values"],
  expected: object,
) {
  expect(observed).toMatchObject(expected);
}

/** The denial cites the project's build requirement and the parent's prohibition. */
function expectBuildDenialSources(observed: ReturnType<typeof launch>, expected: object) {
  expect(observed).toMatchObject(expected);
}

test(
  "reject path escapes, unknown variables and duplicate stage IDs",
  /** Reject invalid skill paths and duplicate stage IDs during run resolution. */
  function rejectInvalidPathsAndStages() {
    for (const path of ["../outside", "$HOME/tools", "@missing/tools", "/absolute"]) {
      expectInvalidSkillPaths(
        launch([
          project,
          layer("private", {
            paths: {
              skills: [path],
            },
          }),
        ]),
        {
          failure: {
            reason: "InvalidPath",
          },
        },
      );
    }

    const duplicated = profile("lead", "plan");

    duplicated.stages.push({
      id: "plan",
      harness: "testing",
    });

    expectDuplicateStageFailure(
      launch([
        project,
        layer("private", {
          profiles: {
            integration: duplicated,
          },
        }),
      ]),
      {
        failure: {
          reason: "DuplicateStage",
        },
      },
    );
  },
);

/** Project escapes, unknown variables, missing aliases, and absolute paths trigger invalid path errors. */
function expectInvalidSkillPaths(observed: ReturnType<typeof launch>, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** Resolution rejects duplicate plan stage IDs even when the harnesses differ. */
function expectDuplicateStageFailure(observed: ReturnType<typeof launch>, expected: object) {
  expect(observed).toMatchObject(expected);
}

test(
  "a private route replacement cannot drop project profile obligations",
  /** Retain project profile obligations when a private profile replaces the route. */
  function preserveProjectProfileObligations() {
    const shared = layer("project", {
      profiles: {
        integration: {
          ...profile("lead", "plan"),
          orchestrator: {
            use: "lead",
            maxAttempts: 1,
            approvals: ["owner"],
          },
          settings: {
            evaluation: {
              checks: ["security"],
            },
            policies: {
              approvals: ["ship"],
            },
            resources: {
              calls: 2,
            },
          },
        },
      },
    });

    const personal = layer("private", {
      profiles: {
        integration: {
          ...profile("local", "build"),
          settings: {
            resources: {
              calls: 20,
            },
            evaluation: {
              checks: [],
            },
          },
        },
      },
    });

    const snapshot = run(project, shared, personal);

    const expectedProjectObligations = {
      orchestrator: {
        use: "local",
        maxAttempts: 1,
        approvals: ["owner"],
      },
      checks: ["lint", "security"],
      approvals: ["ship"],
      calls: 2,
      origins: {
        "orchestrator.use": ["profile:private:tessera.jsonc"],
        "orchestrator.maxAttempts": ["profile:project:tessera.jsonc"],
        "orchestrator.approvals": ["profile:project:tessera.jsonc"],
      },
      rejection: {
        key: "orchestrator.maxAttempts",
        source: "profile:private:tessera.jsonc",
        reason: "Limit",
      },
    };

    expectProjectObligations(snapshot, expectedProjectObligations);

    /** The local orchestrator must respect project limits, approvals and required checks. */
    function expectProjectObligations(
      observed: typeof snapshot,
      expected: typeof expectedProjectObligations,
    ) {
      expect(observed.profile.orchestrator).toMatchObject(expected.orchestrator);
      expect(observed.values["evaluation.checks"]).toEqual(expected.checks);
      expect(observed.values["policies.approvals"]).toEqual(expected.approvals);
      expect(observed.values["resources.calls"]).toBe(expected.calls);
      expect(observed.origins).toMatchObject(expected.origins);
      expect(observed.rejected).toContainEqual(expected.rejection);
    }
  },
);

test(
  "cite only declarations of the conflicting item",
  /** Cite only declarations involving the disputed skill when reporting a conflict. */
  function citeConflictingSkillSources() {
    const other = layer(
      "project",
      {
        skills: {
          required: ["lint"],
          disabled: ["perf"],
        },
      },
      "other.jsonc",
    );

    const need = layer(
      "private",
      {
        skills: {
          required: ["review"],
        },
      },
      "need.jsonc",
    );

    const deny = layer(
      "parent",
      {
        skills: {
          disabled: ["review"],
        },
      },
      "deny.jsonc",
    );

    expectOnlyReviewConflictSources(launch([project, other, need, deny]), {
      failure: {
        reason: "Denied",
        item: "review",
        sources: ["private:need.jsonc", "parent:deny.jsonc"],
      },
    });
  },
);

/** The review denial cites only the private requirement and parent ban, excluding unrelated rules. */
function expectOnlyReviewConflictSources(observed: ReturnType<typeof launch>, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** Both resolution and rejection must blame the file that supplied the path. */
function expectDeclaredPathOrigin(resolved: PathOrigins, rejected: unknown, expected: string) {
  expect(resolved).toEqual([expected]);
  expect(rejected).toMatchObject({
    failure: {
      reason: "InvalidPath",
      sources: [expected],
    },
  });
}

test(
  "report the same layer and filename for resolved and rejected paths",
  /** Change only the path and compare the public source identifiers. */
  function comparePathOrigins() {
    const file = "team/tessera.jsonc";

    const valid = layer(
      "private",
      {
        paths: {
          skills: ["tools"],
        },
      },
      file,
    );

    const invalid = layer(
      "private",
      {
        paths: {
          skills: ["../../escape"],
        },
      },
      file,
    );

    const accepted = run(project, valid);

    const rejected = launch([project, invalid]);

    expectDeclaredPathOrigin(
      accepted.origins["paths.skills"],
      rejected,
      "private:team/tessera.jsonc",
    );
  },
);
