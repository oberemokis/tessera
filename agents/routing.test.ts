import { Result } from "effect";
import { expect, test } from "vitest";
import { mergeSettings } from "../orchestration/preferences.ts";
import { routeModel, type Model, type Request } from "./routing.ts";

const { values } = Result.getOrThrow(
  mergeSettings([
    {
      source: "project",
      settings: {
        version: 1,
        models: {
          aliases: {
            quick: "small",
            reviewer: "quick",
            backup: "medium",
          },
          routing: {
            review: "reviewer",
            plan: "large",
          },
          provider: "local",
          variant: "deep",
          requiredCapabilities: ["structured"],
          fallback: {
            replace: ["backup"],
          },
        },
        resources: {
          cost: 5,
          tokens: 800,
          calls: 3,
        },
      },
    },
  ]),
);

/** Create an available local model with the supplied ID and fixed capabilities and limits. */
function model(id: string): Model {
  return {
    id,
    provider: "local",
    variant: "deep",
    available: true,
    capabilities: ["structured", "tools"],
    hard: {
      cost: 10,
      tokens: 500,
      calls: 3,
    },
  };
}

const primary = model("small");

const backup = model("medium");

const large = model("large");

const request: Request = {
  stage: "review",
  values,
  catalog: [primary, backup, large],
  required: ["tools"],
  optional: ["usage", "structured"],
  remaining: {
    cost: 2,
    calls: 1,
  },
  operation: "new",
  escalation: {
    on: "complex",
    target: "large",
  },
};

/** Apply this case's overrides to the common review request. */
function reviewRequest(change: Partial<Request>): Request {
  return {
    ...request,
    ...change,
  };
}

/** Return the selected model or throw on an unexpected routing failure. */
function route(change: Partial<Request> = {}) {
  return Result.getOrThrow(routeModel(reviewRequest(change)));
}

/** A rejected route must report this reason, even when other constraints also apply. */
function expectRoutingFailure(observed: ReturnType<typeof routeModel>, expected: string) {
  const rejection = Result.isFailure(observed) ? observed.failure : undefined;

  expect(rejection).toMatchObject({
    reason: expected,
  });
}

test(
  "resolve merged stage aliases and show effective limits and optional gaps",
  /** Routing resolves chained aliases, applies effective limits, and identifies missing optional capabilities. */
  function resolveStageAliases() {
    expectRoutingDecision(route(), {
      stage: "review",
      kind: "primary",
      id: "small",
      provider: "local",
      variant: "deep",
      limits: {
        cost: 2,
        tokens: 500,
        calls: 1,
      },
      missingOptional: ["usage"],
    });

    expectLargePlanningModel(
      route({
        stage: "plan",
      }).id,
      "large",
    );

    expectRoutingDecision(
      route({
        trigger: "complex",
      }),
      {
        kind: "escalation",
        id: "large",
      },
    );

    expectRoutingFailure(
      routeModel(
        reviewRequest({
          trigger: "other",
        }),
      ),
      "Escalation",
    );
  },
);

/**
 * Match the selected agent and the reasons for that routing decision.
 * @param observed - Route selected for this task.
 * @param expected - Required routing fields.
 * @returns Nothing; a mismatch fails the test.
 */
function expectRoutingDecision(observed: ReturnType<typeof route>, expected: object) {
  expect(observed).toMatchObject(expected);
}

/** The planning stage selects the large model. */
function expectLargePlanningModel(observed: string, expected: string) {
  expect(observed).toBe(expected);
}

test(
  "use the first available compatible fallback after confirmed absence",
  /** Routing chooses the first available compatible fallback after confirming the operation's absence. */
  function selectCompatibleFallback() {
    const catalog = [
      {
        ...primary,
        available: false,
      },
      backup,
      large,
    ];

    expectRoutingDecision(
      route({
        catalog,
        operation: "absent",
      }),
      {
        id: "medium",
        kind: "fallback",
        limits: {
          cost: 2,
        },
      },
    );

    expectRoutingFailure(
      routeModel(
        reviewRequest({
          catalog: [
            {
              ...primary,
              available: false,
            },
            {
              ...backup,
              available: false,
            },
            large,
          ],
        }),
      ),
      "Unavailable",
    );
  },
);

