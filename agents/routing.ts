import { Result } from "effect";

const resources = ["cost", "tokens", "duration", "calls", "concurrency"] as const;

/** Choose cost, tokens, duration, calls, or concurrency as the resource. */
type Resource = (typeof resources)[number];

/** Supply numeric limits for any subset of the five resources. */
type Limits = Partial<Record<Resource, number>>;

/** Supply a read-only list of names. */
type Names = readonly string[];

/** Supply a read-only map from setting names to run values. */
type Values = Readonly<
  Record<
    string,
    /** Use text for model names, aliases, providers, or variants. */
    | string
    /** Use numbers to specify configured resource limits. */
    | number
    /** Supply a true or false value for a run setting. */
    | boolean
    /** Supply name lists for fallback models or required capabilities. */
    | Names
  >
>;

/** One authorized provider binding with currently enforceable ceilings, not estimates. */
export type Model = {
  /** Supply the model identifier that routes match after alias resolution. */
  id: string;

  /** Name the provider that supplies this model. */
  provider: string;

  /** Specify the model variant to distinguish otherwise matching catalog entries. */
  variant: string;

  /** Indicate whether this model binding is currently available for selection. */
  available: boolean;

  /** List the capabilities this model binding supports. */
  capabilities: Names;

  /** Supply read-only resource ceilings the model can currently enforce. */
  hard: Readonly<Limits>;
};

/** Resolved run values plus trusted facts for this stage and operation. */
export type Request = {
  /** Name the stage whose routing settings determine the primary model. */
  stage: string;

  /** Supply resolved run settings for model selection and resource limits. */
  values: Values;

  /** Supply a read-only catalog of authorized model bindings. */
  catalog: readonly Model[];

  /** List capabilities every route must support alongside inherited requirements. */
  required: Names;

  /** List capabilities the model may lack without failing validation. */
  optional: Names;

  /** Supply read-only remaining budgets that constrain effective resource limits. */
  remaining: Readonly<Limits>;

  /** Specify the operation state to determine whether routing requires reconciliation. */
  operation:
    /** A new operation permits routing without reconciliation. */
    | "new"
    /** Confirmed absence of the operation permits routing without reconciliation. */
    | "absent"
    /** A pending operation requires reconciliation instead of routing. */
    | "pending"
    /** An unknown operation state requires reconciliation instead of routing. */
    | "unknown"
    /** A completed operation requires reconciliation rather than another routing decision. */
    | "completed";

  /** Optionally pair an escalation trigger with its target model. */
  escalation?: {
    /** Name the trigger that authorizes this escalation. */
    on: string;
    /** Name the model or alias to use for escalation. */
    target: string;
  };

  /** Supply a matching trigger to require escalation instead of ordinary routing. */
  trigger?: string;
};

/** Identify the setting that failed to provide a list of model names. */
function invalidNameList(key: string) {
  return {
    reason: "Binding",
    key,
  };
}

/** Read a name list, treating missing settings as empty and rejecting non-arrays. */
function names(values: Values, key: string) {
  const value = values[key];

  if (value === undefined) {
    return Result.succeed<Names>([]);
  }

  if (!Array.isArray(value)) {
    return Result.fail(invalidNameList(key));
  }

  return Result.succeed<Names>(value);
}

/** Report the alias whose next hop is not a model name. */
function invalidAlias(name: string) {
  return {
    reason: "Binding",
    name,
  };
}

/** Stop resolution at the first repeated alias. */
function cyclicAlias(name: string) {
  return {
    reason: "AliasCycle",
    name,
  };
}

/** Follow model aliases to a final name, rejecting cycles and non-string targets. */
function resolveAlias(values: Values, name: string) {
  const seen = new Set<string>();

  while (!seen.has(name)) {
    seen.add(name);

    const target = values[`models.aliases.${name}`];

    if (target === undefined) {
      return Result.succeed(name);
    }

    if (typeof target !== "string") {
      return Result.fail(invalidAlias(name));
    }

    name = target;
  }

  return Result.fail(cyclicAlias(name));
}

/** Identify the requested model with no matching provider binding. */
function unboundModel(id: string) {
  return {
    reason: "Binding",
    id,
  };
}

/** Reject multiple provider bindings for the same model. */
function ambiguousModel(id: string) {
  return {
    reason: "Ambiguous",
    id,
  };
}

