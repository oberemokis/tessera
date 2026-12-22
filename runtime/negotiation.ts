import { Effect, Record as Records, Schema as S } from "effect";
import type { Support } from "./adapters.ts";
import { AgentRuntime, Hard, Names, Offer, Phase, RuntimeFailure, Target } from "./runtime.ts";

/** The stage specifies its target, required and optional capabilities, policy permissions, and hard budgets. */
const Stage = S.Struct({
  /** The target identifies the work the runtime must assess. */
  target: Target,

  /** Callers list capabilities that require both runtime support and policy permission. */
  required: Names,

  /** Callers list desired capabilities whose absence does not block readiness unless also required. */
  optional: Names,

  /** Callers list the capabilities current policy permits for this stage. */
  permitted: Names,

  /** Callers supply the stage's remaining hard resource limits. */
  hard: Hard,
});

/** Resolved stage requirements, current policy allowlist and remaining hard budgets. */
export type Stage = typeof Stage.Type;

const strict = {
  onExcessProperty: "error",
} as const;

/** Validate a stage and its negotiation phase as one strict request. */
const request = S.decodeUnknownEffect(
  S.Struct({
    /** The request supplies resolved stage requirements, permissions, and remaining resource budgets. */
    stage: Stage,
    /** Callers specify whether the runtime should assess entry or resume. */
    phase: Phase,
  }),
  strict,
);

/** Reject extra report fields; capability names remain open to runtime extensions. */
const report = S.decodeUnknownEffect(Offer, strict);

/** Return true when both targets match across every declared field. */
function sameTarget(left: Target, right: Target) {
  for (const key of Records.keys(Target.fields)) {
    if (left[key] !== right[key]) {
      return false;
    }
  }

  return true;
}

/** List the capabilities the runtime offers without leaving them to a live session. */
function supportedCapabilities({ capabilities: offered, unverified = [] }: Offer) {
  /** The runtime left no doubt about this capability. */
  function isProven(name: string) {
    return !unverified.includes(name);
  }

  // A runtime can list one name both ways, and the doubt must win.
  return offered.filter(isProven);
}

/** List the missing requirements that a live session can still prove, in the order they are missing. */
function provableRequirements(missing: readonly string[], { unverified = [] }: Offer) {
  /** The runtime left this requirement to a live session. */
  function needsLiveSession(name: string) {
    return unverified.includes(name);
  }

  return missing.filter(needsLiveSession);
}

/** Identify missing and denied requirements separately, then list enabled capabilities and optional gaps. */
function capabilities(stage: Stage, offer: Offer) {
  const supported = new Set(supportedCapabilities(offer));

  const permitted = new Set(stage.permitted);

  const required = new Set(stage.required);

  /** Keep an optional capability only if the stage does not require it. */
  function isOptionalOnly(name: string) {
    return !required.has(name);
  }

  /** Ignore optional entries that are already mandatory. */
  function optionalOnly() {
    return stage.optional.filter(isOptionalOnly);
  }

  const optional = new Set(optionalOnly());

  /** The runtime's offer omits this required capability or leaves it unproven. */
  function lacksRuntimeSupport(name: string) {
    return !supported.has(name);
  }

  /** Collect required capabilities the runtime does not support. */
  function collectUnsupportedRequirements() {
    return [...required].filter(lacksRuntimeSupport);
  }

  const missing = collectUnsupportedRequirements();

  /** The stage policy does not list this capability as permitted. */
  function lacksPolicyPermission(name: string) {
    return !permitted.has(name);
  }

  /** Collect required capabilities the stage policy does not permit. */
  function collectDeniedRequirements() {
    return [...required].filter(lacksPolicyPermission);
  }

  const denied = collectDeniedRequirements();

  /** The runtime supports this capability and stage policy permits it. */
  function hasSupportAndPermission(name: string) {
    return supported.has(name) && permitted.has(name);
  }

  /** List supported and permitted capabilities, placing required ones before optional ones. */
  function selectEnabledCapabilities() {
    return [...required, ...optional].filter(hasSupportAndPermission);
  }

  const enabled = selectEnabledCapabilities();

  /** The enabled capabilities do not include this optional capability. */
  function isAbsentFromEnabledCapabilities(name: string) {
    return !enabled.includes(name);
  }

  /** List optional capabilities that negotiation did not enable. */
  function collectOptionalGaps() {
    return [...optional].filter(isAbsentFromEnabledCapabilities);
  }

  const optionalGaps = collectOptionalGaps();

  return {
    missing,
    unverified: provableRequirements(missing, offer),
    denied,
    enabled,
    optionalGaps,
  };
}