test(
  "reject weaker alternatives before dispatch and on resume",
  /** Routing rejects primary, fallback, and escalation models that lack required capabilities. */
  function rejectWeakerModels() {
    for (const capabilities of [["structured"], ["tools"]]) {
      expectRoutingFailure(
        routeModel(
          reviewRequest({
            catalog: [
              primary,
              {
                ...backup,
                capabilities,
              },
              large,
            ],
          }),
        ),
        "Capability",
      );
    }

    expectRoutingFailure(
      routeModel(
        reviewRequest({
          catalog: [
            primary,
            backup,
            {
              ...large,
              capabilities: [],
            },
          ],
          trigger: "complex",
        }),
      ),
      "Capability",
    );

    expectRoutingFailure(
      routeModel(
        reviewRequest({
          catalog: [
            {
              ...primary,
              capabilities: [],
            },
            backup,
            large,
          ],
        }),
      ),
      "Capability",
    );
  },
);

test(
  "observed usage cannot enforce a cost cap on any route",
  /** Routing rejects models that report usage but cannot enforce cost limits. */
  function rejectUnenforceableCostCaps() {
    for (const target of [primary, backup, large]) {
      /** Retain the token and call limits but replace cost enforcement with reporting. */
      function reportingOnly(m: Model) {
        return {
          ...m,
          capabilities: [...m.capabilities, "usage"],
          hard: {
            tokens: 800,
            calls: 1,
          },
        };
      }

      /** Give the target usage reporting, 800 tokens, one call, and no cost cap. */
      function addUsageWithoutCostCap(m: Model) {
        return m === target ? reportingOnly(m) : m;
      }

      /** Build a catalog where one model reports usage without enforcing cost limits. */
      function removeTargetCostCap() {
        return request.catalog.map(addUsageWithoutCostCap);
      }

      const catalog = removeTargetCostCap();

      expectRoutingFailure(
        routeModel(
          reviewRequest({
            catalog,
          }),
        ),
        "UnsupportedLimit",
      );
    }
  },
);

test(
  "do not redispatch an unresolved or completed operation even on escalation",
  /** Routing requires reconciliation for pending, unknown, or completed operations, even during escalation. */
  function blockRepeatDispatch() {
    for (const operation of ["pending", "unknown", "completed"] as const) {
      expectRoutingFailure(
        routeModel(
          reviewRequest({
            operation,
          }),
        ),
        "Reconcile",
      );

      expectRoutingFailure(
        routeModel(
          reviewRequest({
            operation,
            catalog: [
              {
                ...primary,
                available: false,
              },
              backup,
              large,
            ],
          }),
        ),
        "Reconcile",
      );

      expectRoutingFailure(
        routeModel(
          reviewRequest({
            operation,
            trigger: "complex",
          }),
        ),
        "Reconcile",
      );
    }
  },
);

test(
  "reject cyclic aliases, ambiguous bindings and unsupported provider settings",
  /** Routing rejects alias cycles, duplicate models, unsupported providers or variants, and unmapped stages. */
  function rejectInvalidModelBindings() {
    expectRoutingFailure(
      routeModel(
        reviewRequest({
          values: {
            ...values,
            "models.aliases.quick": "reviewer",
          },
        }),
      ),
      "AliasCycle",
    );

    expectRoutingFailure(
      routeModel(
        reviewRequest({
          catalog: [primary, primary, backup, large],
        }),
      ),
      "Ambiguous",
    );

    expectRoutingFailure(
      routeModel(
        reviewRequest({
          values: {
            ...values,
            "models.variant": "fast",
          },
        }),
      ),
      "Binding",
    );

    expectRoutingFailure(
      routeModel(
        reviewRequest({
          values: {
            ...values,
            "models.provider": "remote",
          },
        }),
      ),
      "Binding",
    );

    expectRoutingFailure(
      routeModel(
        reviewRequest({
          stage: "missing",
        }),
      ),
      "Binding",
    );
  },
);