/** Return the sole matching model or fail on missing or ambiguous bindings. */
function binding(request: Request, id: string) {
  const provider = request.values["models.provider"];
  const variant = request.values["models.variant"];

  /** Require the model identifier and every supplied provider or variant constraint to match. */
  function matchesBindingCriteria(model: Model) {
    return (
      model.id === id &&
      (provider === undefined || model.provider === provider) &&
      (variant === undefined || model.variant === variant)
    );
  }

  /** Collect catalog entries matching the identifier and any provider or variant restrictions. */
  function findMatchingBindings() {
    return request.catalog.filter(matchesBindingCriteria);
  }

  const matches = findMatchingBindings();

  const [model] = matches;
  if (!model) {
    return Result.fail(unboundModel(id));
  }

  if (matches.length > 1) {
    return Result.fail(ambiguousModel(id));
  }

  return Result.succeed(model);
}

/** Accept finite nonnegative costs but require positive safe integers for other resources. */
function valid(key: Resource, value: number) {
  /** Monetary budgets may be zero or fractional. */
  function validCost() {
    return Number.isFinite(value) && value >= 0;
  }

  /** All other resources are counted in indivisible units. */
  function validCount() {
    return Number.isSafeInteger(value) && value > 0;
  }

  return key === "cost" ? validCost() : validCount();
}

/** Name the resource the selected model cannot enforce. */
function unsupportedLimit(id: string, key: Resource) {
  return {
    reason: "UnsupportedLimit",
    id,
    key,
  };
}

/** Reject invalid ceilings without returning partially applied limits. */
function invalidLimit(id: string, key: Resource) {
  return {
    reason: "Budget",
    id,
    key,
  };
}

/** Reject the first invalid budget before returning the most restrictive supported limit. */
function minimumLimit(
  model: Model,
  key: Resource,
  ceiling: number,
  configured?: Values[string],
  remaining?: number,
) {
  let limit = ceiling;

  for (const value of [ceiling, configured, remaining]) {
    if (value === undefined) {
      continue;
    }

    if (typeof value !== "number") {
      return Result.fail(invalidLimit(model.id, key));
    }

    if (!valid(key, value)) {
      return Result.fail(invalidLimit(model.id, key));
    }

    limit = Math.min(limit, value);
  }

  return Result.succeed(limit);
}

/** Resolve one budget without allowing a request to relax the model's hard ceiling. */
function resourceLimit(request: Request, model: Model, key: Resource) {
  const configured = request.values[`resources.${key}`];
  const remaining = request.remaining[key];
  const ceiling = model.hard[key];

  if (ceiling === undefined) {
    /** A configured limit or remaining budget exists for a resource without a ceiling. */
    function hasConfiguredOrRemainingLimit() {
      return configured !== undefined || remaining !== undefined;
    }

    if (hasConfiguredOrRemainingLimit()) {
      return Result.fail(unsupportedLimit(model.id, key));
    }

    return Result.succeed(undefined);
  }

  return minimumLimit(model, key, ceiling, configured, remaining);
}

/** Return frozen minimum resource limits, rejecting unsupported limits and invalid budgets. */
function effectiveLimits(request: Request, model: Model) {
  const limits: Limits = {};

  for (const key of resources) {
    const limit = resourceLimit(request, model, key);

    if (Result.isFailure(limit)) {
      return Result.fail(limit.failure);
    }

    if (limit.success !== undefined) {
      limits[key] = limit.success;
    }
  }

  return Result.succeed(Object.freeze(limits));
}

/** Supply a model name or alias and its routing role. */
type Target = {
  /** Specify whether the target serves as primary, fallback, or escalation. */
  kind:
    /** Ordinary routing considers the stage's primary model first. */
    | "primary"
    /** Ordinary routing considers fallback models in order after the primary model. */
    | "fallback"
    /** Only a matching escalation trigger makes this target eligible. */
    | "escalation";
  /** Supply the model name or alias to resolve for this target. */
  name: string;
};

/** Identify the stage without a primary route. */
function missingPrimary(stage: string) {
  return {
    reason: "Binding",
    stage,
  };
}

/** Reject a trigger outside the declared escalation policy. */
function unexpectedEscalation(stage: string) {
  return {
    reason: "Escalation",
    stage,
  };
}

/** Try the configured stage binding first. */
function primaryTarget(name: string): Target {
  return {
    kind: "primary",
    name,
  };
}

/** Retain a declared fallback in configuration order. */
function fallbackTarget(name: string): Target {
  return {
    kind: "fallback",
    name,
  };
}

