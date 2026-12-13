import { Effect, Record as Records, Schema as S } from "effect";
import { AgentRuntime, Hard, Names, Offer, Phase, RuntimeFailure, Target } from "./runtime.ts";

const Stage = S.Struct({
  target: Target,
  required: Names,
  optional: Names,
  permitted: Names,
  hard: Hard,
});

/** Resolved stage requirements, current policy allowlist and remaining hard budgets. */
export type Stage = typeof Stage.Type;
const strict = { onExcessProperty: "error" } as const;
const request = S.decodeUnknownEffect(S.Struct({ stage: Stage, phase: Phase }), strict);
const report = S.decodeUnknownEffect(Offer, strict);

function sameTarget(left: Target, right: Target) {
  for (const key of Records.keys(Target.fields)) {
    if (left[key] !== right[key]) return false;
  }

  return true;
}

function capabilities(stage: Stage, offer: Offer) {
  const supported = new Set(offer.capabilities);
  const permitted = new Set(stage.permitted);
  const required = new Set(stage.required);
  const optional = new Set(stage.optional.filter((name) => !required.has(name)));

  const missing = [...required].filter((name) => !supported.has(name));
  const denied = [...required].filter((name) => !permitted.has(name));
  const enabled = [...required, ...optional].filter(
    (name) => supported.has(name) && permitted.has(name),
  );
  const optionalGaps = [...optional].filter((name) => !enabled.includes(name));

  return { missing, denied, enabled, optionalGaps };
}

function ceilings(stage: Stage, offer: Offer) {
  type Resource = keyof typeof Hard.Type;
  const unsupported: Resource[] = [];
  const hard: Partial<Record<Resource, number>> = {};

  for (const resource of Records.keys(Hard.fields)) {
    const requested = stage.hard[resource];
    const maximum = offer.hard[resource];
    if (maximum === undefined) {
      if (requested !== undefined) unsupported.push(resource);

      continue;
    }

    hard[resource] = requested === undefined ? maximum : Math.min(requested, maximum);
  }

  return { unsupported, hard: Object.freeze(hard) };
}

function compare(stage: Stage, offer: Offer) {
  const { missing, denied, enabled, optionalGaps } = capabilities(stage, offer);
  const { unsupported, hard } = ceilings(stage, offer);
  const details = {
    target: stage.target,
    phase: offer.phase,
    optionalGaps,
    estimates: offer.estimates,
  };

  if (missing.length || denied.length || unsupported.length) {
    return { ...details, ready: false as const, missing, denied, unsupported };
  }

  return { ...details, ready: true as const, enabled: Object.freeze(enabled), hard };
}

/** Run independently for entry and resume. A successful comparison never dispatches work. */
export const negotiate = Effect.fn("Runtime.negotiate")(function* (
  stage: Stage,
  phase: typeof Phase.Type,
) {
  const input = yield* request({ stage, phase }).pipe(
    Effect.mapError(() => new RuntimeFailure({ reason: "InvalidStage" })),
  );

  const adapter = yield* AgentRuntime;
  const target = Object.freeze(input.stage.target);
  const raw = yield* adapter.probe(target, input.phase);

  const offer = yield* report(raw).pipe(
    Effect.mapError(() => new RuntimeFailure({ reason: "InvalidReport" })),
  );
  if (offer.phase !== input.phase || !sameTarget(target, offer.target)) {
    return yield* new RuntimeFailure({ reason: "InvalidReport" });
  }

  return compare(input.stage, offer);
});
