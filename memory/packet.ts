import { Effect, Result } from "effect";
import { selectSkills, type Request } from "../agents/selection.ts";
import type { Skill } from "../agents/skills.ts";
import type { Delivery, ManifestEntry, OmissionReason } from "../core/input.ts";
import { sha256 } from "../digest.ts";
import { replyInstructions, type Preferences } from "./reply.ts";
import { retrieve, type Access, type ContextScope, type Need, type Provider } from "./retrieval.ts";

/** Supply a read-only identifier and text for a pin, native instruction or evidence item. */
type Part = {
  /** Identify the pin, native instruction or evidence item. */
  readonly id: string;
  /** Provide the content of this part. */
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

  /**
   * List the instructions that the host already loads into the session, such as its base prompt.
   * They cost budget but are never sent. An absent key means that none are known.
   */
  native?: readonly Part[];

  /**
   * List the parts that must reach the model whatever the host loads. A part that `native` lists is
   * charged there. Any other is sent once as a pin. An absent key means that none are required.
   */
  required?: readonly Part[];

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

/** Subtract the reservations and the native cost from the window; return -1 for invalid limits. */
function capacity(plan: Plan, nativeCost: number) {
  const { window, output, tools } = plan;

  /** Validate window, output reserve, tool cost and native cost together. */
  function validBudgetParts() {
    return [window, output, tools, nativeCost].every(valid);
  }

  if (!validBudgetParts()) {
    return -1;
  }

  return window - output - tools - nativeCost;
}

/** Fix what one assembly may spend, so that the native instructions are charged only once. */
type Budget = {
  /** Measure a serialized payload in the units of the plan. */
  readonly measure: Plan["measure"];

  /** Add this cost of the native instructions to the usage of every payload. */
  readonly nativeCost: number;

  /** Limit the payload alone. A negative limit refuses every payload. */
  readonly capacity: number;
};

/** Measure the native instructions. A plan without them costs nothing. */
function measureNative(plan: Plan, native: readonly Part[]) {
  if (!plan.native) {
    return 0;
  }

  return plan.measure(JSON.stringify(native));
}

/** Charge the native instructions once and leave the rest of the window to the payload. */
function sessionBudget(plan: Plan, native: readonly Part[]): Budget {
  const nativeCost = measureNative(plan, native);

  return {
    measure: plan.measure,
    nativeCost,
    capacity: capacity(plan, nativeCost),
  };
}

/** Detect blank or duplicate identifiers across parts and needs, or blank part text. */
function invalidInputs(parts: readonly Part[], needs: readonly Need[]) {
  const ids = new Set<string>();

  for (const { id } of [...parts, ...needs]) {
    /** A part or need has a blank identifier or repeats an earlier one. */
    function hasBlankOrDuplicateId() {
      return !id.trim() || ids.has(id);
    }

    if (hasBlankOrDuplicateId()) {
      return true;
    }

    ids.add(id);
  }

  /** Return true for empty or whitespace-only text. */
  function hasBlankText(part: Part) {
    return !part.text.trim();
  }

  return parts.some(hasBlankText);
}

/** Index the native texts by identifier. Repeated identifiers are refused before this step. */
function textsById(native: readonly Part[]): ReadonlyMap<string, string> {
  const texts = new Map<string, string>();

  for (const { id, text } of native) {
    texts.set(id, text);
  }

  return texts;
}

/** Name an identifier that stands for two texts without quoting either of them. */
function partConflict(id: string) {
  return {
    reason: "Conflict",
    id,
  };
}

/** Report each identifier once that has different texts in the native, pinned or required parts. */
function partConflicts(native: readonly Part[], pins: readonly Part[], required: readonly Part[]) {
  const texts = new Map(textsById(native));

  const conflicts = new Set<string>();

  for (const { id, text } of [...pins, ...required]) {
    const known = texts.get(id) ?? text;

    if (known !== text) {
      conflicts.add(id);
    }

    texts.set(id, known);
  }

  return [...conflicts].map(partConflict);
}

/** Select the required parts that neither a pin nor a native instruction supplies. */
function missingParts(required: readonly Part[], pins: readonly Part[], native: readonly Part[]) {
  /** Collect every identifier that already has a text. */
  function suppliedIds() {
    return new Set([...pins, ...native].map(partId));
  }

  const supplied = suppliedIds();

  /** Nothing supplies a text under the identifier of this part. */
  function isMissing({ id }: Part) {
    return !supplied.has(id);
  }

  return required.filter(isMissing);
}

/** Leave out each pin that the host already loads, so that its text counts once. */
function pinsToSend(pins: readonly Part[], native: readonly Part[]) {
  const loaded = textsById(native);

  /** The host does not load the text of this pin under its identifier. */
  function isNotLoaded({ id, text }: Part) {
    return loaded.get(id) !== text;
  }

  return pins.filter(isNotLoaded);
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
 * @param budget Measurement function, payload capacity and cost of the native instructions.
 * @returns Payload and total cost, or undefined for an invalid or excessive cost.
 */
function encode(wire: Wire, evidence: readonly Part[], budget: Budget) {
  /** Keep only identifiers and text across all evidence items in order. */
  function preparePayloadEvidence() {
    return evidence.map(wirePart);
  }

  const payload = JSON.stringify({
    ...wire,
    evidence: preparePayloadEvidence(),
  });

  const payloadCost = budget.measure(payload);

  /** The payload cost exceeds capacity or is not a nonnegative safe integer. */
  function isCostInvalidOrExcessive() {
    return !valid(payloadCost) || payloadCost > budget.capacity;
  }

  if (isCostInvalidOrExcessive()) {
    return undefined;
  }

  return {
    payload,
    used: payloadCost + budget.nativeCost,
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
function pack(wire: Wire, items: readonly Item[], budget: Budget, native: readonly Part[]) {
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

  let packet = encode(wire, included, budget);
  if (!packet) {
    return undefined;
  }

  /** Return the text that optional evidence must not repeat. */
  function textForDuplicateDetection(item: Part) {
    return item.text;
  }

  /** Include native, pinned and newly selected text when checking for duplicates. */
  function comparisonTexts() {
    return [...native, ...wire.pins, ...included].map(textForDuplicateDetection);
  }

  const seen = new Set(comparisonTexts());

  /** Consider an excerpt without charging the budget for duplicates or omitted text. */
  function includeOptional(item: Item) {
    if (seen.has(item.text)) {
      omitted.push(duplicateExcerpt(item.id));

      return;
    }

    const next = encode(wire, [...included, item], budget);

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

/** Copy only the identifier and text of each native instruction. A plan may have none. */
function prepareNativeParts({ native = [] }: Plan) {
  return native.map(wirePart);
}

/** Copy only the identifier and text of each required part. A plan may have none. */
function prepareRequiredParts({ required = [] }: Plan) {
  return required.map(wirePart);
}

/** Identify a native instruction by the digest of its text. */
function nativeReference({ id, text }: Part) {
  return {
    id,
    digest: sha256(text),
  };
}

/** Add the native instructions to the manifest of a plan that supplies them. */
type NativeManifest = {
  /** List identifiers and digests without the text. An absent key means that none are known. */
  readonly native?: readonly ReturnType<typeof nativeReference>[];
};

/** Describe the native instructions without adding a key to a plan that has none. */
function nativeManifest(plan: Plan, native: readonly Part[]): NativeManifest {
  if (!plan.native) {
    return {};
  }

  return {
    native: native.map(nativeReference),
  };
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

/** Validate fixed instructions before any source can observe the retrieval request. */
function prepareInstructions(plan: Plan, scope: Plan["scope"], turn?: string) {
  const planned = prepareSessionPins(plan, scope);

  const native = prepareNativeParts(plan);

  const required = prepareRequiredParts(plan);

  // From here on a missing required part is a pin like any other.
  const pins = [...planned, ...missingParts(required, planned, native)];

  /** One part may stand in several lists, so each list is checked on its own. */
  function hasInvalidParts() {
    return (
      invalidInputs(pins, plan.needs) || invalidInputs(native, []) || invalidInputs(required, [])
    );
  }

  if (hasInvalidParts()) {
    return blocked([invalidPacketInputs()]);
  }

  const conflicts = partConflicts(native, planned, required);
  if (conflicts.length > 0) {
    return blocked(conflicts);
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
    pins: pinsToSend(pins, native),
    reply: reply.instructions,
    skills: skills.instructions,
  };

  const budget = sessionBudget(plan, native);

  // Do not request protected evidence when even the fixed instructions cannot fit.
  if (!encode(wire, [], budget)) {
    return blocked([exhaustedBudget()]);
  }

  return {
    ready: true as const,
    wire,
    reply,
    skills,
    native,
    budget,

    // The manifest also lists the pins that the payload leaves to the host.
    pins: pinIdentifiers(pins),
    nativeManifest: nativeManifest(plan, native),
  };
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
  const { reply, skills, pins, nativeManifest: native } = instructions;

  const manifest = {
    version: 1,
    scope,
    model,
    used: packet.used,
    pins,
    skills: skills.selected,
    excludedSkills: skills.excluded,
    references: manifestReferences(sources.items, packet.included),
    omitted: [...sources.gaps, ...packet.omitted],
    ...native,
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

    const { wire, budget, native } = instructions;

    const packet = pack(wire, sources.items, budget, native);
    if (!packet) {
      return blocked([exhaustedBudget()]);
    }

    return assemblePacket(instructions, scope, model, sources, packet);
  });
}

/** Charge one token for three bytes of text, which overestimates plain English prose. */
const textBytesPerToken = 3;

/** Charge one token for this many pixels. The provider may count a picture differently. */
const pixelsPerToken = 750;

/** Charge each page of a document for its text and its picture together. */
const tokensPerPage = 3000;

/** Charge a document without readable pages by its size, because its page count is unknown. */
const documentBytesPerToken = 32;

/** What the selected route declares about its model. */
type MediaRoute = {
  /** List the media types that the route takes. */
  readonly types: readonly string[];

  /** Supply the context window in tokens. */
  readonly context: number;

  /** Reserve this many tokens of the window for the answer. */
  readonly output: number;
};

/** Everything that decides what one submission carries. */
type InputSelection = {
  /** List the frozen inputs, with distinct content, in the order of delivery. */
  readonly manifest: readonly ManifestEntry[];

  /** Describe the route that would receive them. */
  readonly media: MediaRoute;

  /** Count the UTF-8 bytes of the text that is sent with them. */
  readonly textBytes: number;

  /** Hold the digests of the content that the actor cannot read now. */
  readonly unavailable: ReadonlySet<string>;
};

/** Estimate the tokens that the answer and the text leave for inputs. It can be negative. */
function inputBudget({ context, output }: MediaRoute, textBytes: number) {
  return context - output - Math.ceil(textBytes / textBytesPerToken);
}

/** Estimate a picture by its area. One without dimensions was never inspected and fits nowhere. */
function pictureCost({
  width = Number.POSITIVE_INFINITY,
  height = Number.POSITIVE_INFINITY,
}: ManifestEntry) {
  return Math.ceil((width * height) / pixelsPerToken);
}

/** Estimate a document by its pages, or by its size but as at least one page. */
function documentCost({ pages, size }: ManifestEntry) {
  if (pages !== undefined) {
    return pages * tokensPerPage;
  }

  return Math.max(tokensPerPage, Math.ceil(size / documentBytesPerToken));
}

/** Estimate the tokens of one input. */
function inputCost(entry: ManifestEntry) {
  if (entry.type === "application/pdf") {
    return documentCost(entry);
  }

  return pictureCost(entry);
}

/** The stage cannot run without this input. */
function isRequiredInput({ required }: ManifestEntry) {
  return required;
}

/** The stage can run without this input. */
function isOptionalInput({ required }: ManifestEntry) {
  return !required;
}

/** Put the required inputs first, so that an optional one never takes their budget. */
function chargingOrder(manifest: readonly ManifestEntry[]) {
  return [...manifest.filter(isRequiredInput), ...manifest.filter(isOptionalInput)];
}

/** Find the inputs that cannot be sent. The key is their digest. */
function refuseInputs({ manifest, media, textBytes, unavailable }: InputSelection) {
  const refusals = new Map<string, OmissionReason>();

  let remaining = inputBudget(media, textBytes);

  /** Explain why this input cannot be sent. The first reason that applies wins. */
  function refusalReason(
    { digest, type }: ManifestEntry,
    cost: number,
  ): OmissionReason | undefined {
    if (unavailable.has(digest)) {
      return "Unavailable";
    }

    if (!media.types.includes(type)) {
      return "UnsupportedType";
    }

    // Ask for a fit instead of an excess, so that a window that is not a number refuses too.
    const fits = cost <= remaining;

    return fits ? undefined : "Budget";
  }

  /** Take the cost of this input from the budget or record its refusal, which costs nothing. */
  function charge(entry: ManifestEntry) {
    const cost = inputCost(entry);

    const reason = refusalReason(entry, cost);

    if (reason) {
      refusals.set(entry.digest, reason);

      return;
    }

    remaining -= cost;
  }

  for (const entry of chargingOrder(manifest)) {
    charge(entry);
  }

  return refusals;
}

/** List the refused ones of these inputs with their reasons, in the given order. */
function refusedInputs(
  entries: readonly ManifestEntry[],
  refusals: ReadonlyMap<string, OmissionReason>,
) {
  const refused: Delivery["omitted"][number][] = [];

  for (const { digest } of entries) {
    const reason = refusals.get(digest);

    if (reason) {
      refused.push({
        digest,
        reason,
      });
    }
  }

  return refused;
}

/** List the inputs without a refusal in the order of the manifest. */
function acceptedInputs(
  manifest: readonly ManifestEntry[],
  refusals: ReadonlyMap<string, OmissionReason>,
) {
  /** Nothing prevents the delivery of this input. */
  function isAccepted({ digest }: ManifestEntry) {
    return !refusals.has(digest);
  }

  /** Keep only what identifies the input to a service. */
  function sentInput({ digest, type }: ManifestEntry) {
    return {
      digest,
      type,
    };
  }

  return manifest.filter(isAccepted).map(sentInput);
}

/**
 * Choose what one submission carries. The cost of an input is an estimate.
 * @param selection The frozen inputs, the route, the size of the text and the unreadable content.
 * @returns The inputs to send, or none of them when at least one required input is missing.
 */
export function selectInputs(selection: InputSelection): Delivery {
  const { manifest } = selection;

  const refusals = refuseInputs(selection);

  const missing = refusedInputs(manifest.filter(isRequiredInput), refusals);

  const omitted = refusedInputs(manifest.filter(isOptionalInput), refusals);

  if (missing.length > 0) {
    return {
      sent: [],
      omitted,
      missing,
    };
  }

  return {
    sent: acceptedInputs(manifest, refusals),
    omitted,
    missing,
  };
}
