import { Effect, Record as Records, Schema as S } from "effect";
import type { Support } from "./adapters.ts";
import {
  decideRestriction,
  Restriction,
  restrictionDifferences,
  type Decision,
  type Gate,
  type RestrictionDifference,
} from "./restrictions.ts";
import { AgentRuntime, Hard, Names, Offer, Phase, RuntimeFailure, Target } from "./runtime.ts";

/** The stage specifies its target, capabilities, permissions, hard budgets and restriction. */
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

  /** Callers restrict the effective settings. An absent key leaves them unjudged. */
  restriction: S.optionalKey(Restriction),
});

/** Resolved stage requirements, policy allowlist, remaining hard budgets and any restriction. */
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

/** Negotiation judges only this gate. An admitted stage still has to pass the later ones. */
const judgedGate = "activation" as const satisfies Gate;

/**
 * Judge the startup controls of a restricted stage and compare its restriction with the one of the
 * adapter. An unrestricted stage gets no judgement, whatever the offer reports.
 */
function judgeRestriction(
  { restriction }: Stage,
  { observations = [], restriction: offered }: Offer,
) {
  if (!restriction) {
    return undefined;
  }

  return {
    decision: decideRestriction(restriction, observations, judgedGate),
    differences: restrictionDifferences(restriction, offered),
  };
}

/** Pass on the judgement about the stage's restriction, if the stage has one. */
type Judgement = ReturnType<typeof judgeRestriction>;

/** Tell whether a startup control blocks the stage or the adapter was built for something else. */
function refusesStage(judgement: Judgement) {
  if (!judgement) {
    return false;
  }

  const { decision, differences } = judgement;

  return !decision.admitted || differences.length > 0;
}

/** Add the outcome of a judged restriction to a refused offer. */
type RefusedRestriction = {
  /**
   * List what the restriction refuses. The list is empty when only something else refuses the
   * stage. An absent key means that the stage has no restriction.
   */
  readonly blockers?: Extract<
    Decision,
    {
      /** Only a refusal has blockers. */
      readonly admitted: false;
    }
  >["blockers"];

  /**
   * List how the restriction of the adapter differs from the one of the stage. An absent key means
   * that both are equal or that the stage has no restriction.
   */
  readonly differences?: readonly RestrictionDifference[];
};

/** Add the outcome of a judged restriction to a ready offer. */
type AdmittedRestriction = {
  /** Identify the admitted restriction with its findings. An absent key means there is none. */
  readonly restriction?: Omit<
    Extract<
      Decision,
      {
        /** Only an admission has a digest and tolerated findings. */
        readonly admitted: true;
      }
    >,
    "admitted"
  > & {
    /** Name the only gate that judged the restriction. The later gates are still open. */
    readonly gate: typeof judgedGate;
  };
};

/** List the differences without adding a key when there are none. */
function foundDifferences(
  differences: readonly RestrictionDifference[],
): Pick<RefusedRestriction, "differences"> {
  if (differences.length === 0) {
    return {};
  }

  return {
    differences,
  };
}

/** Describe the restriction of a refused stage without adding a key to an unrestricted one. */
function refusedRestriction(judgement: Judgement): RefusedRestriction {
  if (!judgement) {
    return {};
  }

  const { decision, differences } = judgement;

  return {
    blockers: decision.admitted ? [] : decision.blockers,
    ...foundDifferences(differences),
  };
}

/** Describe the restriction of a ready stage without adding a key to an unrestricted one. */
function admittedRestriction(judgement: Judgement): AdmittedRestriction {
  const decision = judgement?.decision;

  if (!decision?.admitted) {
    return {};
  }

  const { digest, gaps, isolated } = decision;

  return {
    restriction: Object.freeze({
      digest,
      gaps,
      isolated,
      gate: judgedGate,
    }),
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

/** Separate missing capabilities, policy denials, unsupported ceilings and restriction refusals. */
function refusedOffer(
  details: ReturnType<typeof offerContext>,
  missing: string[],
  unverified: string[],
  denied: string[],
  unsupported: ReturnType<typeof ceilings>["unsupported"],
  judgement: Judgement,
) {
  return {
    ...details,
    ready: false as const,
    missing,
    unverified,
    denied,
    unsupported,
    ...refusedRestriction(judgement),
  };
}

/** Freeze the effective capability set before granting it to the caller. */
function usableOffer(
  details: ReturnType<typeof offerContext>,
  enabled: string[],
  hard: ReturnType<typeof ceilings>["hard"],
  judgement: Judgement,
) {
  return {
    ...details,
    ready: true as const,
    enabled: Object.freeze(enabled),
    hard,
    ...admittedRestriction(judgement),
  };
}

/** Return enabled capabilities and hard limits when ready, or list unmet requirements. */
function compare(stage: Stage, offer: Offer) {
  const { missing, unverified, denied, enabled, optionalGaps } = capabilities(stage, offer);

  const { unsupported, hard } = ceilings(stage, offer);

  const judgement = judgeRestriction(stage, offer);

  const details = offerContext(stage.target, offer.phase, optionalGaps, offer.estimates);

  /** A capability or limit lacks support, policy denies one, or the restriction refuses. */
  function hasUnmetRequirement() {
    return (
      missing.length > 0 || denied.length > 0 || unsupported.length > 0 || refusesStage(judgement)
    );
  }

  if (hasUnmetRequirement()) {
    return refusedOffer(details, missing, unverified, denied, unsupported, judgement);
  }

  return usableOffer(details, enabled, hard, judgement);
}

/** Report whether a live session could prove everything that blocks the offer. */
function lacksOnlyProof({
  missing,
  unverified,
  denied,
  unsupported,
  blockers = [],
  differences = [],
}: ReturnType<typeof refusedOffer>) {
  /** A live session can prove this missing requirement. */
  function isProvable(name: string) {
    return unverified.includes(name);
  }

  // A session can prove support, but it cannot change policy, enforce a limit or rebuild the
  // adapter. Creating one could also start the plugin or connection that a restriction blocks.
  const lasting = [...denied, ...unsupported, ...blockers, ...differences];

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