/** Keep the escalation route distinct from ordinary fallbacks. */
function escalationTarget(name: string): Target {
  return {
    kind: "escalation",
    name,
  };
}

/** Build ordered primary, fallback, and escalation routes, rejecting invalid bindings or triggers. */
function targets(request: Request) {
  const { values, stage, escalation, trigger } = request;
  const name = values[`models.routing.${stage}`];

  if (typeof name !== "string") {
    return Result.fail(missingPrimary(stage));
  }

  /** The request supplies a trigger that matches no configured escalation rule. */
  function hasUnmatchedEscalationTrigger() {
    return trigger !== undefined && trigger !== escalation?.on;
  }

  if (hasUnmatchedEscalationTrigger()) {
    return Result.fail(unexpectedEscalation(stage));
  }

  const routes: Target[] = [primaryTarget(name)];

  const fallbacks = names(values, "models.fallback");
  if (Result.isFailure(fallbacks)) {
    return Result.fail(fallbacks.failure);
  }

  for (const fallback of fallbacks.success) {
    routes.push(fallbackTarget(fallback));
  }

  if (escalation) {
    routes.push(escalationTarget(escalation.target));
  }

  return Result.succeed(routes);
}

/** Report the first required capability absent from this model. */
function missingCapability(id: string, missing: string) {
  return {
    reason: "Capability",
    id,
    missing,
  };
}

/** Validate the target's binding, required capabilities, and resource limits regardless of availability. */
function inspect(request: Request, target: Target) {
  /** Resolve aliases and return validated model details, limits, availability, and missing optional capabilities. */
  return Result.gen(function* () {
    const id = yield* resolveAlias(request.values, target.name);

    const model = yield* binding(request, id);

    const inherited = yield* names(request.values, "models.requiredCapabilities");

    const required = [...request.required, ...inherited];

    /** Match capabilities absent from this model for both required checks and optional reporting. */
    function lacksCapability(cap: string) {
      return !model.capabilities.includes(cap);
    }

    /** Find the first missing capability, considering stage requirements before inherited requirements. */
    function findFirstMissingCapability() {
      return required.find(lacksCapability);
    }

    const missing = findFirstMissingCapability();
    if (missing !== undefined) {
      return yield* Result.fail(missingCapability(id, missing));
    }

    const limits = yield* effectiveLimits(request, model);

    /** Collect all requested optional capabilities the model lacks. */
    function collectMissingOptionalCapabilities() {
      return request.optional.filter(lacksCapability);
    }

    const missingOptional = collectMissingOptionalCapabilities();

    return {
      stage: request.stage,
      kind: target.kind,
      id,
      provider: model.provider,
      variant: model.variant,
      limits,
      missingOptional: Object.freeze(missingOptional),
      available: model.available,
    };
  });
}

/** Prevent another dispatch while an earlier operation needs reconciliation. */
function unsettledOperation(stage: string) {
  return {
    reason: "Reconcile",
    stage,
  };
}

/** Report that no eligible route can serve this stage. */
function unavailableRoute(stage: string) {
  return {
    reason: "Unavailable",
    stage,
  };
}

/** Revalidate every declared path before choosing an available binding. No dispatch occurs here. */
export function routeModel(request: Request) {
  /** Validate every route, then return the first eligible available binding or fail. */
  return Result.gen(function* () {
    /** The operation is pending, unknown, or completed and therefore requires reconciliation. */
    function isNeitherNewNorAbsent() {
      return request.operation !== "new" && request.operation !== "absent";
    }

    if (isNeitherNewNorAbsent()) {
      return yield* Result.fail(unsettledOperation(request.stage));
    }

    const routes = yield* targets(request);

    const checked: Result.Result.Success<ReturnType<typeof inspect>>[] = [];

    for (const target of routes) {
      checked.push(yield* inspect(request, target));
    }

    // An explicit escalation cannot silently degrade back to the ordinary route.
    const escalate = request.trigger !== undefined;

    /** Require an available escalation route with a trigger, otherwise an available ordinary route. */
    function isAvailableForRequestedMode(route: NonNullable<typeof checked>[number]) {
      return route.available === true && (route.kind === "escalation") === escalate;
    }

    /** Choose the first available route matching the request's escalation mode. */
    function selectFirstEligibleRoute() {
      return checked.find(isAvailableForRequestedMode);
    }

    const selected = selectFirstEligibleRoute();
    if (!selected) {
      return yield* Result.fail(unavailableRoute(request.stage));
    }

    return Object.freeze(selected);
  });
}
