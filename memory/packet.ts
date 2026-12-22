import { Effect, Result } from "effect";
import { selectSkills, type Request } from "../agents/selection.ts";
import type { Skill } from "../agents/skills.ts";
import { replyInstructions, type Preferences } from "./reply.ts";
import { retrieve, type Access, type ContextScope, type Need, type Provider } from "./retrieval.ts";

/** Supply a read-only identifier and text for a pin or evidence item. */
type Part = {
  /** Identify the pin or evidence item within the packet. */
  readonly id: string;
  /** Provide the content for this pin or evidence item. */
  readonly text: string;
};

/** Receive an omitted item's identifier and the reason for its exclusion. */
type Omission = {
  /** Identify which optional evidence item the packet skipped. */
  id: string;
  /** Distinguish duplicate text from a budget rejection. */
  reason: string;
};

/** Trusted plan for a clean session. All limits and the wire meter use the same units. */
export type Plan = {
  /** Specify the context that governs pins, skill selection, and retrieval. */
  scope: ContextScope;

  /** Name the model the session manifest records. */
  model: string;

  /** Set the total context budget before output and tool reservations. */
  window: number;

  /** Reserve part of the context window for model output. */
  output: number;

  /** Reserve part of the context window for tools. */
  tools: number;

  /** Measure serialized payloads in the same units as the context limits. */
  measure: (payload: string) => number;

  /** Provide the responding role's resolved reply preferences. */
  settings: (role: string) => Preferences;

  /** Provide the pinned content for the requested context scope. */
  pins: (scope: ContextScope) => readonly Part[];

  /** List evidence requests for retrieval within the session scope. */
  needs: readonly Need[];

  /** Supply the skill catalog and selection criteria for this session. */
  skills: {
    /** Provide a read-only lookup of available skills by identifier. */
    catalog: ReadonlyMap<string, Skill>;

    /** Supply selection criteria without the role, stage, or native skill map. */
    request: Omit<
      Request,
      /** Skill selection takes the role from the session scope. */
      | "role"
      /** Skill selection takes the stage from the session scope. */
      | "stage"
      /** Skill selection uses an empty native skill map instead of caller input. */
      | "native"
    >;
  };
};

/** Return the blocking gaps without a dispatch payload. */
export function blocked<T>(gaps: readonly T[]) {
  return {
    ready: false as const,
    gaps,
  };
}

