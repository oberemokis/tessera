import { Result } from "effect";

const resources = ["cost", "tokens", "duration", "calls", "concurrency"] as const;
type Resource = (typeof resources)[number];
type Limits = Partial<Record<Resource, number>>;
type Names = readonly string[];
type Values = Readonly<Record<string, string | number | boolean | Names>>;

/** One authorized provider binding with currently enforceable ceilings, not estimates. */
export type Model = {
  id: string;
  provider: string;
  variant: string;
  available: boolean;
  capabilities: Names;
  hard: Readonly<Limits>;
};

/** Resolved run values plus trusted facts for this stage and operation. */
export type Request = {
  stage: string;
  values: Values;
  catalog: readonly Model[];
  required: Names;
  optional: Names;
  remaining: Readonly<Limits>;
  operation: "new" | "absent" | "pending" | "unknown" | "completed";
  escalation?: { on: string; target: string };
  trigger?: string;
};

function names(values: Values, key: string) {
  const value = values[key];

  if (value === undefined) return Result.succeed<Names>([]);
  if (!Array.isArray(value)) return Result.fail({ reason: "Binding", key });

  return Result.succeed<Names>(value);
}

function resolveAlias(values: Values, name: string) {
  const seen = new Set<string>();

  while (!seen.has(name)) {
    seen.add(name);
    const target = values[`models.aliases.${name}`];

    if (target === undefined) return Result.succeed(name);
    if (typeof target !== "string") return Result.fail({ reason: "Binding", name });

    name = target;
  }

  return Result.fail({ reason: "AliasCycle", name });
}

function binding(request: Request, id: string) {
  const provider = request.values["models.provider"];
  const variant = request.values["models.variant"];
  const matches = request.catalog.filter(
    (model) =>
      model.id === id &&
      (provider === undefined || model.provider === provider) &&
      (variant === undefined || model.variant === variant),
  );

  const [model] = matches;
  if (!model) return Result.fail({ reason: "Binding", id });
  if (matches.length > 1) return Result.fail({ reason: "Ambiguous", id });

  return Result.succeed(model);
}

function valid(key: Resource, value: number) {
  return key === "cost"
    ? Number.isFinite(value) && value >= 0
    : Number.isSafeInteger(value) && value > 0;
}

function effectiveLimits(request: Request, model: Model) {
  const limits: Limits = {};

  for (const key of resources) {
    const configured = request.values[`resources.${key}`];
    const remaining = request.remaining[key];
    const ceiling = model.hard[key];

    if (ceiling === undefined) {
      if (configured !== undefined || remaining !== undefined)
        return Result.fail({ reason: "UnsupportedLimit", id: model.id, key });
      continue;
    }

    let limit = ceiling;
    for (const value of [ceiling, configured, remaining]) {
      if (value === undefined) continue;
      if (typeof value !== "number" || !valid(key, value))
        return Result.fail({ reason: "Budget", id: model.id, key });

      limit = Math.min(limit, value);
    }

    limits[key] = limit;
  }

  return Result.succeed(Object.freeze(limits));
}

type Target = { kind: "primary" | "fallback" | "escalation"; name: string };

function targets(request: Request) {
  const { values, stage, escalation, trigger } = request;
  const name = values[`models.routing.${stage}`];

  if (typeof name !== "string") return Result.fail({ reason: "Binding", stage });
  if (trigger !== undefined && trigger !== escalation?.on)
    return Result.fail({ reason: "Escalation", stage });

  const routes: Target[] = [{ kind: "primary", name }];
  const fallbacks = names(values, "models.fallback");
  if (Result.isFailure(fallbacks)) return Result.fail(fallbacks.failure);

  for (const fallback of fallbacks.success) {
    routes.push({ kind: "fallback", name: fallback });
  }

  if (escalation) routes.push({ kind: "escalation", name: escalation.target });

  return Result.succeed(routes);
}

function inspect(request: Request, target: Target) {
  return Result.gen(function* () {
    const id = yield* resolveAlias(request.values, target.name);
    const model = yield* binding(request, id);

    const inherited = yield* names(request.values, "models.requiredCapabilities");
    const required = [...request.required, ...inherited];
    const missing = required.find((cap) => !model.capabilities.includes(cap));
    if (missing !== undefined) return yield* Result.fail({ reason: "Capability", id, missing });

    const limits = yield* effectiveLimits(request, model);
    const missingOptional = request.optional.filter((cap) => !model.capabilities.includes(cap));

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

/** Revalidate every declared path before choosing an available binding. No dispatch occurs here. */
export function routeModel(request: Request) {
  return Result.gen(function* () {
    if (request.operation !== "new" && request.operation !== "absent") {
      return yield* Result.fail({ reason: "Reconcile", stage: request.stage });
    }

    const routes = yield* targets(request);
    const checked = [];
    for (const target of routes) {
      checked.push(yield* inspect(request, target));
    }

    // An explicit escalation cannot silently degrade back to the ordinary route.
    const escalate = request.trigger !== undefined;
    const selected = checked.find(
      (route) => route.available === true && (route.kind === "escalation") === escalate,
    );
    if (!selected) return yield* Result.fail({ reason: "Unavailable", stage: request.stage });

    return Object.freeze(selected);
  });
}