test(
  "never round up zero cost or dispatch with exhausted capacity",
  /** Routing preserves zero cost but rejects zero tokens, nonnumeric costs, and fractional calls. */
  function preserveZeroCostLimit() {
    expectZeroCostLimit(
      route({
        remaining: {
          cost: 0,
        },
      }).limits.cost,
      0,
    );

    expectRoutingFailure(
      routeModel(
        reviewRequest({
          remaining: {
            tokens: 0,
          },
        }),
      ),
      "Budget",
    );

    expectRoutingFailure(
      routeModel(
        reviewRequest({
          remaining: {
            cost: NaN,
          },
        }),
      ),
      "Budget",
    );

    expectRoutingFailure(
      routeModel(
        reviewRequest({
          remaining: {
            calls: 1.5,
          },
        }),
      ),
      "Budget",
    );
  },
);

/** Routing preserves a remaining cost limit of zero. */
function expectZeroCostLimit(
  observed: ReturnType<typeof route>["limits"]["cost"],
  expected: number,
) {
  expect(observed).toBe(expected);
}

test(
  "an unavailable escalation never falls back to the primary",
  /** Routing reports an unavailable escalation target instead of dispatching to the primary. */
  function rejectUnavailableEscalation() {
    expectRoutingFailure(
      routeModel(
        reviewRequest({
          trigger: "complex",
          catalog: [
            primary,
            backup,
            {
              ...large,
              available: false,
            },
          ],
        }),
      ),
      "Unavailable",
    );
  },
);

test(
  "enforce configured ceilings when the remaining allocation is larger",
  /** Routing applies the tightest resource ceilings and rejects limits models cannot enforce. */
  function enforceResourceCeilings() {
    /** Set duration to 100 and concurrency to 4, preserving other model limits. */
    function capDurationAndConcurrency(model: Model) {
      return {
        ...model,
        hard: {
          ...model.hard,
          duration: 100,
          concurrency: 4,
        },
      };
    }

    /** Give every catalog model hard duration and concurrency limits. */
    function extendCatalogLimits() {
      return request.catalog.map(capDurationAndConcurrency);
    }

    const catalog = extendCatalogLimits();

    const settings = {
      ...values,
      "resources.duration": 90,
      "resources.concurrency": 2,
    };

    expectTightestResourceLimits(
      route({
        catalog,
        values: settings,
        remaining: {
          cost: 6,
          duration: 75,
        },
      }).limits,
      {
        cost: 5,
        tokens: 500,
        calls: 3,
        duration: 75,
        concurrency: 2,
      },
    );

    expectRoutingFailure(
      routeModel(
        reviewRequest({
          values: settings,
        }),
      ),
      "UnsupportedLimit",
    );
  },
);

/** Routing applies these caps: cost 5, 500 tokens, 3 calls, duration 75, concurrency 2. */
function expectTightestResourceLimits(
  observed: ReturnType<typeof route>["limits"],
  expected: unknown,
) {
  expect(observed).toEqual(expected);
}

test(
  "reject malformed model lists rather than dropping requirements",
  /** Routing rejects malformed capability and fallback lists rather than dropping requirements. */
  function rejectMalformedModelLists() {
    expectRoutingFailure(
      routeModel(
        reviewRequest({
          values: {
            ...values,
            "models.requiredCapabilities": "tools",
          },
        }),
      ),
      "Binding",
    );

    expectRoutingFailure(
      routeModel(
        reviewRequest({
          values: {
            ...values,
            "models.fallback": false,
          },
        }),
      ),
      "Binding",
    );
  },
);