/** Accept only nonnegative safe integers for budget limits and measurements. */
function valid(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Subtract output and tool reservations from the window; return -1 for invalid limits. */
function capacity(plan: Plan) {
  const { window, output, tools } = plan;

  /** Validate window, output reserve and tool cost together. */
  function validBudgetParts() {
    return [window, output, tools].every(valid);
  }

  if (!validBudgetParts()) {
    return -1;
  }

  return window - output - tools;
}

/** Detect blank or duplicate identifiers across pins and needs, or blank pin text. */
function invalidInputs(pins: readonly Part[], needs: readonly Need[]) {
  const ids = new Set<string>();

  for (const { id } of [...pins, ...needs]) {
    /** A pin or need has a blank identifier or repeats an earlier one. */
    function hasBlankOrDuplicateId() {
      return !id.trim() || ids.has(id);
    }

    if (hasBlankOrDuplicateId()) {
      return true;
    }

    ids.add(id);
  }

  /** Return true for empty or whitespace-only pin text. */
  function hasBlankPinText(pin: Part) {
    return !pin.text.trim();
  }

  return pins.some(hasBlankPinText);
}

/** Select skills using the session role, stage, and an empty native map. */
function select(plan: Plan) {
  const { catalog, request } = plan.skills;
  const { role, stage } = plan.scope;

  return selectSkills(catalog, {
    ...request,
    role,
    stage,
    native: new Map(),
  });
}

/** Supply reply instructions, skill instructions, and pins before adding evidence. */
type Wire = {
  /** Provide instructions that guide the agent's reply. */
  reply: string;
  /** Provide the selected skills' instructions for the session. */
  skills: string;
  /** Supply the pinned content that accompanies the session instructions. */
  pins: readonly Part[];
};

/** Supply evidence text, its identifier, and whether the packet must include it. */
type Item = Part & {
  /** Specify whether the packet must include this evidence. */
  required: boolean;
};

/**
 * Read a manifest identifier without copying the part text.
 * @param part - A session pin or retained evidence item.
 * @returns The original stable identifier.
 */
function partId(part: Part) {
  return part.id;
}

/**
 * Strip selection and provenance fields from pins and evidence before measuring or sending them.
 * @param part Selected item, which may carry private selection details.
 * @returns Only the identifier and text allowed on the wire, in serialization order.
 */
function wirePart(part: Part) {
  const { id, text } = part;

  return {
    id,
    text,
  };
}

/**
 * Measure a complete evidence packet in its wire representation.
 * @param wire Public metadata sent with the evidence.
 * @param evidence Selected excerpts in delivery order.
 * @param plan Measurement function and capacity constraints.
 * @returns Payload and measured cost, or undefined for an invalid or excessive cost.
 */
function encode(wire: Wire, evidence: readonly Part[], plan: Plan) {
  /** Keep only identifiers and text across all evidence items in order. */
  function preparePayloadEvidence() {
    return evidence.map(wirePart);
  }

  const payload = JSON.stringify({
    ...wire,
    evidence: preparePayloadEvidence(),
  });

  const used = plan.measure(payload);

  /** Measured usage exceeds capacity or is not a nonnegative safe integer. */
  function isUsageInvalidOrExcessive() {
    return !valid(used) || used > capacity(plan);
  }

  if (isUsageInvalidOrExcessive()) {
    return undefined;
  }

  return {
    payload,
    used,
  };
}

/** Account for optional evidence whose text is already present. */
function duplicateExcerpt(id: string): Omission {
  return {
    id,
    reason: "Duplicate",
  };
}

/** Record optional evidence that does not fit the remaining budget. */
function oversizedExcerpt(id: string): Omission {
  return {
    id,
    reason: "Budget",
  };
}

/** Pack mandatory content or fail, then add nonduplicate optional evidence within budget. */
function pack(wire: Wire, items: readonly Item[], plan: Plan) {
  /** Return whether the packet must include this evidence item. */
  function isRequiredEvidence(item: Item) {
    return item.required;
  }

  /** Select all mandatory evidence before considering optional items. */
  function collectRequiredEvidence() {
    return items.filter(isRequiredEvidence);
  }

  // Reserve the mandatory evidence budget before considering optional excerpts.
  const included = collectRequiredEvidence();

  const omitted: Omission[] = [];

  let packet = encode(wire, included, plan);
  if (!packet) {
    return undefined;
  }

  /** Return the text that optional evidence must not repeat. */
  function textForDuplicateDetection(item: Part) {
    return item.text;
  }

  /** Include both pinned and newly selected text when checking for duplicates. */
  function comparisonTexts() {
    return [...wire.pins, ...included].map(textForDuplicateDetection);
  }

  const seen = new Set(comparisonTexts());

  /** Consider an excerpt without charging the budget for duplicates or omitted text. */
  function includeOptional(item: Item) {
    if (seen.has(item.text)) {
      omitted.push(duplicateExcerpt(item.id));

      return;
    }

    const next = encode(wire, [...included, item], plan);

    if (!next) {
      omitted.push(oversizedExcerpt(item.id));

      return;
    }

    included.push(item);

    seen.add(item.text);

    packet = next;
  }

  for (const item of items) {
    if (!item.required) {
      includeOptional(item);
    }
  }

  /** Index selected evidence by identity without duplicating manifest references. */
  function includedEvidenceIds() {
    return new Set(included.map(partId));
  }

  return {
    ...packet,
    omitted,
    included: includedEvidenceIds(),
  };
}

/** Reject invalid packet inputs before consulting evidence sources. */
function invalidPacketInputs() {
  return {
    reason: "InvalidInput",
  };
}

/** Report that required context cannot fit the packet budget. */
function exhaustedBudget() {
  return {
    reason: "Budget",
  };
}

/** Read fresh pins for this scope and retain only their wire fields. */
function prepareSessionPins(plan: Plan, scope: Plan["scope"]) {
  const pins = plan.pins(scope);

  return pins.map(wirePart);
}

/** Repository and provider evidence retain their distinct provenance in the manifest. */
type RetrievedItem = Effect.Success<ReturnType<typeof retrieve>>["items"][number];

/** Discard source text before publishing the list of included references. */
function manifestReferences(items: readonly RetrievedItem[], included: ReadonlySet<string>) {
  /** Return whether the packet includes this source item's identifier. */
  function isIncludedEvidence(item: RetrievedItem) {
    return included.has(item.id);
  }

  /** Return all reference details except the evidence text. */
  function referenceWithoutText({ text: _text, ...reference }: RetrievedItem) {
    return reference;
  }

  // Keep provenance in request order even when packing prioritizes mandatory items.
  return items.filter(isIncludedEvidence).map(referenceWithoutText);
}

/** Pair the measured instructions with the decisions that produced them. */
function preparedInstructions(
  wire: Wire,
  reply: Result.Result.Success<ReturnType<typeof replyInstructions>>,
  skills: Result.Result.Success<ReturnType<typeof select>>,
) {
  return {
    ready: true as const,
    wire,
    reply,
    skills,
  };
}

/** Validate fixed instructions before any source can observe the retrieval request. */
function prepareInstructions(plan: Plan, scope: Plan["scope"], turn?: string) {
  const pins = prepareSessionPins(plan, scope);
  if (invalidInputs(pins, plan.needs)) {
    return blocked([invalidPacketInputs()]);
  }

  const preference = replyInstructions(plan.settings(scope.role), turn);
  if (Result.isFailure(preference)) {
    return blocked([preference.failure]);
  }

  const selected = select(plan);
  if (Result.isFailure(selected)) {
    return blocked([selected.failure]);
  }

  const reply = preference.success;
  const skills = selected.success;

  const wire = {
    pins,
    reply: reply.instructions,
    skills: skills.instructions,
  };

  // Do not request protected evidence when even the fixed instructions cannot fit.
  if (!encode(wire, [], plan)) {
    return blocked([exhaustedBudget()]);
  }

  return preparedInstructions(wire, reply, skills);
}

/** Identify selected instructions, excluding their text from the manifest. */
function pinIdentifiers(pins: readonly Part[]) {
  return pins.map(partId);
}

/** Construct a fresh session only after both required and optional evidence have been budgeted. */
function assemblePacket(
  instructions: Extract<
    ReturnType<typeof prepareInstructions>,
    {
      /** A validated set of instructions fits the session budget. */
      ready: true;
    }
  >,
  scope: Plan["scope"],
  model: Plan["model"],
  sources: Effect.Success<ReturnType<typeof retrieve>>,
  packet: NonNullable<ReturnType<typeof pack>>,
) {
  const { reply, skills, wire } = instructions;

  const manifest = {
    version: 1,
    scope,
    model,
    used: packet.used,
    pins: pinIdentifiers(wire.pins),
    skills: skills.selected,
    excludedSkills: skills.excluded,
    references: manifestReferences(sources.items, packet.included),
    omitted: [...sources.gaps, ...packet.omitted],
  };

  return {
    ready: true as const,
    session: "fresh" as const,
    payload: packet.payload,
    manifest,
    reply,
  };
}

/** Reauthorize sources and rebuild all instructions. A blocked result has no dispatch payload. */
export function assemble<R>(plan: Plan, access: Access<R>, provider?: Provider, turn?: string) {
  /** Rebuild instructions and reauthorize sources, returning no payload when assembly fails. */
  return Effect.gen(function* () {
    const { scope, model } = plan;

    const instructions = prepareInstructions(plan, scope, turn);
    if (!instructions.ready) {
      return instructions;
    }

    const sources = yield* retrieve(scope, plan.needs, access, provider);
    if (!sources.ready) {
      return blocked(sources.gaps);
    }

    const packet = pack(instructions.wire, sources.items, plan);
    if (!packet) {
      return blocked([exhaustedBudget()]);
    }

    return assemblePacket(instructions, scope, model, sources, packet);
  });
}