/** Use offered limits unless requests are lower, and flag unsupported requested limits. */
function ceilings(stage: Stage, offer: Offer) {
  /** A resource name identifies which hard limit the runtime negotiates. */
  type Resource = keyof typeof Hard.Type;

  const unsupported: Resource[] = [];

  const hard: Partial<Record<Resource, number>> = {};

  for (const resource of Records.keys(Hard.fields)) {
    const requested = stage.hard[resource];
    const maximum = offer.hard[resource];

    if (maximum === undefined) {
      if (requested !== undefined) {
        unsupported.push(resource);
      }

      continue;
    }

    hard[resource] = requested === undefined ? maximum : Math.min(requested, maximum);
  }

  return {
    unsupported,
    hard: Object.freeze(hard),
  };
}

/** Preserve the target and estimates even when the offer cannot run the stage. */
function offerContext(
  target: Stage["target"],
  phase: Offer["phase"],
  optionalGaps: ReturnType<typeof capabilities>["optionalGaps"],
  estimates: Offer["estimates"],
) {
  return {
    target,
    phase,
    optionalGaps,
    estimates,
  };
}

/** Separate absent and unproven capabilities from policy denials and unsupported ceilings. */
function refusedOffer(
  details: ReturnType<typeof offerContext>,
  missing: string[],
  unverified: string[],
  denied: string[],
  unsupported: ReturnType<typeof ceilings>["unsupported"],
) {
  return {
    ...details,
    ready: false as const,
    missing,
    unverified,
    denied,
    unsupported,
  };
}

/** Freeze the effective capability set before granting it to the caller. */
function usableOffer(
  details: ReturnType<typeof offerContext>,
  enabled: string[],
  hard: ReturnType<typeof ceilings>["hard"],
) {
  return {
    ...details,
    ready: true as const,
    enabled: Object.freeze(enabled),
    hard,
  };
}

/** Return enabled capabilities and hard limits when ready, or list unmet requirements. */
function compare(stage: Stage, offer: Offer) {
  const { missing, unverified, denied, enabled, optionalGaps } = capabilities(stage, offer);

  const { unsupported, hard } = ceilings(stage, offer);

  const details = offerContext(stage.target, offer.phase, optionalGaps, offer.estimates);

  /** A required capability lacks support or permission, or a requested limit lacks support. */
  function hasCapabilityOrBudgetBlockers() {
    return missing.length || denied.length || unsupported.length;
  }

  if (hasCapabilityOrBudgetBlockers()) {
    return refusedOffer(details, missing, unverified, denied, unsupported);
  }

  return usableOffer(details, enabled, hard);
}

/** Report whether a live session could prove everything that blocks the offer. */
function lacksOnlyProof({
  missing,
  unverified,
  denied,
  unsupported,
}: ReturnType<typeof refusedOffer>) {
  /** A live session can prove this missing requirement. */
  function isProvable(name: string) {
    return unverified.includes(name);
  }

  // A session can prove support, but it cannot change policy or enforce a limit.
  const lasting = [...denied, ...unsupported];

  return lasting.length === 0 && missing.every(isProvable);
}

/**
 * Decide whether the stage may open or locate its session. Dispatch still needs a ready offer.
 * A refused offer is admitted only if policy permits an isolated session that could prove the rest.
 */
export function admitPreparation(
  outcome: ReturnType<typeof compare>,
  { preparation }: Pick<Support, "preparation">,
  permitted: readonly string[],
): boolean {
  if (outcome.ready) {
    return true;
  }

  if (preparation !== "isolated") {
    return false;
  }

  return permitted.includes("prepareSession") && lacksOnlyProof(outcome);
}

/** Run independently for entry and resume. A successful comparison never dispatches work. */
export const negotiate = Effect.fn("Runtime.negotiate")(function* (
  stage: Stage,
  phase: typeof Phase.Type,
) {
  /** Report an invalid stage when the stage or phase fails validation. */
  function reportInvalidStage() {
    return new RuntimeFailure({
      reason: "InvalidStage",
    });
  }

  const input = yield* request({
    stage,
    phase,
  }).pipe(Effect.mapError(reportInvalidStage));

  const adapter = yield* AgentRuntime;

  // A probe that mutates the comparison target could validate its own mismatched offer.
  const target = Object.freeze(input.stage.target);

  const raw = yield* adapter.probe(target, input.phase);

  /** Reject malformed offers and offers for a different phase or target. */
  function reportInvalidOffer() {
    return new RuntimeFailure({
      reason: "InvalidReport",
    });
  }

  const offer = yield* report(raw).pipe(Effect.mapError(reportInvalidOffer));

  /** The offer differs from the request in phase or any target field. */
  function mismatchesPhaseOrTarget() {
    return offer.phase !== input.phase || !sameTarget(target, offer.target);
  }

  if (mismatchesPhaseOrTarget()) {
    return yield* reportInvalidOffer();
  }

  return compare(input.stage, offer);
});
