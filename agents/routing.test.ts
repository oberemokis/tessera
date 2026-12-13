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
          aliases: { quick: "small", reviewer: "quick", backup: "medium" },
          routing: { review: "reviewer", plan: "large" },
          provider: "local",
          variant: "deep",
          requiredCapabilities: ["structured"],
          fallback: { replace: ["backup"] },
        },
        resources: { cost: 5, tokens: 800, calls: 3 },
      },
    },
  ]),
);

function model(id: string): Model {
  return {
    id,
    provider: "local",
    variant: "deep",
    available: true,
    capabilities: ["structured", "tools"],
    hard: { cost: 10, tokens: 500, calls: 3 },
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
  remaining: { cost: 2, calls: 1 },
  operation: "new",
  escalation: { on: "complex", target: "large" },
};

function route(change: Partial<Request> = {}) {
  return Result.getOrThrow(routeModel({ ...request, ...change }));
}

function blocked(change: Partial<Request>, reason: string) {
  const result = routeModel({ ...request, ...change });

  expect(Result.isFailure(result) && result.failure).toMatchObject({ reason });
}

test("resolve merged stage aliases and show effective limits and optional gaps", () => {
  expect(route()).toMatchObject({
    stage: "review",
    kind: "primary",
    id: "small",
    provider: "local",
    variant: "deep",
    limits: { cost: 2, tokens: 500, calls: 1 },
    missingOptional: ["usage"],
  });

  expect(route({ stage: "plan" }).id).toBe("large");
  expect(route({ trigger: "complex" })).toMatchObject({ kind: "escalation", id: "large" });
  blocked({ trigger: "other" }, "Escalation");
});

test("use the first available compatible fallback after confirmed absence", () => {
  const catalog = [{ ...primary, available: false }, backup, large];

  expect(route({ catalog, operation: "absent" })).toMatchObject({
    id: "medium",
    kind: "fallback",
    limits: { cost: 2 },
  });
  blocked(
    { catalog: [{ ...primary, available: false }, { ...backup, available: false }, large] },
    "Unavailable",
  );
});

test("reject weaker alternatives before dispatch and on resume", () => {
  for (const capabilities of [["structured"], ["tools"]]) {
    blocked({ catalog: [primary, { ...backup, capabilities }, large] }, "Capability");
  }

  blocked(
    { catalog: [primary, backup, { ...large, capabilities: [] }], trigger: "complex" },
    "Capability",
  );
  blocked({ catalog: [{ ...primary, capabilities: [] }, backup, large] }, "Capability");
});

test("observed usage cannot enforce a cost cap on any route", () => {
  for (const target of [primary, backup, large]) {
    const catalog = request.catalog.map((m) =>
      m === target
        ? { ...m, capabilities: [...m.capabilities, "usage"], hard: { tokens: 800, calls: 1 } }
        : m,
    );

    blocked({ catalog }, "UnsupportedLimit");
  }
});

test("do not redispatch an unresolved or completed operation even on escalation", () => {
  for (const operation of ["pending", "unknown", "completed"] as const) {
    blocked({ operation }, "Reconcile");
    blocked({ operation, catalog: [{ ...primary, available: false }, backup, large] }, "Reconcile");
    blocked({ operation, trigger: "complex" }, "Reconcile");
  }
});

test("reject cyclic aliases, ambiguous bindings and unsupported provider settings", () => {
  blocked({ values: { ...values, "models.aliases.quick": "reviewer" } }, "AliasCycle");
  blocked({ catalog: [primary, primary, backup, large] }, "Ambiguous");
  blocked({ values: { ...values, "models.variant": "fast" } }, "Binding");
  blocked({ values: { ...values, "models.provider": "remote" } }, "Binding");
  blocked({ stage: "missing" }, "Binding");
});

test("never round up zero cost or dispatch with exhausted capacity", () => {
  expect(route({ remaining: { cost: 0 } }).limits.cost).toBe(0);
  blocked({ remaining: { tokens: 0 } }, "Budget");
  blocked({ remaining: { cost: NaN } }, "Budget");
  blocked({ remaining: { calls: 1.5 } }, "Budget");
});

test("an unavailable escalation never falls back to the primary", () => {
  blocked(
    { trigger: "complex", catalog: [primary, backup, { ...large, available: false }] },
    "Unavailable",
  );
});

test("enforce configured ceilings when the remaining allocation is larger", () => {
  const catalog = request.catalog.map((model) => ({
    ...model,
    hard: { ...model.hard, duration: 100, concurrency: 4 },
  }));
  const settings = { ...values, "resources.duration": 90, "resources.concurrency": 2 };

  expect(route({ catalog, values: settings, remaining: { cost: 6, duration: 75 } }).limits).toEqual(
    {
      cost: 5,
      tokens: 500,
      calls: 3,
      duration: 75,
      concurrency: 2,
    },
  );

  blocked({ values: settings }, "UnsupportedLimit");
});

test("reject malformed model lists rather than dropping requirements", () => {
  blocked({ values: { ...values, "models.requiredCapabilities": "tools" } }, "Binding");
  blocked({ values: { ...values, "models.fallback": false } }, "Binding");
});
